use std::sync::Arc;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rcgen::{CertificateParams, KeyPair, PKCS_ED25519};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{verify_tls13_signature, CryptoProvider},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
    server::danger::{ClientCertVerified, ClientCertVerifier},
    version::TLS13, ClientConfig, DigitallySignedStruct, DistinguishedName, Error, ServerConfig, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use zeroize::{ZeroizeOnDrop, Zeroizing};

pub fn fingerprint(cert: &CertificateDer<'_>) -> String {
    hex::encode(Sha256::digest(cert.as_ref()))
}

pub fn valid_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn server_name() -> ServerName<'static> {
    ServerName::try_from("shiloh-direct.invalid").expect("fixed TLS name")
}

pub struct Credentials {
    cert: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
    provider: Arc<CryptoProvider>,
}

#[derive(Serialize, Deserialize, ZeroizeOnDrop)]
struct Stored {
    cert: String,
    key: String,
}

impl Credentials {
    pub fn load(hub: &str, partition: &str) -> Result<Self, String> {
        let account = format!("direct-v1-{}", hex::encode(Sha256::digest(format!("{hub}\n{partition}"))));
        #[cfg(target_os = "macos")]
        let raw = {
            let vault_path = crate::enrollment::vault_dir().map(|dir| dir.join(format!("{account}.json")));
            let from_file = match vault_path.as_deref() {
                Some(path) => crate::enrollment::read_private_vault(path).map_err(|_| "direct-vault-unavailable")?,
                None => None,
            };
            if let Some(raw) = from_file {
                raw
            } else {
                let legacy = keyring::Entry::new("app.shiloh.desktop", &account)
                    .ok()
                    .and_then(|entry| {
                        let value = entry.get_password().ok().map(Zeroizing::new)?;
                        if let Some(path) = vault_path.as_deref() {
                            if crate::enrollment::write_private_vault(path, value.as_str()).is_ok() {
                                let _ = entry.delete_credential();
                            }
                        }
                        Some(value)
                    });
                if let Some(raw) = legacy {
                    raw
                } else {
                    let credentials = Self::generate()?;
                    let stored = Stored {
                        cert: URL_SAFE_NO_PAD.encode(credentials.cert.as_ref()),
                        key: URL_SAFE_NO_PAD.encode(credentials.key.secret_der()),
                    };
                    let raw = Zeroizing::new(serde_json::to_string(&stored).map_err(|_| "direct-vault-invalid")?);
                    if let Some(path) = vault_path.as_deref() {
                        crate::enrollment::write_private_vault(path, raw.as_str()).map_err(|_| "direct-vault-unavailable")?;
                        if let Ok(entry) = keyring::Entry::new("app.shiloh.desktop", &account) {
                            let _ = entry.delete_credential();
                        }
                    } else {
                        let entry = keyring::Entry::new("app.shiloh.desktop", &account).map_err(|_| "direct-vault-unavailable")?;
                        entry.set_password(raw.as_str()).map_err(|_| "direct-vault-unavailable")?;
                    }
                    return Ok(credentials);
                }
            }
        };
        #[cfg(not(target_os = "macos"))]
        let raw = {
            let entry = keyring::Entry::new("app.shiloh.desktop", &account).map_err(|_| "direct-vault-unavailable")?;
            match entry.get_password() {
                Ok(raw) => Zeroizing::new(raw),
                Err(keyring::Error::NoEntry) => {
                    let credentials = Self::generate()?;
                    let stored = Stored {
                        cert: URL_SAFE_NO_PAD.encode(credentials.cert.as_ref()),
                        key: URL_SAFE_NO_PAD.encode(credentials.key.secret_der()),
                    };
                    let raw = Zeroizing::new(serde_json::to_string(&stored).map_err(|_| "direct-vault-invalid")?);
                    entry.set_password(&raw).map_err(|_| "direct-vault-unavailable")?;
                    return Ok(credentials);
                }
                Err(_) => return Err("direct-vault-unavailable".into()),
            }
        };
        let stored: Stored = serde_json::from_str(&raw).map_err(|_| "direct-vault-invalid")?;
        Ok(Self {
            cert: CertificateDer::from(URL_SAFE_NO_PAD.decode(stored.cert.as_bytes()).map_err(|_| "direct-vault-invalid")?),
            key: PrivatePkcs8KeyDer::from(URL_SAFE_NO_PAD.decode(stored.key.as_bytes()).map_err(|_| "direct-vault-invalid")?).into(),
            provider: Arc::new(rustls::crypto::ring::default_provider()),
        })
    }

    fn generate() -> Result<Self, String> {
        let key = KeyPair::generate_for(&PKCS_ED25519).map_err(|_| "direct-key-unavailable")?;
        let cert = CertificateParams::new(vec!["shiloh-direct.invalid".into()])
            .and_then(|params| params.self_signed(&key)).map_err(|_| "direct-certificate-unavailable")?;
        Ok(Self {
            cert: cert.der().clone(),
            key: PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
            provider: Arc::new(rustls::crypto::ring::default_provider()),
        })
    }

    pub fn fingerprint(&self) -> String { fingerprint(&self.cert) }

    pub fn server(&self) -> Result<TlsAcceptor, String> {
        let mut config = ServerConfig::builder_with_provider(self.provider.clone())
            .with_protocol_versions(&[&TLS13]).map_err(|_| "direct-tls-unavailable")?
            .with_client_cert_verifier(Arc::new(ClientProof(self.provider.clone())))
            .with_single_cert(vec![self.cert.clone()], self.key.clone_key())
            .map_err(|_| "direct-certificate-invalid")?;
        config.send_tls13_tickets = 0;
        Ok(TlsAcceptor::from(Arc::new(config)))
    }

    pub fn client(&self, pin: String) -> Result<TlsConnector, String> {
        if !valid_hash(&pin) { return Err("direct-peer-pin-invalid".into()); }
        let mut config = ClientConfig::builder_with_provider(self.provider.clone())
            .with_protocol_versions(&[&TLS13]).map_err(|_| "direct-tls-unavailable")?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(ServerPin { pin, provider: self.provider.clone() }))
            .with_client_auth_cert(vec![self.cert.clone()], self.key.clone_key())
            .map_err(|_| "direct-certificate-invalid")?;
        config.resumption = rustls::client::Resumption::disabled();
        Ok(TlsConnector::from(Arc::new(config)))
    }
}

#[derive(Debug)]
struct ServerPin {
    pin: String,
    provider: Arc<CryptoProvider>,
}

#[derive(Debug)]
struct ClientProof(Arc<CryptoProvider>);

fn tls12_disabled() -> Result<HandshakeSignatureValid, Error> {
    Err(Error::General("Direct transport requires TLS 1.3".into()))
}

impl ServerCertVerifier for ServerPin {
    fn verify_server_cert(&self, cert: &CertificateDer<'_>, chain: &[CertificateDer<'_>],
        _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, Error> {
        if !chain.is_empty() || fingerprint(cert) != self.pin {
            return Err(Error::General("Direct peer certificate fingerprint differs".into()));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct)
        -> Result<HandshakeSignatureValid, Error> { tls12_disabled() }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, signature: &DigitallySignedStruct)
        -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(message, cert, signature, &self.provider.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

impl ClientCertVerifier for ClientProof {
    fn root_hint_subjects(&self) -> &[DistinguishedName] { &[] }

    fn verify_client_cert(&self, _: &CertificateDer<'_>, chain: &[CertificateDer<'_>], _: UnixTime)
        -> Result<ClientCertVerified, Error> {
        // Prove key ownership in TLS. The Hub binds this observed fingerprint to the
        // sender's one-time ticket before we write any application data.
        if !chain.is_empty() { return Err(Error::General("Direct peers use one leaf certificate".into())); }
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct)
        -> Result<HandshakeSignatureValid, Error> { tls12_disabled() }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, signature: &DigitallySignedStruct)
        -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(message, cert, signature, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::{TcpListener, TcpStream};

    #[tokio::test]
    async fn mutual_tls_proves_client_and_rejects_wrong_server_pin() {
        let receiver = Credentials::generate().unwrap();
        let sender = Credentials::generate().unwrap();
        for valid in [true, false] {
            let acceptor = receiver.server().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let accepted = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let tls = acceptor.accept(socket).await.ok()?;
                Some(fingerprint(tls.get_ref().1.peer_certificates()?.first()?))
            });
            let pin = if valid { receiver.fingerprint() } else { sender.fingerprint() };
            let tls = sender.client(pin).unwrap().connect(server_name(), TcpStream::connect(address).await.unwrap()).await;
            assert_eq!(tls.is_ok(), valid);
            assert_eq!(accepted.await.unwrap(), valid.then(|| sender.fingerprint()));
        }
    }
}
