use std::{
    fs::File,
    io::{BufReader, Read},
    path::Path,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: u8,
    version: String,
    channel: String,
    platform: String,
    artifact: String,
    size: u64,
    sha256: String,
    source: String,
    commit: String,
    run: String,
}

fn fixed_base64<const N: usize>(value: &str) -> Result<[u8; N], String> {
    if value.len() != N.div_ceil(3) * 4 {
        return Err("Invalid release key or signature length".into());
    }
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| "Invalid release key or signature encoding")?;
    if STANDARD.encode(&decoded) != value {
        return Err("Noncanonical release key or signature encoding".into());
    }
    decoded.try_into().map_err(|_| "Invalid release key or signature length".into())
}

fn decimal(component: &str, max_len: usize) -> bool {
    !component.is_empty()
        && component.len() <= max_len
        && component.bytes().all(|b| b.is_ascii_digit())
        && (component.len() == 1 || !component.starts_with('0'))
}

fn version(value: &str) -> Result<[u32; 3], String> {
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 3 || !parts.iter().all(|part| decimal(part, 9)) {
        return Err("Invalid release version".into());
    }
    Ok([parts[0].parse::<u32>().unwrap(), parts[1].parse::<u32>().unwrap(), parts[2].parse::<u32>().unwrap()])
}

fn lower_hex(value: &str, bytes: usize) -> bool {
    value.len() == bytes * 2 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn source_name(value: &str, repo: bool) -> bool {
    !value.is_empty()
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || (repo && (b == b'.' || b == b'_')))
}

fn valid_provenance(data: &Manifest) -> bool {
    let Some((owner, repository)) = data.source.split_once('/') else { return false };
    let Some((run, attempt)) = data.run.split_once('.') else { return false };
    source_name(owner, false)
        && source_name(repository, true)
        && lower_hex(&data.commit, 20)
        && decimal(run, 20)
        && !run.starts_with('0')
        && decimal(attempt, 10)
        && !attempt.starts_with('0')
}

pub fn verify(manifest: &str, signature: &str, artifact: &Path, channel: &str) -> Result<String, String> {
    verify_for(
        manifest,
        signature,
        artifact,
        channel,
        option_env!("SHILOH_RELEASE_PUBLIC_KEY").ok_or("This build has no trusted release signing key")?,
        option_env!("SHILOH_RELEASE_SOURCE").ok_or("This build has no trusted release source")?,
    )
}

fn verify_for(
    manifest: &str,
    signature: &str,
    artifact: &Path,
    channel: &str,
    key: &str,
    source: &str,
) -> Result<String, String> {
    if manifest.len() > 16 * 1024 {
        return Err("Release manifest exceeds size limit".into());
    }
    let key = VerifyingKey::from_bytes(&fixed_base64::<32>(key)?)
        .map_err(|_| "Invalid release signing key")?;
    let signature = Signature::from_bytes(&fixed_base64::<64>(signature)?);
    key.verify_strict(manifest.as_bytes(), &signature)
        .map_err(|_| "Invalid release manifest signature")?;

    let data: Manifest = serde_json::from_str(manifest).map_err(|_| "Invalid release manifest")?;
    if data.format != 1 || serde_json::to_string(&data).map_err(|_| "Invalid release manifest")? != manifest {
        return Err("Noncanonical release manifest".into());
    }
    let (expected_channel, extension) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => ("stable", ".exe"),
        ("macos", "x86_64" | "aarch64") => ("preview", ".dmg"),
        ("linux", "x86_64") => ("preview", ".deb"),
        _ => return Err("Updates are unavailable for this target".into()),
    };
    let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    if data.channel != expected_channel || data.channel != channel || data.platform != platform {
        return Err("Wrong release channel or platform".into());
    }
    if version(&data.version)? <= version(env!("CARGO_PKG_VERSION"))? {
        return Err("Release version must be newer than the installed version".into());
    }
    if !valid_provenance(&data) || data.source != source {
        return Err("Invalid release source provenance".into());
    }
    if data.artifact.len() > 200
        || !data.artifact.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !data.artifact.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !data.artifact.ends_with(extension)
        || artifact.file_name().and_then(|name| name.to_str()) != Some(data.artifact.as_str())
    {
        return Err("Wrong release artifact filename".into());
    }
    if data.size == 0 || data.size > 9_007_199_254_740_991 || !lower_hex(&data.sha256, 32) {
        return Err("Invalid release artifact metadata".into());
    }

    let metadata = artifact.symlink_metadata().map_err(|_| "Cannot inspect release artifact")?;
    if !metadata.is_file() || metadata.len() != data.size {
        return Err("Artifact hash or size mismatch".into());
    }
    let file = File::open(artifact).map_err(|_| "Cannot open release artifact")?;
    let mut reader = BufReader::new(file).take(data.size + 1);
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    let mut size = 0;
    loop {
        let len = reader.read(&mut buffer).map_err(|_| "Cannot read release artifact")?;
        if len == 0 {
            break;
        }
        hash.update(&buffer[..len]);
        size += len as u64;
    }
    if size != data.size || hex::encode(hash.finalize()) != data.sha256 {
        return Err("Artifact hash or size mismatch".into());
    }
    Ok(data.version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn accepts_valid_release_and_rejects_tampering_and_replay() {
        let (channel, artifact_name) = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("windows", "x86_64") => ("stable", "shiloh-windows-x86_64.exe"),
            ("macos", "aarch64" | "x86_64") => ("preview", "shiloh-preview.dmg"),
            ("linux", "x86_64") => ("preview", "shiloh-preview.deb"),
            _ => return,
        };
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let artifact = dir.join(artifact_name);
        let bytes = b"synthetic installer";
        std::fs::write(&artifact, bytes).unwrap();
        let signing_key = SigningKey::from_bytes(&[7; 32]);
        let key = STANDARD.encode(signing_key.verifying_key().to_bytes());
        let source = "example/shiloh";
        let mut installed = version(env!("CARGO_PKG_VERSION")).unwrap();
        installed[2] += 1;
        let mut data = Manifest {
            format: 1,
            version: format!("{}.{}.{}", installed[0], installed[1], installed[2]),
            channel: channel.into(),
            platform: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
            artifact: artifact_name.into(),
            size: bytes.len() as u64,
            sha256: hex::encode(Sha256::digest(bytes)),
            source: source.into(),
            commit: "a".repeat(40),
            run: "123456.1".into(),
        };
        let manifest = serde_json::to_string(&data).unwrap();
        let sig = STANDARD.encode(signing_key.sign(manifest.as_bytes()).to_bytes());
        let accepted = verify_for(&manifest, &sig, &artifact, channel, &key, source);
        let tampered_manifest = verify_for(&format!("{manifest} "), &sig, &artifact, channel, &key, source);
        let wrong_source = verify_for(&manifest, &sig, &artifact, channel, &key, "other/shiloh");
        data.version = env!("CARGO_PKG_VERSION").into();
        let old_manifest = serde_json::to_string(&data).unwrap();
        let old_sig = STANDARD.encode(signing_key.sign(old_manifest.as_bytes()).to_bytes());
        let replay = verify_for(&old_manifest, &old_sig, &artifact, channel, &key, source);
        std::fs::write(&artifact, b"tampered! installer").unwrap();
        let tampered_artifact = verify_for(&manifest, &sig, &artifact, channel, &key, source);
        std::fs::remove_file(&artifact).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        assert_eq!(accepted.unwrap(), format!("{}.{}.{}", installed[0], installed[1], installed[2]));
        assert!(tampered_manifest.unwrap_err().contains("signature"));
        assert!(wrong_source.unwrap_err().contains("provenance"));
        assert!(replay.unwrap_err().contains("newer"));
        assert!(tampered_artifact.unwrap_err().contains("hash"));
    }
}
