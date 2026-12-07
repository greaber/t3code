use std::net::SocketAddr;
use std::time::Duration;

use t3_link_proto::auth::{LocalKeyRecord, TrustedKeyRecord};
use t3_link_proto::wire::{NodeDescriptor, PeerRole};
use thiserror::Error;
use tokio::net::lookup_host;

use crate::handshake::{
    ClientAuthSuccess, HandshakeError, authenticate_to_hub, claim_pair_invite_on_session,
};
use crate::mux::MuxSession;
use crate::quic::{QuicClient, QuicError};
use crate::tcp_fallback::{TcpFallbackError, connect_tcp_fallback};

pub const DEFAULT_TCP_FALLBACK_DELAY: Duration = Duration::from_millis(400);
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone)]
pub struct DialOptions {
    pub quic_endpoint: String,
    pub tcp_fallback_endpoint: Option<String>,
    pub server_name: String,
    pub pinned_cert_sha256: Vec<String>,
    pub strict_pq: bool,
    pub fallback_delay: Duration,
    pub connect_timeout: Duration,
}

#[derive(Debug, Error)]
pub enum DialError {
    #[error("failed to resolve endpoint '{endpoint}': {source}")]
    Resolve {
        endpoint: String,
        source: std::io::Error,
    },
    #[error("quic error: {0}")]
    Quic(#[from] QuicError),
    #[error("tcp fallback error: {0}")]
    Tcp(#[from] TcpFallbackError),
    #[error("handshake error: {0}")]
    Handshake(#[from] HandshakeError),
    #[error("all transport attempts failed (quic: {quic}; tcp: {tcp})")]
    AllFailed { quic: String, tcp: String },
    #[error("connection attempt timed out")]
    Timeout,
}

pub struct ConnectedHub {
    pub session: MuxSession,
    pub quic_client: Option<QuicClient>,
    pub auth: ClientAuthSuccess,
}

async fn resolve_first(endpoint: &str) -> Result<SocketAddr, DialError> {
    if let Ok(addr) = endpoint.parse::<SocketAddr>() {
        return Ok(addr);
    }
    lookup_host(endpoint)
        .await
        .map_err(|source| DialError::Resolve {
            endpoint: endpoint.to_owned(),
            source,
        })?
        .next()
        .ok_or_else(|| DialError::Resolve {
            endpoint: endpoint.to_owned(),
            source: std::io::Error::new(std::io::ErrorKind::NotFound, "no addresses resolved"),
        })
}

/// Happy Eyeballs connector: races **transport** establishment only (QUIC first, then PQ TLS/TCP
/// fallback after `fallback_delay` if UDP is blocked), and then runs channel-bound mutual auth
/// once on the winning session without triggering duplicate PQC handshakes.
pub async fn dial_hub(
    opts: &DialOptions,
    node_id: &str,
    role: PeerRole,
    local_key: &LocalKeyRecord,
    hub_trusted_keys: &[TrustedKeyRecord],
    descriptor: Option<NodeDescriptor>,
) -> Result<ConnectedHub, DialError> {
    tokio::time::timeout(opts.connect_timeout, async {
        let (session, quic_client) = connect_transport(opts).await?;
        let auth = authenticate_to_hub(
            &session,
            node_id,
            role,
            local_key,
            hub_trusted_keys,
            descriptor,
        )
        .await?;
        Ok(ConnectedHub {
            session,
            quic_client,
            auth,
        })
    })
    .await
    .map_err(|_| DialError::Timeout)?
}

/// Redeems a single-use pairing code over a cert-pinned PQ QUIC (or TLS/TCP fallback) session
/// and returns the JSON-encoded `NodeConfig` minted by the hub.
pub async fn claim_pair_invite(opts: &DialOptions, pair_code: &str) -> Result<String, DialError> {
    tokio::time::timeout(opts.connect_timeout, async {
        let (session, _quic_client) = connect_transport(opts).await?;
        let res = claim_pair_invite_on_session(&session, pair_code).await;
        session.close(0, "paired");
        Ok(res?)
    })
    .await
    .map_err(|_| DialError::Timeout)?
}

async fn connect_transport(opts: &DialOptions) -> Result<(MuxSession, Option<QuicClient>), DialError> {
    let Some(tcp_ep) = opts.tcp_fallback_endpoint.as_deref() else {
        return connect_quic_only(opts).await;
    };

    let quic_fut = connect_quic_only(opts);
    tokio::pin!(quic_fut);

    let quic_err = tokio::select! {
        res = &mut quic_fut => {
            match res {
                Ok(pair) => return Ok(pair),
                Err(err) => Some(err.to_string()),
            }
        }
        () = tokio::time::sleep(opts.fallback_delay) => None,
    };

    if let Some(q_err) = quic_err {
        tracing::debug!(error = %q_err, "QUIC connect failed immediately; trying TLS/TCP fallback");
        return connect_tcp_only(tcp_ep, opts)
            .await
            .map_err(|t_err| DialError::AllFailed {
                quic: q_err,
                tcp: t_err.to_string(),
            });
    }

    let tcp_fut = connect_tcp_only(tcp_ep, opts);
    tokio::pin!(tcp_fut);

    tokio::select! {
        q_res = &mut quic_fut => match q_res {
            Ok(pair) => Ok(pair),
            Err(q_err) => tcp_fut.await.map_err(|t_err| DialError::AllFailed {
                quic: q_err.to_string(),
                tcp: t_err.to_string(),
            }),
        },
        t_res = &mut tcp_fut => match t_res {
            Ok(pair) => Ok(pair),
            Err(t_err) => quic_fut.await.map_err(|q_err| DialError::AllFailed {
                quic: q_err.to_string(),
                tcp: t_err.to_string(),
            }),
        },
    }
}

async fn connect_quic_only(opts: &DialOptions) -> Result<(MuxSession, Option<QuicClient>), DialError> {
    let addr = resolve_first(&opts.quic_endpoint).await?;
    let client = QuicClient::new(&opts.pinned_cert_sha256, opts.strict_pq, addr.is_ipv6())?;
    let session = client.connect(addr, &opts.server_name).await?;
    Ok((session, Some(client)))
}

async fn connect_tcp_only(
    tcp_endpoint: &str,
    opts: &DialOptions,
) -> Result<(MuxSession, Option<QuicClient>), DialError> {
    let addr = resolve_first(tcp_endpoint).await?;
    let session = connect_tcp_fallback(
        addr,
        &opts.server_name,
        &opts.pinned_cert_sha256,
        opts.strict_pq,
    )
    .await?;
    Ok((session, None))
}
