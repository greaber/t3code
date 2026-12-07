use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
pub const COMPRESS_THRESHOLD_BYTES: usize = 256;

const FLAG_ZSTD: u8 = 1 << 0;

#[derive(Debug, Error)]
pub enum FrameError {
    #[error("frame exceeds maximum size ({size} > {MAX_FRAME_BYTES})")]
    TooLarge { size: usize },
    #[error("unknown frame flags: {0:#04x}")]
    UnknownFlags(u8),
    #[error("unexpected EOF reading frame")]
    Eof,
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json codec error: {0}")]
    Json(#[from] serde_json::Error),
}

pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
    allow_compress: bool,
) -> Result<(), FrameError> {
    if payload.len() > MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge {
            size: payload.len(),
        });
    }

    let (flags, body): (u8, Vec<u8>) = if allow_compress && payload.len() >= COMPRESS_THRESHOLD_BYTES
    {
        let compressed = zstd::bulk::compress(payload, 3)?;
        if compressed.len() + 4 < payload.len() {
            (FLAG_ZSTD, compressed)
        } else {
            (0, payload.to_vec())
        }
    } else {
        (0, payload.to_vec())
    };

    let len = u32::try_from(body.len()).map_err(|_| FrameError::TooLarge { size: body.len() })?;
    let mut header = [0u8; 5];
    header[0] = flags;
    header[1..5].copy_from_slice(&len.to_be_bytes());
    writer.write_all(&header).await?;
    writer.write_all(&body).await?;
    Ok(())
}

pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Vec<u8>, FrameError> {
    let mut header = [0u8; 5];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Err(FrameError::Eof),
        Err(err) => return Err(FrameError::Io(err)),
    }
    let flags = header[0];
    if flags & !FLAG_ZSTD != 0 {
        return Err(FrameError::UnknownFlags(flags));
    }
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(FrameError::TooLarge { size: len });
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).await.map_err(|err| {
        if err.kind() == std::io::ErrorKind::UnexpectedEof {
            FrameError::Eof
        } else {
            FrameError::Io(err)
        }
    })?;
    if flags & FLAG_ZSTD != 0 {
        let mut decoder = zstd::stream::read::Decoder::new(body.as_slice())?;
        let mut out = Vec::new();
        let mut limited = std::io::Read::take(&mut decoder, (MAX_FRAME_BYTES + 1) as u64);
        std::io::Read::read_to_end(&mut limited, &mut out)?;
        if out.len() > MAX_FRAME_BYTES {
            return Err(FrameError::TooLarge { size: out.len() });
        }
        Ok(out)
    } else {
        Ok(body)
    }
}

pub async fn write_json_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
    allow_compress: bool,
) -> Result<(), FrameError> {
    let bytes = serde_json::to_vec(value)?;
    write_frame(writer, &bytes, allow_compress).await
}

pub async fn read_json_frame<R: AsyncRead + Unpin, T: for<'de> Deserialize<'de>>(
    reader: &mut R,
) -> Result<T, FrameError> {
    let bytes = read_frame(reader).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn roundtrips_uncompressed_and_compressed_frames() {
        let small = b"hello world";
        let large = "repetitive transcript token ".repeat(200);

        let mut buf = Vec::new();
        write_frame(&mut buf, small, true).await.unwrap();
        write_frame(&mut buf, large.as_bytes(), true).await.unwrap();
        assert!(buf.len() < large.len(), "expected zstd compression");

        let mut cursor = buf.as_slice();
        assert_eq!(read_frame(&mut cursor).await.unwrap(), small);
        assert_eq!(read_frame(&mut cursor).await.unwrap(), large.as_bytes());
        assert!(matches!(read_frame(&mut cursor).await, Err(FrameError::Eof)));
    }
}
