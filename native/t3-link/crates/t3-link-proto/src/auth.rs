use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ml_dsa::{
    Keypair, MlDsa65, Seed, Signature as MlDsaSignature, SigningKey as MlDsaSigningKey,
    VerifyingKey as MlDsaVerifyingKey,
};
use serde::{Deserialize, Serialize};
use slh_dsa::{
    Shake128f, Signature as SlhSignature, SigningKey as SlhSigningKey,
    VerifyingKey as SlhVerifyingKey,
};
use subtle::ConstantTimeEq;
use thiserror::Error;
use zeroize::Zeroizing;

use crate::wire::{AuthProofWire, PeerRole};

const AUTH_CONTEXT: &[u8] = b"t3-link-auth-v1";
const PAIR_INVITE_CONTEXT: &str = "t3-link/pair-invite/v1";

pub fn hash_pair_code(code: &str) -> [u8; 32] {
    blake3::derive_key(PAIR_INVITE_CONTEXT, code.as_bytes())
}

pub fn ct_eq_digest(a: &[u8; 32], b: &[u8; 32]) -> bool {
    bool::from(a.ct_eq(b))
}
const NONCE_BYTES: usize = 32;
const PSK_BYTES: usize = 32;
const SLH_SEED_PART_BYTES: usize = 16; // Shake128s N = 16
const MLDSA65_SEED_BYTES: usize = 32;
const MLDSA65_VK_BYTES: usize = 1952;
const SLH_SHAKE128S_VK_BYTES: usize = 32;

#[derive(Debug, Error)]
pub enum AuthError {
    #[error("unsupported auth algorithm: {0}")]
    UnsupportedAlg(String),
    #[error("unknown key id '{key_id}' for node '{node_id}'")]
    UnknownKey { node_id: String, key_id: String },
    #[error("algorithm mismatch for key '{key_id}': expected {expected}, got {actual}")]
    AlgMismatch {
        key_id: String,
        expected: String,
        actual: String,
    },
    #[error("invalid key material: {0}")]
    InvalidKey(String),
    #[error("invalid base64 encoding: {0}")]
    InvalidBase64(String),
    #[error("authentication proof verification failed")]
    VerificationFailed,
    #[error("signing failed: {0}")]
    SigningFailed(String),
    #[error("rng failure: {0}")]
    Rng(String),
}

/// Supported post-quantum and symmetric authentication algorithms.
/// Ed25519 and 256-bit elliptic curves are intentionally excluded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AuthAlg {
    /// 256-bit symmetric pre-shared key using keyed BLAKE3 (zero curve or lattice assumptions).
    #[serde(rename = "psk-blake3-v1")]
    PskBlake3V1,
    /// NIST FIPS 204 ML-DSA-65 (module-lattice digital signature).
    #[serde(rename = "mldsa65-v1")]
    MlDsa65V1,
    /// NIST FIPS 205 SLH-DSA-SHAKE-128f (fast stateless hash-based signature for online handshakes).
    #[serde(rename = "slhdsa-shake128f-v1")]
    SlhDsaShake128fV1,
    /// Dual-signature hybrid requiring BOTH ML-DSA-65 and SLH-DSA-SHAKE-128f to verify.
    #[serde(rename = "hybrid-mldsa65-slhdsa-v1")]
    HybridMlDsa65SlhDsaV1,
}

impl AuthAlg {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PskBlake3V1 => "psk-blake3-v1",
            Self::MlDsa65V1 => "mldsa65-v1",
            Self::SlhDsaShake128fV1 => "slhdsa-shake128f-v1",
            Self::HybridMlDsa65SlhDsaV1 => "hybrid-mldsa65-slhdsa-v1",
        }
    }

    pub fn parse(s: &str) -> Result<Self, AuthError> {
        match s {
            "psk-blake3-v1" => Ok(Self::PskBlake3V1),
            "mldsa65-v1" => Ok(Self::MlDsa65V1),
            "slhdsa-shake128f-v1" => Ok(Self::SlhDsaShake128fV1),
            "hybrid-mldsa65-slhdsa-v1" => Ok(Self::HybridMlDsa65SlhDsaV1),
            other => Err(AuthError::UnsupportedAlg(other.to_owned())),
        }
    }
}

impl std::fmt::Display for AuthAlg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Serialized private credential held by a node (or shared symmetric secret for `psk-blake3-v1`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalKeyRecord {
    pub key_id: String,
    pub alg: AuthAlg,
    pub secret_b64: String,
}

/// Serialized verification record held by the peer (public key for PQC, or shared secret for PSK).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrustedKeyRecord {
    pub key_id: String,
    pub alg: AuthAlg,
    pub verify_b64: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthDirection {
    ServerToClient,
    ClientToServer,
}

impl AuthDirection {
    const fn tag(self) -> &'static [u8] {
        match self {
            Self::ServerToClient => b"server-to-client",
            Self::ClientToServer => b"client-to-server",
        }
    }
}

pub struct HandshakeTranscript<'a> {
    pub protocol_version: u16,
    pub negotiated_kx: &'a str,
    pub tls_exporter: &'a [u8; 32],
    pub hub_node_id: &'a str,
    pub peer_node_id: &'a str,
    pub peer_role: PeerRole,
    pub client_nonce: &'a [u8; NONCE_BYTES],
    pub server_nonce: &'a [u8; NONCE_BYTES],
}

impl HandshakeTranscript<'_> {
    /// Computes a collision-resistant, length-delimited BLAKE3 digest binding the TLS 1.3
    /// channel exporter secret, nonces, KEX group, identities, role, and message direction.
    pub fn digest(&self, direction: AuthDirection) -> [u8; 32] {
        let mut h = blake3::Hasher::new_derive_key("t3-link handshake transcript v1");
        let push_slice = |h: &mut blake3::Hasher, data: &[u8]| {
            h.update(&(data.len() as u32).to_be_bytes());
            h.update(data);
        };
        h.update(&self.protocol_version.to_be_bytes());
        push_slice(&mut h, direction.tag());
        push_slice(&mut h, self.negotiated_kx.as_bytes());
        push_slice(&mut h, self.tls_exporter);
        push_slice(&mut h, self.hub_node_id.as_bytes());
        push_slice(&mut h, self.peer_node_id.as_bytes());
        let role_bytes = match self.peer_role {
            PeerRole::Hub => b"hub".as_slice(),
            PeerRole::Spoke => b"spoke".as_slice(),
            PeerRole::Client => b"client".as_slice(),
            PeerRole::SpokeClient => b"spoke_client".as_slice(),
        };
        push_slice(&mut h, role_bytes);
        push_slice(&mut h, self.client_nonce);
        push_slice(&mut h, self.server_nonce);
        *h.finalize().as_bytes()
    }
}

pub fn random_bytes<const N: usize>() -> Result<[u8; N], AuthError> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|e| AuthError::Rng(e.to_string()))?;
    Ok(buf)
}

pub fn encode_b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_b64(s: &str) -> Result<Vec<u8>, AuthError> {
    URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|e| AuthError::InvalidBase64(e.to_string()))
}

pub fn decode_nonce(s: &str) -> Result<[u8; NONCE_BYTES], AuthError> {
    let bytes = decode_b64(s)?;
    bytes
        .try_into()
        .map_err(|_| AuthError::InvalidKey("nonce must be 32 bytes".into()))
}

fn slh_keygen() -> Result<(Vec<u8>, Vec<u8>), AuthError> {
    let sk_seed = Zeroizing::new(random_bytes::<SLH_SEED_PART_BYTES>()?);
    let sk_prf = Zeroizing::new(random_bytes::<SLH_SEED_PART_BYTES>()?);
    let pk_seed = Zeroizing::new(random_bytes::<SLH_SEED_PART_BYTES>()?);
    let sk = SlhSigningKey::<Shake128f>::slh_keygen_internal(&*sk_seed, &*sk_prf, &*pk_seed);
    let sk_bytes = sk.to_bytes().to_vec();
    // FIPS 205 SK layout: SK.seed (N) || SK.prf (N) || PK.seed (N) || PK.root (N); PK is the last 2*N bytes.
    let vk_bytes = sk_bytes[SLH_SEED_PART_BYTES * 2..].to_vec();
    debug_assert_eq!(vk_bytes.len(), SLH_SHAKE128S_VK_BYTES);
    Ok((sk_bytes, vk_bytes))
}

fn mldsa_keygen() -> Result<(Vec<u8>, Vec<u8>), AuthError> {
    let seed_bytes = Zeroizing::new(random_bytes::<MLDSA65_SEED_BYTES>()?);
    let seed = Seed::from(*seed_bytes);
    let sk = MlDsaSigningKey::<MlDsa65>::from_seed(&seed);
    let vk = sk.verifying_key().encode().to_vec();
    debug_assert_eq!(vk.len(), MLDSA65_VK_BYTES);
    Ok((seed_bytes.to_vec(), vk))
}

/// Generates a fresh `(LocalKeyRecord, TrustedKeyRecord)` pair for the chosen algorithm.
pub fn generate_keypair(
    key_id: impl Into<String>,
    alg: AuthAlg,
) -> Result<(LocalKeyRecord, TrustedKeyRecord), AuthError> {
    let key_id = key_id.into();
    let (secret, verify) = match alg {
        AuthAlg::PskBlake3V1 => {
            let psk = Zeroizing::new(random_bytes::<PSK_BYTES>()?);
            (psk.to_vec(), psk.to_vec())
        }
        AuthAlg::MlDsa65V1 => mldsa_keygen()?,
        AuthAlg::SlhDsaShake128fV1 => slh_keygen()?,
        AuthAlg::HybridMlDsa65SlhDsaV1 => {
            let (ml_sk, ml_vk) = mldsa_keygen()?;
            let (slh_sk, slh_vk) = slh_keygen()?;
            (pack_pair(&ml_sk, &slh_sk), pack_pair(&ml_vk, &slh_vk))
        }
    };
    let secret = Zeroizing::new(secret);
    Ok((
        LocalKeyRecord {
            key_id: key_id.clone(),
            alg,
            secret_b64: encode_b64(&secret),
        },
        TrustedKeyRecord {
            key_id,
            alg,
            verify_b64: encode_b64(&verify),
        },
    ))
}

/// Generates a short random key identifier suitable for dual-key rotation.
pub fn random_key_id(prefix: &str) -> Result<String, AuthError> {
    let bytes = random_bytes::<6>()?;
    Ok(format!("{prefix}-{}", encode_b64(&bytes)))
}

fn pack_pair(first: &[u8], second: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + first.len() + second.len());
    out.extend_from_slice(&(first.len() as u32).to_be_bytes());
    out.extend_from_slice(first);
    out.extend_from_slice(second);
    out
}

fn unpack_pair(buf: &[u8]) -> Result<(&[u8], &[u8]), AuthError> {
    if buf.len() < 4 {
        return Err(AuthError::InvalidKey("truncated hybrid blob".into()));
    }
    let first_len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let rest = &buf[4..];
    if first_len > rest.len() {
        return Err(AuthError::InvalidKey("hybrid length exceeds buffer".into()));
    }
    Ok(rest.split_at(first_len))
}

fn sign_mldsa65(seed_slice: &[u8], msg: &[u8]) -> Result<Vec<u8>, AuthError> {
    let seed_arr: [u8; MLDSA65_SEED_BYTES] = seed_slice
        .try_into()
        .map_err(|_| AuthError::InvalidKey("ML-DSA-65 seed must be 32 bytes".into()))?;
    let sk = MlDsaSigningKey::<MlDsa65>::from_seed(&Seed::from(seed_arr));
    let sig = sk
        .expanded_key()
        .sign_deterministic(msg, AUTH_CONTEXT)
        .map_err(|e| AuthError::SigningFailed(e.to_string()))?;
    Ok(sig.encode().to_vec())
}

fn verify_mldsa65(vk_slice: &[u8], msg: &[u8], sig_slice: &[u8]) -> Result<(), AuthError> {
    let vk_arr: [u8; MLDSA65_VK_BYTES] = vk_slice
        .try_into()
        .map_err(|_| AuthError::InvalidKey("invalid ML-DSA-65 verifying key length".into()))?;
    let vk = MlDsaVerifyingKey::<MlDsa65>::decode(&vk_arr.into());
    let sig_enc = sig_slice
        .try_into()
        .map_err(|_| AuthError::VerificationFailed)?;
    let sig = MlDsaSignature::<MlDsa65>::decode(&sig_enc).ok_or(AuthError::VerificationFailed)?;
    if vk.verify_with_context(msg, AUTH_CONTEXT, &sig) {
        Ok(())
    } else {
        Err(AuthError::VerificationFailed)
    }
}

fn sign_slhdsa(sk_slice: &[u8], msg: &[u8]) -> Result<Vec<u8>, AuthError> {
    let sk = SlhSigningKey::<Shake128f>::try_from(sk_slice)
        .map_err(|_| AuthError::InvalidKey("invalid SLH-DSA-SHAKE-128f secret key".into()))?;
    let opt_rand = Zeroizing::new(random_bytes::<SLH_SEED_PART_BYTES>()?);
    let sig = sk
        .try_sign_with_context(msg, AUTH_CONTEXT, Some(&*opt_rand))
        .map_err(|e| AuthError::SigningFailed(e.to_string()))?;
    Ok(sig.to_bytes().to_vec())
}

fn verify_slhdsa(vk_slice: &[u8], msg: &[u8], sig_slice: &[u8]) -> Result<(), AuthError> {
    let vk = SlhVerifyingKey::<Shake128f>::try_from(vk_slice)
        .map_err(|_| AuthError::InvalidKey("invalid SLH-DSA-SHAKE-128f verifying key".into()))?;
    let sig = SlhSignature::<Shake128f>::try_from(sig_slice)
        .map_err(|_| AuthError::VerificationFailed)?;
    vk.try_verify_with_context(msg, AUTH_CONTEXT, &sig)
        .map_err(|_| AuthError::VerificationFailed)
}

pub fn create_proof(
    key: &LocalKeyRecord,
    transcript: &HandshakeTranscript<'_>,
    direction: AuthDirection,
) -> Result<AuthProofWire, AuthError> {
    let msg = transcript.digest(direction);
    let secret = Zeroizing::new(decode_b64(&key.secret_b64)?);
    let proof_bytes = match key.alg {
        AuthAlg::PskBlake3V1 => {
            let psk: [u8; PSK_BYTES] = secret
                .as_slice()
                .try_into()
                .map_err(|_| AuthError::InvalidKey("PSK must be 32 bytes".into()))?;
            blake3::keyed_hash(&psk, &msg).as_bytes().to_vec()
        }
        AuthAlg::MlDsa65V1 => sign_mldsa65(&secret, &msg)?,
        AuthAlg::SlhDsaShake128fV1 => sign_slhdsa(&secret, &msg)?,
        AuthAlg::HybridMlDsa65SlhDsaV1 => {
            let (ml_sk, slh_sk) = unpack_pair(&secret)?;
            let ml_sig = sign_mldsa65(ml_sk, &msg)?;
            let slh_sig = sign_slhdsa(slh_sk, &msg)?;
            pack_pair(&ml_sig, &slh_sig)
        }
    };
    Ok(AuthProofWire {
        alg: key.alg.as_str().to_owned(),
        key_id: key.key_id.clone(),
        proof_b64: encode_b64(&proof_bytes),
    })
}

pub fn verify_proof(
    node_id: &str,
    trusted_keys: &[TrustedKeyRecord],
    proof: &AuthProofWire,
    transcript: &HandshakeTranscript<'_>,
    direction: AuthDirection,
) -> Result<(), AuthError> {
    let alg = AuthAlg::parse(&proof.alg)?;
    let record = trusted_keys
        .iter()
        .find(|k| k.key_id == proof.key_id)
        .ok_or_else(|| AuthError::UnknownKey {
            node_id: node_id.to_owned(),
            key_id: proof.key_id.clone(),
        })?;
    if record.alg != alg {
        return Err(AuthError::AlgMismatch {
            key_id: proof.key_id.clone(),
            expected: record.alg.as_str().to_owned(),
            actual: alg.as_str().to_owned(),
        });
    }
    let msg = transcript.digest(direction);
    let verify_bytes = Zeroizing::new(decode_b64(&record.verify_b64)?);
    let proof_bytes = decode_b64(&proof.proof_b64)?;

    match alg {
        AuthAlg::PskBlake3V1 => {
            let psk: [u8; PSK_BYTES] = verify_bytes
                .as_slice()
                .try_into()
                .map_err(|_| AuthError::InvalidKey("PSK must be 32 bytes".into()))?;
            let expected = blake3::keyed_hash(&psk, &msg);
            if proof_bytes.as_slice().ct_eq(expected.as_bytes()).into() {
                Ok(())
            } else {
                Err(AuthError::VerificationFailed)
            }
        }
        AuthAlg::MlDsa65V1 => verify_mldsa65(&verify_bytes, &msg, &proof_bytes),
        AuthAlg::SlhDsaShake128fV1 => verify_slhdsa(&verify_bytes, &msg, &proof_bytes),
        AuthAlg::HybridMlDsa65SlhDsaV1 => {
            let (ml_vk, slh_vk) = unpack_pair(&verify_bytes)?;
            let (ml_sig, slh_sig) = unpack_pair(&proof_bytes)?;
            verify_mldsa65(ml_vk, &msg, ml_sig)?;
            verify_slhdsa(slh_vk, &msg, slh_sig)?;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_transcript<'a>(
        exporter: &'a [u8; 32],
        cn: &'a [u8; 32],
        sn: &'a [u8; 32],
    ) -> HandshakeTranscript<'a> {
        HandshakeTranscript {
            protocol_version: 1,
            negotiated_kx: "MLKEM1024",
            tls_exporter: exporter,
            hub_node_id: "hetz",
            peer_node_id: "j3",
            peer_role: PeerRole::Spoke,
            client_nonce: cn,
            server_nonce: sn,
        }
    }

    #[test]
    fn roundtrips_every_pq_and_symmetric_algorithm() {
        let exporter = [7u8; 32];
        let cn = [1u8; 32];
        let sn = [2u8; 32];
        let transcript = sample_transcript(&exporter, &cn, &sn);

        for alg in [
            AuthAlg::PskBlake3V1,
            AuthAlg::MlDsa65V1,
            AuthAlg::SlhDsaShake128fV1,
            AuthAlg::HybridMlDsa65SlhDsaV1,
        ] {
            let (local, trusted) = generate_keypair(format!("k-{alg}"), alg).unwrap();
            let proof = create_proof(&local, &transcript, AuthDirection::ClientToServer).unwrap();
            verify_proof("j3", &[trusted.clone()], &proof, &transcript, AuthDirection::ClientToServer)
                .unwrap_or_else(|e| panic!("failed verifying {alg}: {e}"));

            // Direction mismatch must fail (prevents reflection attacks).
            assert!(
                verify_proof("j3", &[trusted.clone()], &proof, &transcript, AuthDirection::ServerToClient)
                    .is_err()
            );

            // Tampered TLS exporter secret must fail (prevents MITM / relay attacks).
            let other_exporter = [9u8; 32];
            let other = sample_transcript(&other_exporter, &cn, &sn);
            assert!(
                verify_proof("j3", &[trusted], &proof, &other, AuthDirection::ClientToServer).is_err()
            );
        }
    }

    #[test]
    fn supports_dual_key_rotation_across_algorithms() {
        let exporter = [4u8; 32];
        let cn = [5u8; 32];
        let sn = [6u8; 32];
        let transcript = sample_transcript(&exporter, &cn, &sn);

        let (old_local, old_trusted) = generate_keypair("k-old", AuthAlg::PskBlake3V1).unwrap();
        let (new_local, new_trusted) = generate_keypair("k-new", AuthAlg::MlDsa65V1).unwrap();
        let keyring = vec![old_trusted, new_trusted];

        let p_old = create_proof(&old_local, &transcript, AuthDirection::ClientToServer).unwrap();
        let p_new = create_proof(&new_local, &transcript, AuthDirection::ClientToServer).unwrap();
        verify_proof("j3", &keyring, &p_old, &transcript, AuthDirection::ClientToServer).unwrap();
        verify_proof("j3", &keyring, &p_new, &transcript, AuthDirection::ClientToServer).unwrap();
    }
}
