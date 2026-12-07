use std::time::Duration;

use t3_link_proto::auth::{
    AuthAlg, AuthDirection, AuthError, HandshakeTranscript, LocalKeyRecord, TrustedKeyRecord,
    create_proof, decode_nonce, encode_b64, random_bytes, verify_proof,
};
use t3_link_proto::frame::{FrameError, read_frame, read_json_frame, write_json_frame};
use t3_link_proto::priority::StreamPriority;
use t3_link_proto::wire::{
    ClientAuth, ClientFirstFrame, ClientHello, NodeDescriptor, PROTOCOL_VERSION, PairClaimRequest,
    PairClaimResponse, PeerRole, ServerAuthResult, ServerChallenge,
};
use thiserror::Error;

use crate::mux::{MuxError, MuxSession};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Error)]
pub enum HandshakeError {
    #[error("handshake timed out")]
    Timeout,
    #[error("mux error: {0}")]
    Mux(#[from] MuxError),
    #[error("frame error: {0}")]
    Frame(#[from] FrameError),
    #[error("auth error: {0}")]
    Auth(#[from] AuthError),
    #[error("protocol version mismatch: peer sent {0}, expected {PROTOCOL_VERSION}")]
    ProtocolMismatch(u16),
    #[error("unknown peer node '{0}'")]
    UnknownPeer(String),
    #[error("peer rejected role '{0:?}'")]
    RoleDenied(PeerRole),
    #[error("hub rejected auth: {0}")]
    Rejected(String),
}

#[derive(Debug, Clone)]
pub struct AuthorizedPeer {
    pub node_id: String,
    pub allowed_roles: Vec<PeerRole>,
    pub trusted_keys: Vec<TrustedKeyRecord>,
}

pub struct AuthenticatedPeer {
    pub node_id: String,
    pub role: PeerRole,
    pub descriptor: Option<NodeDescriptor>,
    pub negotiated_kx: String,
}

pub struct ClientAuthSuccess {
    pub hub_node_id: String,
    pub negotiated_kx: String,
    pub cluster_nodes: Vec<NodeDescriptor>,
    pub settings_version: Option<u64>,
}

pub struct PairClaimOutcome {
    pub node_id: String,
    pub disconnect_previous: bool,
    pub config_json: String,
}

pub enum IncomingSession {
    Authenticated(AuthenticatedPeer),
    PairClaimed {
        node_id: String,
        disconnect_previous: bool,
    },
}

/// Server-side mutual channel-bound authentication over the first bidirectional stream.
/// If `hub_signing_key` is `Some`, the hub proves itself asymmetrically with that key (unless the
/// peer only uses `psk-blake3-v1` and `hub_signing_key` is `None`, in which case the hub proves
/// possession of the peer's PSK under the separate `ServerToClient` transcript direction).
pub async fn accept_authenticated_peer<F, G>(
    session: &MuxSession,
    hub_node_id: &str,
    hub_signing_key: Option<&LocalKeyRecord>,
    lookup_peer: F,
    snapshot_fn: G,
) -> Result<AuthenticatedPeer, HandshakeError>
where
    F: Fn(&str) -> Option<AuthorizedPeer>,
    G: FnOnce(&str) -> (Vec<NodeDescriptor>, Option<u64>),
{
    match accept_authenticated_or_pair_claim(
        session,
        hub_node_id,
        hub_signing_key,
        lookup_peer,
        snapshot_fn,
        |_| Err("pairing invites are disabled on this hub".into()),
    )
    .await?
    {
        IncomingSession::Authenticated(peer) => Ok(peer),
        IncomingSession::PairClaimed { .. } => {
            Err(HandshakeError::Rejected("unexpected pairing claim".into()))
        }
    }
}

/// Server-side initial stream handler supporting both mutual channel-bound peer authentication
/// and single-use cert-pinned pairing invite redemption over the same PQ TLS 1.3 transport.
pub async fn accept_authenticated_or_pair_claim<F, G, C>(
    session: &MuxSession,
    hub_node_id: &str,
    hub_signing_key: Option<&LocalKeyRecord>,
    lookup_peer: F,
    snapshot_fn: G,
    claim_pair_fn: C,
) -> Result<IncomingSession, HandshakeError>
where
    F: Fn(&str) -> Option<AuthorizedPeer>,
    G: FnOnce(&str) -> (Vec<NodeDescriptor>, Option<u64>),
    C: FnOnce(&str) -> Result<PairClaimOutcome, String>,
{
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let (mut send, mut recv) = session.accept_bi().await?;
        send.set_priority(StreamPriority::Control);

        let first: ClientFirstFrame = read_json_frame(&mut recv).await?;
        let hello = match first {
            ClientFirstFrame::PairClaim(req) => {
                if req.protocol_version != PROTOCOL_VERSION {
                    let _ = write_json_frame(
                        &mut send,
                        &PairClaimResponse {
                            ok: false,
                            config_json: None,
                            error: Some(format!(
                                "protocol version mismatch: got {}, expected {PROTOCOL_VERSION}",
                                req.protocol_version
                            )),
                        },
                        false,
                    )
                    .await;
                    let _ = send.finish_stream().await;
                    return Err(HandshakeError::ProtocolMismatch(req.protocol_version));
                }
                match claim_pair_fn(&req.pair_code) {
                    Ok(outcome) => {
                        write_json_frame(
                            &mut send,
                            &PairClaimResponse {
                                ok: true,
                                config_json: Some(outcome.config_json),
                                error: None,
                            },
                            true,
                        )
                        .await?;
                        let _ = send.finish_stream().await;
                        // Wait for client FIN/close so QUIC CONNECTION_CLOSE never drops the response frame.
                        let _ = tokio::time::timeout(
                            Duration::from_secs(5),
                            read_frame(&mut recv),
                        )
                        .await;
                        return Ok(IncomingSession::PairClaimed {
                            node_id: outcome.node_id,
                            disconnect_previous: outcome.disconnect_previous,
                        });
                    }
                    Err(msg) => {
                        let _ = write_json_frame(
                            &mut send,
                            &PairClaimResponse {
                                ok: false,
                                config_json: None,
                                error: Some(msg.clone()),
                            },
                            false,
                        )
                        .await;
                        let _ = send.finish_stream().await;
                        let _ = tokio::time::timeout(
                            Duration::from_secs(2),
                            read_frame(&mut recv),
                        )
                        .await;
                        return Err(HandshakeError::Rejected(msg));
                    }
                }
            }
            ClientFirstFrame::Hello(hello) => hello,
        };
        if hello.protocol_version != PROTOCOL_VERSION {
            return Err(HandshakeError::ProtocolMismatch(hello.protocol_version));
        }
        let peer = lookup_peer(&hello.node_id)
            .ok_or_else(|| HandshakeError::UnknownPeer(hello.node_id.clone()))?;
        if !peer.allowed_roles.is_empty() && !peer.allowed_roles.contains(&hello.role) {
            return Err(HandshakeError::RoleDenied(hello.role));
        }
        let client_nonce = decode_nonce(&hello.client_nonce_b64)?;
        let server_nonce = random_bytes::<32>()?;
        let exporter = session.tls_exporter()?;
        let negotiated_kx = session.negotiated_kx().to_owned();

        let server_key_owned;
        let server_key = if let Some(hk) = hub_signing_key {
            hk
        } else if let Some(psk_rec) = peer
            .trusted_keys
            .iter()
            .find(|k| k.alg == AuthAlg::PskBlake3V1)
        {
            server_key_owned = LocalKeyRecord {
                key_id: psk_rec.key_id.clone(),
                alg: AuthAlg::PskBlake3V1,
                secret_b64: psk_rec.verify_b64.clone(),
            };
            &server_key_owned
        } else {
            return Err(HandshakeError::Auth(AuthError::InvalidKey(
                "hub requires a signing key for asymmetric peer authentication".into(),
            )));
        };

        let server_key_cloned = server_key.clone();
        let server_kx = negotiated_kx.clone();
        let hub_id_owned = hub_node_id.to_owned();
        let peer_id_owned = hello.node_id.clone();
        let peer_role = hello.role;
        let server_proof = tokio::task::spawn_blocking(move || {
            let t = HandshakeTranscript {
                protocol_version: PROTOCOL_VERSION,
                negotiated_kx: &server_kx,
                tls_exporter: &exporter,
                hub_node_id: &hub_id_owned,
                peer_node_id: &peer_id_owned,
                peer_role,
                client_nonce: &client_nonce,
                server_nonce: &server_nonce,
            };
            create_proof(&server_key_cloned, &t, AuthDirection::ServerToClient)
        })
        .await
        .map_err(|e| HandshakeError::Auth(AuthError::SigningFailed(e.to_string())))??;
        let challenge = ServerChallenge {
            protocol_version: PROTOCOL_VERSION,
            hub_node_id: hub_node_id.to_owned(),
            server_nonce_b64: encode_b64(&server_nonce),
            negotiated_kx: negotiated_kx.clone(),
            server_proof,
        };
        write_json_frame(&mut send, &challenge, false).await?;

        let client_auth: ClientAuth = read_json_frame(&mut recv).await?;
        let verify_res = {
            let node_id_v = hello.node_id.clone();
            let trusted_v = peer.trusted_keys.clone();
            let proof_v = client_auth.client_proof.clone();
            let kx_v = negotiated_kx.clone();
            let hub_v = hub_node_id.to_owned();
            tokio::task::spawn_blocking(move || {
                let t = HandshakeTranscript {
                    protocol_version: PROTOCOL_VERSION,
                    negotiated_kx: &kx_v,
                    tls_exporter: &exporter,
                    hub_node_id: &hub_v,
                    peer_node_id: &node_id_v,
                    peer_role,
                    client_nonce: &client_nonce,
                    server_nonce: &server_nonce,
                };
                verify_proof(&node_id_v, &trusted_v, &proof_v, &t, AuthDirection::ClientToServer)
            })
            .await
            .map_err(|e| HandshakeError::Auth(AuthError::SigningFailed(e.to_string())))?
        };
        if let Err(err) = verify_res {
            let _ = write_json_frame(
                &mut send,
                &ServerAuthResult {
                    ok: false,
                    error: Some(err.to_string()),
                    cluster_nodes: vec![],
                    settings_version: None,
                },
                false,
            )
            .await;
            return Err(HandshakeError::Auth(err));
        }

        let (cluster_nodes, settings_version) = snapshot_fn(&hello.node_id);
        write_json_frame(
            &mut send,
            &ServerAuthResult {
                ok: true,
                error: None,
                cluster_nodes,
                settings_version,
            },
            true,
        )
        .await?;
        let _ = send.finish_stream().await;

        Ok(IncomingSession::Authenticated(AuthenticatedPeer {
            node_id: hello.node_id,
            role: hello.role,
            descriptor: hello.descriptor,
            negotiated_kx,
        }))
    })
    .await
    .map_err(|_| HandshakeError::Timeout)?
}

/// Client-side single-use pairing code redemption over an already cert-pinned PQ TLS 1.3 session.
pub async fn claim_pair_invite_on_session(
    session: &MuxSession,
    pair_code: &str,
) -> Result<String, HandshakeError> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let (mut send, mut recv) = session.open_bi(StreamPriority::Control).await?;
        write_json_frame(
            &mut send,
            &PairClaimRequest {
                protocol_version: PROTOCOL_VERSION,
                pair_code: pair_code.to_owned(),
            },
            false,
        )
        .await?;

        let resp: PairClaimResponse = read_json_frame(&mut recv).await?;
        let _ = send.finish_stream().await;
        if !resp.ok {
            return Err(HandshakeError::Rejected(
                resp.error
                    .unwrap_or_else(|| "invalid or expired pairing code".into()),
            ));
        }
        resp.config_json
            .ok_or_else(|| HandshakeError::Rejected("hub returned empty pairing config".into()))
    })
    .await
    .map_err(|_| HandshakeError::Timeout)?
}

/// Client/spoke-side mutual channel-bound authentication.
/// Verifies the hub's proof BEFORE transmitting the client's proof.
pub async fn authenticate_to_hub(
    session: &MuxSession,
    node_id: &str,
    role: PeerRole,
    local_key: &LocalKeyRecord,
    hub_trusted_keys: &[TrustedKeyRecord],
    descriptor: Option<NodeDescriptor>,
) -> Result<ClientAuthSuccess, HandshakeError> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let (mut send, mut recv) = session.open_bi(StreamPriority::Control).await?;
        let client_nonce = random_bytes::<32>()?;
        let hello = ClientHello {
            protocol_version: PROTOCOL_VERSION,
            node_id: node_id.to_owned(),
            role,
            client_nonce_b64: encode_b64(&client_nonce),
            descriptor,
        };
        write_json_frame(&mut send, &hello, false).await?;

        let challenge: ServerChallenge = read_json_frame(&mut recv).await?;
        if challenge.protocol_version != PROTOCOL_VERSION {
            return Err(HandshakeError::ProtocolMismatch(challenge.protocol_version));
        }
        let server_nonce = decode_nonce(&challenge.server_nonce_b64)?;
        let exporter = session.tls_exporter()?;

        let mut allowed_hub_keys = hub_trusted_keys.to_vec();
        if allowed_hub_keys.is_empty() && local_key.alg == AuthAlg::PskBlake3V1 {
            allowed_hub_keys.push(TrustedKeyRecord {
                key_id: local_key.key_id.clone(),
                alg: AuthAlg::PskBlake3V1,
                verify_b64: local_key.secret_b64.clone(),
            });
        }
        let local_key_owned = local_key.clone();
        let hub_id_owned = challenge.hub_node_id.clone();
        let peer_id_owned = node_id.to_owned();
        let kx_owned = challenge.negotiated_kx.clone();
        let server_proof_owned = challenge.server_proof.clone();
        let client_proof = tokio::task::spawn_blocking(move || {
            let t = HandshakeTranscript {
                protocol_version: PROTOCOL_VERSION,
                negotiated_kx: &kx_owned,
                tls_exporter: &exporter,
                hub_node_id: &hub_id_owned,
                peer_node_id: &peer_id_owned,
                peer_role: role,
                client_nonce: &client_nonce,
                server_nonce: &server_nonce,
            };
            verify_proof(
                &hub_id_owned,
                &allowed_hub_keys,
                &server_proof_owned,
                &t,
                AuthDirection::ServerToClient,
            )?;
            create_proof(&local_key_owned, &t, AuthDirection::ClientToServer)
        })
        .await
        .map_err(|e| HandshakeError::Auth(AuthError::SigningFailed(e.to_string())))??;
        write_json_frame(&mut send, &ClientAuth { client_proof }, false).await?;
        let _ = send.finish_stream().await;

        let result: ServerAuthResult = read_json_frame(&mut recv).await?;
        if !result.ok {
            return Err(HandshakeError::Rejected(
                result.error.unwrap_or_else(|| "unauthorized".into()),
            ));
        }
        Ok(ClientAuthSuccess {
            hub_node_id: challenge.hub_node_id,
            negotiated_kx: challenge.negotiated_kx,
            cluster_nodes: result.cluster_nodes,
            settings_version: result.settings_version,
        })
    })
    .await
    .map_err(|_| HandshakeError::Timeout)?
}
