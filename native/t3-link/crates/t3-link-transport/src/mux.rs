use std::net::SocketAddr;
use std::pin::Pin;
use std::task::{Context, Poll};

use t3_link_proto::priority::StreamPriority;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{mpsc, oneshot};

use crate::tls::{TLS_EXPORTER_CONTEXT, TLS_EXPORTER_LABEL};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportKind {
    Quic,
    TcpTlsFallback,
}

impl TransportKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Quic => "quic",
            Self::TcpTlsFallback => "tcp-tls",
        }
    }
}

#[derive(Debug, Error)]
pub enum MuxError {
    #[error("connection closed: {0}")]
    Closed(String),
    #[error("stream error: {0}")]
    Stream(String),
    #[error("tls exporter error: {0}")]
    Exporter(String),
}

pub(crate) struct YamuxHandle {
    pub remote_addr: SocketAddr,
    pub exporter: [u8; 32],
    pub negotiated_kx: String,
    pub open_tx: mpsc::Sender<oneshot::Sender<Result<yamux::Stream, MuxError>>>,
    pub accept_rx: tokio::sync::Mutex<mpsc::Receiver<yamux::Stream>>,
    pub close_tx: mpsc::Sender<()>,
}

/// Unified multiplexed session backed by either QUIC (UDP, true per-stream HoL independence + BBR)
/// or TLS 1.3 + yamux over TCP (fallback when UDP is blocked by a firewall).
#[derive(Clone)]
pub struct MuxSession {
    inner: MuxInner,
}

#[derive(Clone)]
enum MuxInner {
    Quic {
        conn: quinn::Connection,
        negotiated_kx: String,
    },
    Yamux(std::sync::Arc<YamuxHandle>),
}

impl MuxSession {
    pub(crate) fn from_quic(conn: quinn::Connection, negotiated_kx: String) -> Self {
        Self {
            inner: MuxInner::Quic {
                conn,
                negotiated_kx,
            },
        }
    }

    pub(crate) fn from_yamux(handle: YamuxHandle) -> Self {
        Self {
            inner: MuxInner::Yamux(std::sync::Arc::new(handle)),
        }
    }

    pub fn kind(&self) -> TransportKind {
        match &self.inner {
            MuxInner::Quic { .. } => TransportKind::Quic,
            MuxInner::Yamux(_) => TransportKind::TcpTlsFallback,
        }
    }

    pub fn remote_addr(&self) -> SocketAddr {
        match &self.inner {
            MuxInner::Quic { conn, .. } => conn.remote_address(),
            MuxInner::Yamux(h) => h.remote_addr,
        }
    }

    pub fn negotiated_kx(&self) -> &str {
        match &self.inner {
            MuxInner::Quic { negotiated_kx, .. } => negotiated_kx,
            MuxInner::Yamux(h) => &h.negotiated_kx,
        }
    }

    pub fn rtt_ms(&self) -> Option<u64> {
        match &self.inner {
            MuxInner::Quic { conn, .. } => Some(conn.rtt().as_millis() as u64),
            MuxInner::Yamux(_) => None,
        }
    }

    pub fn tls_exporter(&self) -> Result<[u8; 32], MuxError> {
        match &self.inner {
            MuxInner::Quic { conn, .. } => {
                let mut out = [0u8; 32];
                conn.export_keying_material(&mut out, TLS_EXPORTER_LABEL, TLS_EXPORTER_CONTEXT)
                    .map_err(|_| MuxError::Exporter("failed to export QUIC TLS keying material".into()))?;
                Ok(out)
            }
            MuxInner::Yamux(h) => Ok(h.exporter),
        }
    }

    pub async fn open_bi(
        &self,
        priority: StreamPriority,
    ) -> Result<(MuxSendStream, MuxRecvStream), MuxError> {
        match &self.inner {
            MuxInner::Quic { conn, .. } => {
                let (send, recv) = conn
                    .open_bi()
                    .await
                    .map_err(|e| MuxError::Closed(e.to_string()))?;
                let _ = send.set_priority(priority.as_quic_priority());
                Ok((MuxSendStream::Quic(send), MuxRecvStream::Quic(recv)))
            }
            MuxInner::Yamux(h) => {
                let (tx, rx) = oneshot::channel();
                h.open_tx
                    .send(tx)
                    .await
                    .map_err(|_| MuxError::Closed("yamux session closed".into()))?;
                let stream = rx
                    .await
                    .map_err(|_| MuxError::Closed("yamux driver dropped".into()))??;
                let compat = tokio_util::compat::FuturesAsyncReadCompatExt::compat(stream);
                let (read, write) = tokio::io::split(compat);
                Ok((MuxSendStream::Yamux(write), MuxRecvStream::Yamux(read)))
            }
        }
    }

    pub async fn accept_bi(&self) -> Result<(MuxSendStream, MuxRecvStream), MuxError> {
        match &self.inner {
            MuxInner::Quic { conn, .. } => {
                let (send, recv) = conn
                    .accept_bi()
                    .await
                    .map_err(|e| MuxError::Closed(e.to_string()))?;
                Ok((MuxSendStream::Quic(send), MuxRecvStream::Quic(recv)))
            }
            MuxInner::Yamux(h) => {
                let mut rx = h.accept_rx.lock().await;
                let stream = rx
                    .recv()
                    .await
                    .ok_or_else(|| MuxError::Closed("yamux inbound closed".into()))?;
                let compat = tokio_util::compat::FuturesAsyncReadCompatExt::compat(stream);
                let (read, write) = tokio::io::split(compat);
                Ok((MuxSendStream::Yamux(write), MuxRecvStream::Yamux(read)))
            }
        }
    }

    pub fn is_closed(&self) -> bool {
        match &self.inner {
            MuxInner::Quic { conn, .. } => conn.close_reason().is_some(),
            MuxInner::Yamux(h) => h.open_tx.is_closed(),
        }
    }

    pub fn close(&self, code: u32, reason: &str) {
        match &self.inner {
            MuxInner::Quic { conn, .. } => {
                conn.close(quinn::VarInt::from_u32(code), reason.as_bytes());
            }
            MuxInner::Yamux(h) => {
                let _ = h.close_tx.try_send(());
            }
        }
    }
}

pub enum MuxSendStream {
    Quic(quinn::SendStream),
    Yamux(tokio::io::WriteHalf<tokio_util::compat::Compat<yamux::Stream>>),
}

impl MuxSendStream {
    /// Adjusts QUIC send priority dynamically (e.g. after reading the `StreamOpen` header on the receiver).
    pub fn set_priority(&self, priority: StreamPriority) {
        if let Self::Quic(send) = self {
            let _ = send.set_priority(priority.as_quic_priority());
        }
    }

    pub async fn finish_stream(&mut self) -> std::io::Result<()> {
        match self {
            Self::Quic(send) => {
                let _ = send.finish();
                Ok(())
            }
            Self::Yamux(w) => tokio::io::AsyncWriteExt::shutdown(w).await,
        }
    }
}

impl AsyncWrite for MuxSendStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Quic(s) => <quinn::SendStream as AsyncWrite>::poll_write(Pin::new(s), cx, buf),
            Self::Yamux(w) => Pin::new(w).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Quic(s) => Pin::new(s).poll_flush(cx),
            Self::Yamux(w) => Pin::new(w).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Quic(s) => Pin::new(s).poll_shutdown(cx),
            Self::Yamux(w) => Pin::new(w).poll_shutdown(cx),
        }
    }
}

pub enum MuxRecvStream {
    Quic(quinn::RecvStream),
    Yamux(tokio::io::ReadHalf<tokio_util::compat::Compat<yamux::Stream>>),
}

impl AsyncRead for MuxRecvStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Quic(r) => Pin::new(r).poll_read(cx, buf),
            Self::Yamux(r) => Pin::new(r).poll_read(cx, buf),
        }
    }
}
