use std::{io, time::Duration};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt}, time::timeout};
use uuid::{Uuid, Version};

use crate::direct_tls::valid_hash;

pub const HEADER_LIMIT: usize = 2048;
const CHUNK_BYTES: usize = 65_536;
const IO_DEADLINE: Duration = Duration::from_secs(15);
pub const EMPTY_PROBE_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Purpose { Probe, File }

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    pub ticket: String,
    pub transfer_id: Uuid,
    pub from_device_id: String,
    pub to_device_id: String,
    pub sha256: String,
    pub size: u64,
    pub purpose: Purpose,
}

pub fn device_id_valid(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl Header {
    pub fn validate(&self, max_bytes: u64) -> io::Result<()> {
        if self.ticket.len() != 43 || !self.ticket.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            || self.transfer_id.get_version() != Some(Version::Random)
            || !device_id_valid(&self.from_device_id) || !device_id_valid(&self.to_device_id)
            || self.from_device_id == self.to_device_id || !valid_hash(&self.sha256)
            || self.size > max_bytes
            || (self.purpose == Purpose::Probe && (self.size != 0 || self.sha256 != EMPTY_PROBE_HASH))
        {
            return Err(invalid_data("Invalid direct transfer header"));
        }
        Ok(())
    }
}

fn invalid_data(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn elapsed(_: tokio::time::error::Elapsed) -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "Direct transfer stream timed out")
}

pub async fn read_header(stream: &mut (impl AsyncRead + Unpin), max_bytes: u64) -> io::Result<Header> {
    let mut bytes = Vec::new();
    while bytes.len() < HEADER_LIMIT {
        let byte = stream.read_u8().await?;
        if byte == b'\n' {
            let header: Header = serde_json::from_slice(&bytes).map_err(|_| invalid_data("Malformed direct transfer header"))?;
            header.validate(max_bytes)?;
            return Ok(header);
        }
        bytes.push(byte);
    }
    Err(invalid_data("Direct transfer header exceeds the size limit"))
}

pub async fn write_header(stream: &mut (impl AsyncWrite + Unpin), header: &Header) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(header).map_err(|_| invalid_data("Malformed direct transfer header"))?;
    if bytes.len() >= HEADER_LIMIT { return Err(invalid_data("Direct transfer header exceeds the size limit")); }
    bytes.push(b'\n');
    stream.write_all(&bytes).await?;
    stream.flush().await
}

pub async fn receive(
    stream: &mut (impl AsyncRead + Unpin), output: &mut (impl AsyncWrite + Unpin), header: &Header,
) -> io::Result<()> {
    let mut remaining = header.size;
    let mut sha = Sha256::new();
    let mut chunk = vec![0; CHUNK_BYTES];
    let mut digest = [0; 32];
    while remaining > 0 {
        let length = timeout(IO_DEADLINE, async {
            let length = stream.read_u32().await? as usize;
            if length == 0 || length > CHUNK_BYTES || length as u64 > remaining {
                return Err(invalid_data("Invalid direct transfer chunk size"));
            }
            stream.read_exact(&mut digest).await?;
            stream.read_exact(&mut chunk[..length]).await?;
            Ok(length)
        }).await.map_err(elapsed)??;
        if Sha256::digest(&chunk[..length]).as_slice() != digest.as_slice() {
            return Err(invalid_data("Direct transfer chunk hash differs"));
        }
        sha.update(&chunk[..length]);
        output.write_all(&chunk[..length]).await?;
        remaining -= length as u64;
    }
    let mut tail = [0];
    if timeout(IO_DEADLINE, stream.read(&mut tail)).await.map_err(elapsed)?? != 0 {
        return Err(invalid_data("Trailing direct transfer bytes"));
    }
    if hex::encode(sha.finalize()) != header.sha256 {
        return Err(invalid_data("Direct transfer hash differs"));
    }
    output.flush().await
}

pub async fn send(
    stream: &mut (impl AsyncWrite + Unpin), input: &mut (impl AsyncRead + Unpin), size: u64,
) -> io::Result<()> {
    let mut chunk = vec![0; CHUNK_BYTES];
    let mut remaining = size;
    while remaining > 0 {
        let length = remaining.min(CHUNK_BYTES as u64) as usize;
        input.read_exact(&mut chunk[..length]).await?;
        let digest = Sha256::digest(&chunk[..length]);
        timeout(IO_DEADLINE, async {
            stream.write_u32(length as u32).await?;
            stream.write_all(&digest).await?;
            stream.write_all(&chunk[..length]).await
        }).await.map_err(elapsed)??;
        remaining -= length as u64;
    }
    timeout(IO_DEADLINE, stream.shutdown()).await.map_err(elapsed)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    fn header(bytes: &[u8]) -> Header {
        Header {
            ticket: "A".repeat(43), transfer_id: Uuid::new_v4(), from_device_id: "node-sender".into(),
            to_device_id: "node-receiver".into(), sha256: hex::encode(Sha256::digest(bytes)),
            size: bytes.len() as u64, purpose: Purpose::File,
        }
    }

    #[tokio::test]
    async fn round_trip_multiple_chunks_and_empty_file() {
        for length in [0, CHUNK_BYTES + 11] {
            let bytes = vec![0xA5; length];
            let header = header(&bytes);
            let (mut sender, mut receiver) = duplex(8192);
            let transmit = async {
                write_header(&mut sender, &header).await.unwrap();
                send(&mut sender, &mut bytes.as_slice(), length as u64).await.unwrap();
            };
            let collect = async {
                let incoming = read_header(&mut receiver, length as u64).await.unwrap();
                let mut output = Vec::new();
                receive(&mut receiver, &mut output, &incoming).await.unwrap();
                assert_eq!(output, bytes);
            };
            tokio::join!(transmit, collect);
        }
    }

    #[tokio::test]
    async fn rejects_invalid_chunk_trailing_data_and_wrong_full_hash() {
        let bytes = b"abc";
        let header = header(bytes);
        let mut serialized = Vec::new();
        serialized.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
        serialized.extend_from_slice(&Sha256::digest(bytes));
        serialized.extend_from_slice(bytes);
        for defect in 0..3 {
            let mut data = serialized.clone();
            let mut header = header.clone();
            match defect {
                0 => data[4] ^= 1,
                1 => data.push(0),
                _ => header.sha256 = EMPTY_PROBE_HASH.into(),
            }
            let error = receive(&mut data.as_slice(), &mut Vec::new(), &header).await.unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        }
    }

    #[tokio::test]
    async fn rejects_oversized_and_incomplete_header() {
        let data = vec![b'a'; HEADER_LIMIT + 1];
        assert!(read_header(&mut data.as_slice(), 1024).await.is_err());
        let mut truncated = &b"{}"[..];
        assert!(read_header(&mut truncated, 1024).await.is_err());
    }
}
