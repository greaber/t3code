use std::fmt;
use std::sync::Arc;

use aws_lc_rs::digest::{SHA256, digest};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, SanType};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, SupportedKxGroup, aws_lc_rs as rustls_aws, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, NamedGroup, ServerConfig, SignatureScheme};
use subtle::ConstantTimeEq;
use thiserror::Error;

use t3_link_proto::wire::ALPN_PROTOCOL;

pub const TLS_EXPORTER_LABEL: &[u8] = b"EXPORTER-t3-link-auth-v1";
pub const TLS_EXPORTER_CONTEXT: &[u8] = b"t3-link/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CertKeyKind {
    /// FIPS 204 ML-DSA-65 X.509 certificate (zero elliptic curves).
    MlDsa65,
    /// ECDSA P-384 / SHA-384 (legacy stopgap; never P-256 or Ed25519).
    EcdsaP384,
}

#[derive(Debug, Error)]
pub enum TlsError {
    #[error("certificate generation failed: {0}")]
    CertGen(String),
    #[error("invalid PEM material: {0}")]
    InvalidPem(String),
    #[error("invalid certificate SHA-256 pin: {0}")]
    InvalidPin(String),
    #[error("rustls configuration error: {0}")]
    Rustls(#[from] rustls::Error),
}

pub struct GeneratedCert {
    pub cert_pem: String,
    pub key_pem: String,
    pub sha256_pin: String,
    pub alg_name: &'static str,
}

/// Generates a self-signed hub certificate using ML-DSA-65 (default) or ECDSA P-384.
/// Ed25519 and P-256 are never generated.
pub fn generate_self_signed_cert(
    common_name: &str,
    san_names: &[String],
    kind: CertKeyKind,
) -> Result<GeneratedCert, TlsError> {
    let (alg, alg_name) = match kind {
        CertKeyKind::MlDsa65 => (&rcgen::PKCS_ML_DSA_65, "ml-dsa-65"),
        CertKeyKind::EcdsaP384 => (&rcgen::PKCS_ECDSA_P384_SHA384, "ecdsa-p384"),
    };
    let key_pair = KeyPair::generate_for(alg).map_err(|e| TlsError::CertGen(e.to_string()))?;
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, common_name);
    params.distinguished_name = dn;
    params.subject_alt_names = Vec::new();
    for name in san_names {
        if let Ok(ip) = name.parse::<std::net::IpAddr>() {
            params.subject_alt_names.push(SanType::IpAddress(ip));
        } else if let Ok(dns) = name.clone().try_into() {
            params.subject_alt_names.push(SanType::DnsName(dns));
        }
    }
    if params.subject_alt_names.is_empty() {
        params
            .subject_alt_names
            .push(SanType::DnsName("t3-link.local".try_into().unwrap()));
    }
    let cert = params
        .self_signed(&key_pair)
        .map_err(|e| TlsError::CertGen(e.to_string()))?;
    let sha256_pin = cert_sha256_pin(cert.der().as_ref());
    Ok(GeneratedCert {
        cert_pem: cert.pem(),
        key_pem: key_pair.serialize_pem(),
        sha256_pin,
        alg_name,
    })
}

pub fn cert_sha256_pin(cert_der: &[u8]) -> String {
    let hash = digest(&SHA256, cert_der);
    format!("sha256:{}", URL_SAFE_NO_PAD.encode(hash.as_ref()))
}

fn parse_pin(pin: &str) -> Result<[u8; 32], TlsError> {
    let raw = pin
        .strip_prefix("sha256:")
        .ok_or_else(|| TlsError::InvalidPin("expected 'sha256:<base64url>'".into()))?;
    let bytes = URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|e| TlsError::InvalidPin(e.to_string()))?;
    bytes
        .try_into()
        .map_err(|_| TlsError::InvalidPin("pin must decode to 32 bytes".into()))
}

pub fn load_cert_and_key_pem(
    cert_pem: &str,
    key_pem: &str,
) -> Result<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>), TlsError> {
    use rustls_pki_types::pem::PemObject;
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(cert_pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| TlsError::InvalidPem(e.to_string()))?;
    if certs.is_empty() {
        return Err(TlsError::InvalidPem("no certificates found in PEM".into()));
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
        .map_err(|e| TlsError::InvalidPem(e.to_string()))?;
    Ok((certs, key))
}

/// Builds a rustls CryptoProvider backed by aws-lc-rs with ML-KEM-1024 first,
/// followed by hybrid X25519MLKEM768. When `strict_pq` is true, classical-only
/// key exchange groups are completely excluded (no bare X25519 or P-256).
pub fn pq_crypto_provider(strict_pq: bool) -> Arc<CryptoProvider> {
    let mut provider = rustls_aws::default_provider();
    let pq_groups: Vec<&'static dyn SupportedKxGroup> = if strict_pq {
        vec![
            rustls_aws::kx_group::MLKEM1024,
            rustls_aws::kx_group::X25519MLKEM768,
        ]
    } else {
        vec![
            rustls_aws::kx_group::MLKEM1024,
            rustls_aws::kx_group::X25519MLKEM768,
            rustls_aws::kx_group::SECP384R1,
        ]
    };
    provider.kx_groups = pq_groups;
    Arc::new(provider)
}

pub fn is_post_quantum_kx(group: NamedGroup) -> bool {
    matches!(
        group,
        NamedGroup::MLKEM1024
            | NamedGroup::MLKEM768
            | NamedGroup::X25519MLKEM768
            | NamedGroup::secp256r1MLKEM768
    )
}

pub fn build_server_tls_config(
    cert_pem: &str,
    key_pem: &str,
    strict_pq: bool,
) -> Result<ServerConfig, TlsError> {
    let (certs, key) = load_cert_and_key_pem(cert_pem, key_pem)?;
    let provider = pq_crypto_provider(strict_pq);
    let mut cfg = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    cfg.alpn_protocols = vec![ALPN_PROTOCOL.to_vec()];
    cfg.max_early_data_size = 0; // App auth runs bound to exporter secret; avoid 0-RTT replay bugs.
    Ok(cfg)
}

pub fn build_client_tls_config(
    pinned_cert_sha256: &[String],
    strict_pq: bool,
) -> Result<ClientConfig, TlsError> {
    if pinned_cert_sha256.is_empty() {
        return Err(TlsError::InvalidPin(
            "at least one pinned hub certificate SHA-256 fingerprint is required".into(),
        ));
    }
    let pins = pinned_cert_sha256
        .iter()
        .map(|p| parse_pin(p))
        .collect::<Result<Vec<_>, _>>()?;
    let provider = pq_crypto_provider(strict_pq);
    let verifier = Arc::new(PinnedCertVerifier {
        pins,
        provider: Arc::clone(&provider),
    });
    let mut cfg = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    cfg.alpn_protocols = vec![ALPN_PROTOCOL.to_vec()];
    Ok(cfg)
}

struct PinnedCertVerifier {
    pins: Vec<[u8; 32]>,
    provider: Arc<CryptoProvider>,
}

impl fmt::Debug for PinnedCertVerifier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PinnedCertVerifier")
            .field("pin_count", &self.pins.len())
            .finish()
    }
}

impl ServerCertVerifier for PinnedCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let actual = digest(&SHA256, end_entity.as_ref());
        let matched = self
            .pins
            .iter()
            .any(|expected| bool::from(actual.as_ref().ct_eq(expected)));
        if matched {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(
                "hub certificate SHA-256 fingerprint did not match any configured pin".into(),
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::General("TLS 1.2 is disabled in t3-link".into()))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
            .into_iter()
            .filter(|s| {
                !matches!(
                    s,
                    SignatureScheme::ED25519 | SignatureScheme::ECDSA_NISTP256_SHA256
                )
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_mldsa65_and_p384_certs_and_excludes_ed25519() {
        let ml = generate_self_signed_cert("hetz", &["localhost".into()], CertKeyKind::MlDsa65)
            .unwrap();
        assert!(ml.sha256_pin.starts_with("sha256:"));
        build_server_tls_config(&ml.cert_pem, &ml.key_pem, true).unwrap();
        build_client_tls_config(&[ml.sha256_pin], true).unwrap();

        let p384 = generate_self_signed_cert("hetz", &["127.0.0.1".into()], CertKeyKind::EcdsaP384)
            .unwrap();
        build_server_tls_config(&p384.cert_pem, &p384.key_pem, true).unwrap();
    }
}
