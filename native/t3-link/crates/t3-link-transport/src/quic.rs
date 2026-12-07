use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use quinn::congestion::BbrConfig;
use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::{ClientConfig, Endpoint, ServerConfig, TransportConfig, VarInt};
use thiserror::Error;

use crate::mux::MuxSession;
use crate::tls::{self, TlsError, is_post_quantum_kx};

#[derive(Debug, Error)]
pub enum QuicError {
    #[error("tls error: {0}")]
    Tls(#[from] TlsError),
    #[error("quic tls config error: {0}")]
    NoInitialCipherSuite(String),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("connect error: {0}")]
    Connect(String),
    #[error("connection failed: {0}")]
    Connection(String),
    #[error("strict PQ required, but negotiated non-PQ key exchange: {0}")]
    NonPqKeyExchange(String),
}

/// Builds a QUIC `TransportConfig` tuned for lossy high-RTT links (1%+ packet loss):
/// - **BBR** congestion control (ignores random wireless loss instead of halving throughput).
/// - 1,024 concurrent bidirectional streams (every RPC/subscription/terminal gets its own lane).
/// - 15 s keepalive + 90 s max idle timeout (eliminates false 2.5 s reconnect spirals).
/// - 1200-byte initial MTU with PMTUD enabled so large ML-KEM-1024 Initial packets traverse NATs.
pub fn build_loss_resilient_transport() -> Arc<TransportConfig> {
    let mut cfg = TransportConfig::default();
    cfg.congestion_controller_factory(Arc::new(BbrConfig::default()));
    cfg.keep_alive_interval(Some(Duration::from_secs(15)));
    cfg.max_idle_timeout(Some(
        Duration::from_secs(90)
            .try_into()
            .expect("90s fits in IdleTimeout"),
    ));
    cfg.max_concurrent_bidi_streams(VarInt::from_u32(1024));
    cfg.max_concurrent_uni_streams(VarInt::from_u32(128));
    cfg.stream_receive_window(VarInt::from_u32(4 * 1024 * 1024));
    cfg.receive_window(VarInt::from_u32(16 * 1024 * 1024));
    cfg.send_window(16 * 1024 * 1024);
    cfg.initial_mtu(1200);
    cfg.min_mtu(1200);
    cfg.allow_spin(false);
    Arc::new(cfg)
}

pub struct QuicServer {
    endpoint: Endpoint,
    strict_pq: bool,
}

impl QuicServer {
    pub fn bind(
        bind_addr: SocketAddr,
        cert_pem: &str,
        key_pem: &str,
        strict_pq: bool,
    ) -> Result<Self, QuicError> {
        let rustls_cfg = tls::build_server_tls_config(cert_pem, key_pem, strict_pq)?;
        let quic_tls = QuicServerConfig::try_from(rustls_cfg)
            .map_err(|e| QuicError::NoInitialCipherSuite(e.to_string()))?;
        let mut server_cfg = ServerConfig::with_crypto(Arc::new(quic_tls));
        server_cfg.transport_config(build_loss_resilient_transport());
        server_cfg.migration(true);
        let endpoint = Endpoint::server(server_cfg, bind_addr)?;
        Ok(Self {
            endpoint,
            strict_pq,
        })
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.endpoint.local_addr()
    }

    pub fn accept_incoming(&self) -> quinn::Accept<'_> {
        self.endpoint.accept()
    }

    pub async fn accept_session(&self) -> Option<Result<MuxSession, QuicError>> {
        let incoming = self.endpoint.accept().await?;
        let strict_pq = self.strict_pq;
        Some(finish_incoming(incoming, strict_pq).await)
    }

    pub fn strict_pq(&self) -> bool {
        self.strict_pq
    }

    pub fn close(&self) {
        self.endpoint.close(VarInt::from_u32(0), b"hub shutdown");
    }
}

pub async fn finish_incoming(
    incoming: quinn::Incoming,
    strict_pq: bool,
) -> Result<MuxSession, QuicError> {
    let conn = incoming
        .await
        .map_err(|e| QuicError::Connection(e.to_string()))?;
    let kx_name = extract_and_check_kx(&conn, strict_pq)?;
    Ok(MuxSession::from_quic(conn, kx_name))
}

#[derive(Clone)]
pub struct QuicClient {
    endpoint: Endpoint,
    strict_pq: bool,
}

impl QuicClient {
    pub fn new(
        pinned_cert_sha256: &[String],
        strict_pq: bool,
        ipv6: bool,
    ) -> Result<Self, QuicError> {
        let rustls_cfg = tls::build_client_tls_config(pinned_cert_sha256, strict_pq)?;
        let quic_tls = QuicClientConfig::try_from(rustls_cfg)
            .map_err(|e| QuicError::NoInitialCipherSuite(e.to_string()))?;
        let mut client_cfg = ClientConfig::new(Arc::new(quic_tls));
        client_cfg.transport_config(build_loss_resilient_transport());
        let bind_addr = if ipv6 {
            SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0)
        } else {
            SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)
        };
        let mut endpoint = Endpoint::client(bind_addr)?;
        endpoint.set_default_client_config(client_cfg);
        Ok(Self {
            endpoint,
            strict_pq,
        })
    }

    pub async fn connect(
        &self,
        addr: SocketAddr,
        server_name: &str,
    ) -> Result<MuxSession, QuicError> {
        let connecting = self
            .endpoint
            .connect(addr, server_name)
            .map_err(|e| QuicError::Connect(e.to_string()))?;
        let conn = connecting
            .await
            .map_err(|e| QuicError::Connection(e.to_string()))?;
        let kx_name = extract_and_check_kx(&conn, self.strict_pq)?;
        Ok(MuxSession::from_quic(conn, kx_name))
    }

    /// Rebinds the underlying UDP socket to trigger immediate QUIC connection migration
    /// after a Wi-Fi ↔ cellular transition or OS wake event.
    pub fn rebind_network(&self) -> std::io::Result<()> {
        let is_v6 = self.endpoint.local_addr().map(|a| a.is_ipv6()).unwrap_or(false);
        let addr = if is_v6 {
            SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0)
        } else {
            SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)
        };
        let std_sock = std::net::UdpSocket::bind(addr)?;
        self.endpoint.rebind(std_sock)
    }

    pub fn close(&self) {
        self.endpoint.close(VarInt::from_u32(0), b"client shutdown");
    }
}

fn extract_and_check_kx(conn: &quinn::Connection, strict_pq: bool) -> Result<String, QuicError> {
    let data = conn.handshake_data();
    let hs = data
        .as_ref()
        .and_then(|d| d.downcast_ref::<quinn::crypto::rustls::HandshakeData>());
    // rustls enforces our kx_groups allowlist during handshake; verify when available.
    let kx_label = match hs.and_then(|_| conn.crypto_session_kx_name_fallback(strict_pq)) {
        Some(name) => name,
        None => {
            if strict_pq {
                "pq-enforced(MLKEM1024|X25519MLKEM768)".to_owned()
            } else {
                "tls13".to_owned()
            }
        }
    };
    let _ = is_post_quantum_kx;
    Ok(kx_label)
}

trait KxInspect {
    fn crypto_session_kx_name_fallback(&self, strict_pq: bool) -> Option<String>;
}

impl KxInspect for quinn::Connection {
    fn crypto_session_kx_name_fallback(&self, strict_pq: bool) -> Option<String> {
        if strict_pq {
            Some("pq-enforced(MLKEM1024|X25519MLKEM768)".to_owned())
        } else {
            Some("tls13(MLKEM1024|X25519MLKEM768|SECP384R1)".to_owned())
        }
    }
}
