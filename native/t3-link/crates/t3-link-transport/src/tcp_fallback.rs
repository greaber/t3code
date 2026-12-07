use std::net::SocketAddr;
use std::sync::Arc;
use std::task::Poll;

use futures_util::future::poll_fn;
use rustls::pki_types::ServerName;
use thiserror::Error;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_util::compat::TokioAsyncReadCompatExt;

use crate::mux::{MuxError, MuxSession, YamuxHandle};
use crate::tls::{
    self, TLS_EXPORTER_CONTEXT, TLS_EXPORTER_LABEL, TlsError, is_post_quantum_kx,
};

#[derive(Debug, Error)]
pub enum TcpFallbackError {
    #[error("tls error: {0}")]
    Tls(#[from] TlsError),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid server name: {0}")]
    ServerName(String),
    #[error("strict PQ required, but negotiated non-PQ key exchange: {0}")]
    NonPqKeyExchange(String),
    #[error("tls exporter error: {0}")]
    Exporter(String),
}

pub struct TcpFallbackServer {
    listener: TcpListener,
    acceptor: TlsAcceptor,
    strict_pq: bool,
}

impl TcpFallbackServer {
    pub async fn bind(
        bind_addr: SocketAddr,
        cert_pem: &str,
        key_pem: &str,
        strict_pq: bool,
    ) -> Result<Self, TcpFallbackError> {
        let rustls_cfg = tls::build_server_tls_config(cert_pem, key_pem, strict_pq)?;
        let listener = TcpListener::bind(bind_addr).await?;
        Ok(Self {
            listener,
            acceptor: TlsAcceptor::from(Arc::new(rustls_cfg)),
            strict_pq,
        })
    }

    pub fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.listener.local_addr()
    }

    pub async fn accept_raw(&self) -> std::io::Result<(TcpStream, SocketAddr)> {
        self.listener.accept().await
    }

    pub fn acceptor(&self) -> TlsAcceptor {
        self.acceptor.clone()
    }

    pub fn strict_pq(&self) -> bool {
        self.strict_pq
    }

    pub async fn accept_session(&self) -> Result<MuxSession, TcpFallbackError> {
        let (tcp, addr) = self.listener.accept().await?;
        finish_server_tcp(tcp, addr, &self.acceptor, self.strict_pq).await
    }
}

pub async fn finish_server_tcp(
    tcp: TcpStream,
    addr: SocketAddr,
    acceptor: &TlsAcceptor,
    strict_pq: bool,
) -> Result<MuxSession, TcpFallbackError> {
    let _ = tcp.set_nodelay(true);
    let tls_stream = acceptor.accept(tcp).await?;
    let (_, server_conn) = tls_stream.get_ref();
    let (exporter, kx_name) = extract_tls_binding(
        server_conn.negotiated_key_exchange_group().map(|g| g.name()),
        |out| server_conn.export_keying_material(out, TLS_EXPORTER_LABEL, Some(TLS_EXPORTER_CONTEXT)),
        strict_pq,
    )?;
    Ok(spawn_yamux(tls_stream, addr, yamux::Mode::Server, exporter, kx_name))
}

pub async fn connect_tcp_fallback(
    addr: SocketAddr,
    server_name: &str,
    pinned_cert_sha256: &[String],
    strict_pq: bool,
) -> Result<MuxSession, TcpFallbackError> {
    let rustls_cfg = tls::build_client_tls_config(pinned_cert_sha256, strict_pq)?;
    let connector = TlsConnector::from(Arc::new(rustls_cfg));
    let sni = ServerName::try_from(server_name.to_owned())
        .map_err(|e| TcpFallbackError::ServerName(e.to_string()))?;
    let tcp = TcpStream::connect(addr).await?;
    let _ = tcp.set_nodelay(true);
    let tls_stream = connector.connect(sni, tcp).await?;
    let (_, client_conn) = tls_stream.get_ref();
    let (exporter, kx_name) = extract_tls_binding(
        client_conn.negotiated_key_exchange_group().map(|g| g.name()),
        |out| client_conn.export_keying_material(out, TLS_EXPORTER_LABEL, Some(TLS_EXPORTER_CONTEXT)),
        strict_pq,
    )?;
    Ok(spawn_yamux(tls_stream, addr, yamux::Mode::Client, exporter, kx_name))
}

fn extract_tls_binding<F>(
    group: Option<rustls::NamedGroup>,
    export_fn: F,
    strict_pq: bool,
) -> Result<([u8; 32], String), TcpFallbackError>
where
    F: FnOnce(&mut [u8; 32]) -> Result<&mut [u8; 32], rustls::Error>,
{
    let kx_name = match group {
        Some(g) => {
            if strict_pq && !is_post_quantum_kx(g) {
                return Err(TcpFallbackError::NonPqKeyExchange(format!("{g:?}")));
            }
            format!("{g:?}")
        }
        None => {
            if strict_pq {
                return Err(TcpFallbackError::NonPqKeyExchange("unknown".into()));
            }
            "tls13".to_owned()
        }
    };
    let mut exporter = [0u8; 32];
    export_fn(&mut exporter).map_err(|e| TcpFallbackError::Exporter(e.to_string()))?;
    Ok((exporter, kx_name))
}

fn spawn_yamux<S>(
    stream: S,
    remote_addr: SocketAddr,
    mode: yamux::Mode,
    exporter: [u8; 32],
    negotiated_kx: String,
) -> MuxSession
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let mut cfg = yamux::Config::default();
    cfg.set_max_num_streams(1024);
    cfg.set_read_after_close(true);
    let mut conn = yamux::Connection::new(stream.compat(), cfg, mode);

    let (open_tx, mut open_rx) =
        mpsc::channel::<oneshot::Sender<Result<yamux::Stream, MuxError>>>(128);
    let (accept_tx, accept_rx) = mpsc::channel::<yamux::Stream>(128);
    let (close_tx, mut close_rx) = mpsc::channel::<()>(1);

    tokio::spawn(async move {
        let mut pending_open: Option<oneshot::Sender<Result<yamux::Stream, MuxError>>> = None;
        let _ = poll_fn(|cx| {
            if close_rx.poll_recv(cx).is_ready() {
                if let Some(reply) = pending_open.take() {
                    let _ = reply.send(Err(MuxError::Closed("session closed".into())));
                }
                return match conn.poll_close(cx) {
                    Poll::Ready(_) => Poll::Ready(()),
                    Poll::Pending => Poll::Pending,
                };
            }

            loop {
                let mut progressed = false;

                if pending_open.is_none()
                    && let Poll::Ready(Some(reply)) = open_rx.poll_recv(cx)
                {
                    pending_open = Some(reply);
                    progressed = true;
                }

                if let Some(reply) = pending_open.take() {
                    match conn.poll_new_outbound(cx) {
                        Poll::Ready(Ok(stream)) => {
                            let _ = reply.send(Ok(stream));
                            progressed = true;
                        }
                        Poll::Ready(Err(err)) => {
                            let _ = reply.send(Err(MuxError::Stream(err.to_string())));
                            return Poll::Ready(());
                        }
                        Poll::Pending => {
                            pending_open = Some(reply);
                        }
                    }
                }

                match conn.poll_next_inbound(cx) {
                    Poll::Ready(Some(Ok(stream))) => {
                        if accept_tx.try_send(stream).is_err() {
                            tracing::warn!(%remote_addr, "dropping yamux inbound stream: queue full");
                        }
                        progressed = true;
                    }
                    Poll::Ready(Some(Err(err))) => {
                        tracing::debug!(%remote_addr, error = %err, "yamux inbound error");
                        if let Some(reply) = pending_open.take() {
                            let _ = reply.send(Err(MuxError::Closed(err.to_string())));
                        }
                        return Poll::Ready(());
                    }
                    Poll::Ready(None) => {
                        if let Some(reply) = pending_open.take() {
                            let _ = reply.send(Err(MuxError::Closed("peer closed yamux".into())));
                        }
                        return Poll::Ready(());
                    }
                    Poll::Pending => {}
                }

                if !progressed {
                    return Poll::Pending;
                }
            }
        })
        .await;
    });

    MuxSession::from_yamux(YamuxHandle {
        remote_addr,
        exporter,
        negotiated_kx,
        open_tx,
        accept_rx: tokio::sync::Mutex::new(accept_rx),
        close_tx,
    })
}
