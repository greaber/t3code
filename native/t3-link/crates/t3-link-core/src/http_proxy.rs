use axum::body::Body;
use axum::response::Response;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use t3_link_proto::frame::{FrameError, read_frame, read_json_frame, write_frame, write_json_frame};
use t3_link_proto::priority::{StreamPriority, classify_http_path};
use t3_link_proto::wire::{HttpResponseHead, StreamOpen};
use t3_link_transport::mux::{MuxRecvStream, MuxSendStream, MuxSession};

pub const MAX_HTTP_BODY_BYTES: usize = 64 * 1024 * 1024;
pub const STREAM_CHUNK_BYTES: usize = 256 * 1024;

pub type LocalHttpClient = Client<HttpConnector, Full<Bytes>>;

pub fn new_local_http_client() -> LocalHttpClient {
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    Client::builder(TokioExecutor::new()).build(connector)
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
    )
}

pub fn collect_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter_map(|(k, v)| {
            let name = k.as_str();
            if is_hop_by_hop(name) {
                return None;
            }
            Some((name.to_owned(), v.to_str().ok()?.to_owned()))
        })
        .collect()
}

/// Picks `local_mcp_token` (when set) for `/mcp` requests and `local_t3_token` otherwise.
pub fn select_local_token<'a>(
    path_and_query: &str,
    local_token: Option<&'a str>,
    local_mcp_token: Option<&'a str>,
) -> Option<&'a str> {
    let path = path_and_query.split('?').next().unwrap_or(path_and_query);
    let normalized = path.trim_start_matches('/');
    if (normalized == "mcp" || normalized.starts_with("mcp/"))
        && let Some(mcp_tok) = local_mcp_token
        && !mcp_tok.trim().is_empty()
    {
        return Some(mcp_tok);
    }
    local_token
}

/// Spoke-side handler: executes a proxied HTTP request against the local `t3 serve` loopback URL
/// and streams response head + zstd-compressed body chunks back over the QUIC stream.
#[allow(clippy::too_many_arguments)]
pub async fn handle_inbound_http_stream(
    client: &LocalHttpClient,
    local_base_url: Option<&str>,
    local_token: Option<&str>,
    local_mcp_token: Option<&str>,
    priority: StreamPriority,
    method: String,
    path_and_query: String,
    headers: Vec<(String, String)>,
    mut send: MuxSendStream,
    mut recv: MuxRecvStream,
) {
    send.set_priority(priority);
    let Some(base_url) = local_base_url else {
        let _ = send_http_error(&mut send, 503, "no local t3 serve backend configured on node").await;
        return;
    };

    let mut req_body = Vec::new();
    loop {
        match read_frame(&mut recv).await {
            Ok(chunk) if chunk.is_empty() => break,
            Ok(chunk) => {
                if req_body.len() + chunk.len() > MAX_HTTP_BODY_BYTES {
                    let _ = send_http_error(&mut send, 413, "request body exceeds limit").await;
                    return;
                }
                req_body.extend_from_slice(&chunk);
            }
            Err(FrameError::Eof) => break,
            Err(err) => {
                let _ = send_http_error(&mut send, 400, &format!("frame read error: {err}")).await;
                return;
            }
        }
    }

    let effective_token = select_local_token(&path_and_query, local_token, local_mcp_token);
    match execute_local_http(
        client,
        base_url,
        effective_token,
        &method,
        &path_and_query,
        &headers,
        Bytes::from(req_body),
    )
    .await
    {
        Ok((status, resp_headers, resp_body)) => {
            let head = HttpResponseHead {
                status,
                headers: resp_headers,
            };
            if write_json_frame(&mut send, &head, false).await.is_err() {
                return;
            }
            for chunk in resp_body.chunks(STREAM_CHUNK_BYTES) {
                if write_frame(&mut send, chunk, true).await.is_err() {
                    return;
                }
            }
            let _ = write_frame(&mut send, &[], false).await;
            let _ = send.finish_stream().await;
        }
        Err(err) => {
            let _ = send_http_error(&mut send, 502, &format!("local backend error: {err}")).await;
        }
    }
}

pub async fn execute_local_http(
    client: &LocalHttpClient,
    local_base_url: &str,
    local_token: Option<&str>,
    method: &str,
    path_and_query: &str,
    headers: &[(String, String)],
    body: Bytes,
) -> anyhow::Result<(u16, Vec<(String, String)>, Bytes)> {
    let base = local_base_url.trim_end_matches('/');
    let suffix = if path_and_query.starts_with('/') {
        path_and_query.to_owned()
    } else {
        format!("/{path_and_query}")
    };
    let uri = format!("{base}{suffix}");
    let mut builder = hyper::Request::builder()
        .method(Method::from_bytes(method.as_bytes())?)
        .uri(&uri);

    let mut has_auth = false;
    for (k, v) in headers {
        if is_hop_by_hop(k) {
            continue;
        }
        if k.eq_ignore_ascii_case("authorization") {
            let trimmed = v.trim();
            if trimmed.eq_ignore_ascii_case("bearer")
                || trimmed.eq_ignore_ascii_case("bearer t3-link-cluster")
            {
                // Replaced below with this spoke's configured local_t3_token.
                continue;
            }
            has_auth = true;
        }
        builder = builder.header(k.as_str(), v.as_str());
    }
    if !has_auth && let Some(token) = local_token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }

    let req = builder.body(Full::new(body))?;
    let resp = client.request(req).await?;
    let status = resp.status().as_u16();
    let resp_headers = collect_headers(resp.headers());
    let resp_body = resp.into_body().collect().await?.to_bytes();
    Ok((status, resp_headers, resp_body))
}

/// Forwards an axum HTTP request over a dedicated prioritized QUIC stream to `target_node`.
pub async fn forward_http_over_mux(
    session: &MuxSession,
    target_node: &str,
    method: &Method,
    path_and_query: &str,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let priority = classify_http_path(path_and_query);
    let (mut send, mut recv) = match session.open_bi(priority).await {
        Ok(pair) => pair,
        Err(err) => return plain_response(StatusCode::BAD_GATEWAY, &format!("mux open error: {err}")),
    };

    let open = StreamOpen::HttpProxy {
        target_node: target_node.to_owned(),
        priority,
        method: method.as_str().to_owned(),
        path_and_query: path_and_query.to_owned(),
        headers: collect_headers(headers),
    };
    if let Err(err) = write_json_frame(&mut send, &open, false).await {
        return plain_response(StatusCode::BAD_GATEWAY, &format!("header write error: {err}"));
    }
    for chunk in body.chunks(STREAM_CHUNK_BYTES) {
        if let Err(err) = write_frame(&mut send, chunk, true).await {
            return plain_response(StatusCode::BAD_GATEWAY, &format!("body write error: {err}"));
        }
    }
    let _ = write_frame(&mut send, &[], false).await;
    let _ = send.finish_stream().await;

    let head: HttpResponseHead = match read_json_frame(&mut recv).await {
        Ok(h) => h,
        Err(err) => {
            return plain_response(
                StatusCode::BAD_GATEWAY,
                &format!("response head read error: {err}"),
            );
        }
    };

    let mut out = Vec::new();
    loop {
        match read_frame(&mut recv).await {
            Ok(chunk) if chunk.is_empty() => break,
            Ok(chunk) => {
                if out.len() + chunk.len() > MAX_HTTP_BODY_BYTES {
                    return plain_response(StatusCode::BAD_GATEWAY, "response body exceeds limit");
                }
                out.extend_from_slice(&chunk);
            }
            Err(FrameError::Eof) => break,
            Err(err) => {
                return plain_response(StatusCode::BAD_GATEWAY, &format!("response read error: {err}"));
            }
        }
    }

    build_axum_response(head.status, &head.headers, Bytes::from(out))
}

pub fn build_axum_response(status: u16, headers: &[(String, String)], body: Bytes) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY));
    for (k, v) in headers {
        if is_hop_by_hop(k) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(name, val);
        }
    }
    builder
        .body(Body::from(body))
        .unwrap_or_else(|_| plain_response(StatusCode::INTERNAL_SERVER_ERROR, "response build error"))
}

pub fn plain_response(status: StatusCode, msg: &str) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .body(Body::from(msg.to_owned()))
        .expect("static response valid")
}

pub async fn send_http_error(send: &mut MuxSendStream, status: u16, message: &str) -> Result<(), FrameError> {
    let head = HttpResponseHead {
        status,
        headers: vec![("content-type".into(), "application/json".into())],
    };
    write_json_frame(send, &head, false).await?;
    let body = serde_json::json!({ "error": message }).to_string();
    write_frame(send, body.as_bytes(), false).await?;
    write_frame(send, &[], false).await?;
    let _ = send.finish_stream().await;
    Ok(())
}

/// Bridges an inbound `MuxSendStream`/`MuxRecvStream` pair directly to an outbound `MuxSession`
/// (used by the hub to transitively forward HTTP/RPC/exec streams across spoke tunnels).
pub async fn splice_frames(
    mut a_send: MuxSendStream,
    mut a_recv: MuxRecvStream,
    mut b_send: MuxSendStream,
    mut b_recv: MuxRecvStream,
) {
    let a_to_b = async {
        while let Ok(frame) = read_frame(&mut a_recv).await {
            if write_frame(&mut b_send, &frame, true).await.is_err() {
                break;
            }
        }
        let _ = b_send.finish_stream().await;
    };
    let b_to_a = async {
        while let Ok(frame) = read_frame(&mut b_recv).await {
            if write_frame(&mut a_send, &frame, true).await.is_err() {
                break;
            }
        }
        let _ = a_send.finish_stream().await;
    };
    tokio::join!(a_to_b, b_to_a);
}
