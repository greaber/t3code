use serde_json::Value;

/// Prefix marking continuation chunks when `frameParts=1` is enabled on Effect RPC sockets.
pub const FRAME_PART_PREFIX: char = '\u{001e}';
pub const DEFAULT_FRAME_PART_BYTES: usize = 48 * 1024;
pub const PONG_JSON: &str = r#"{"_tag":"Pong"}"#;

/// Reassembles `\u001e`-prefixed `frameParts=1` WebSocket text frames into full JSON messages.
#[derive(Debug, Default)]
pub struct FramePartJoiner {
    pending: String,
    max_bytes: usize,
}

impl FramePartJoiner {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            pending: String::new(),
            max_bytes,
        }
    }

    /// Feeds one WebSocket text frame. Returns `Ok(None)` when waiting for the trailing part.
    pub fn push(&mut self, text: &str) -> Result<Option<String>, usize> {
        if let Some(rest) = text.strip_prefix(FRAME_PART_PREFIX) {
            if self.pending.len() + rest.len() > self.max_bytes {
                let len = self.pending.len() + rest.len();
                self.pending.clear();
                return Err(len);
            }
            self.pending.push_str(rest);
            return Ok(None);
        }
        if self.pending.is_empty() {
            return Ok(Some(text.to_owned()));
        }
        if self.pending.len() + text.len() > self.max_bytes {
            let len = self.pending.len() + text.len();
            self.pending.clear();
            return Err(len);
        }
        self.pending.push_str(text);
        Ok(Some(std::mem::take(&mut self.pending)))
    }
}

/// Splits an outgoing UTF-8 JSON message into `frameParts=1` chunks without breaking code points.
pub fn split_frame_parts(frame: &str, part_bytes: usize) -> Vec<String> {
    if frame.len() <= part_bytes || part_bytes < 8 {
        return vec![frame.to_owned()];
    }
    let mut parts = Vec::new();
    let mut start = 0;
    let prefix_len = FRAME_PART_PREFIX.len_utf8();
    while start < frame.len() {
        let remaining = frame.len() - start;
        if remaining <= part_bytes {
            parts.push(frame[start..].to_owned());
            break;
        }
        let max_slice = part_bytes - prefix_len;
        let mut end = start + max_slice;
        while !frame.is_char_boundary(end) {
            end -= 1;
        }
        let mut chunk = String::with_capacity(prefix_len + (end - start));
        chunk.push(FRAME_PART_PREFIX);
        chunk.push_str(&frame[start..end]);
        parts.push(chunk);
        start = end;
    }
    parts
}

/// Parsed Effect RPC envelope tag and correlation id.
#[derive(Debug, Clone)]
pub enum RpcEnvelope {
    Ping,
    Pong,
    Request {
        id: String,
        tag: String,
        command_id: Option<String>,
        raw: Value,
    },
    Ack {
        request_id: String,
        raw: Value,
    },
    Interrupt {
        request_id: String,
        raw: Value,
    },
    Chunk {
        request_id: String,
        raw: Value,
    },
    Exit {
        request_id: String,
        is_success: bool,
        raw: Value,
    },
    Defect {
        raw: Value,
    },
    Other {
        raw: Value,
    },
}

pub fn parse_envelopes(text: &str) -> Result<Vec<RpcEnvelope>, serde_json::Error> {
    let parsed: Value = serde_json::from_str(text)?;
    let items = match parsed {
        Value::Array(arr) => arr,
        other => vec![other],
    };
    Ok(items.into_iter().map(classify_envelope).collect())
}

fn id_to_string(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn extract_command_id(tag: &str, payload: Option<&Value>) -> Option<String> {
    if tag != "orchestration.dispatchCommand" {
        return None;
    }
    let obj = payload?.as_object()?;
    if let Some(cid) = obj.get("commandId").and_then(Value::as_str) {
        return Some(cid.to_owned());
    }
    obj.get("command")
        .and_then(Value::as_object)
        .and_then(|c| c.get("commandId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn classify_envelope(raw: Value) -> RpcEnvelope {
    let Some(obj) = raw.as_object() else {
        return RpcEnvelope::Other { raw };
    };
    let Some(tag_field) = obj.get("_tag").and_then(Value::as_str) else {
        return RpcEnvelope::Other { raw };
    };
    match tag_field {
        "Ping" => RpcEnvelope::Ping,
        "Pong" => RpcEnvelope::Pong,
        "Request" => {
            let Some(id) = obj.get("id").and_then(id_to_string) else {
                return RpcEnvelope::Other { raw };
            };
            let Some(tag) = obj.get("tag").and_then(Value::as_str).map(str::to_owned) else {
                return RpcEnvelope::Other { raw };
            };
            // A client with a cancellable outbox owns retries. Keep the ID in the
            // command for server deduplication but never spool a second copy.
            let live_only = obj
                .get("headers")
                .and_then(Value::as_array)
                .is_some_and(|headers| {
                    headers
                        .iter()
                        .any(|pair| pair[0] == "x-t3-live-only" && pair[1] == "1")
                });
            let command_id = if live_only {
                None
            } else {
                extract_command_id(&tag, obj.get("payload"))
            };
            RpcEnvelope::Request {
                id,
                tag,
                command_id,
                raw,
            }
        }
        "Ack" => match obj.get("requestId").and_then(id_to_string) {
            Some(request_id) => RpcEnvelope::Ack { request_id, raw },
            None => RpcEnvelope::Other { raw },
        },
        "Interrupt" => match obj.get("requestId").and_then(id_to_string) {
            Some(request_id) => RpcEnvelope::Interrupt { request_id, raw },
            None => RpcEnvelope::Other { raw },
        },
        "Chunk" => match obj.get("requestId").and_then(id_to_string) {
            Some(request_id) => RpcEnvelope::Chunk { request_id, raw },
            None => RpcEnvelope::Other { raw },
        },
        "Exit" => match obj.get("requestId").and_then(id_to_string) {
            Some(request_id) => {
                let is_success = obj
                    .get("exit")
                    .and_then(Value::as_object)
                    .and_then(|e| e.get("_tag"))
                    .and_then(Value::as_str)
                    == Some("Success");
                RpcEnvelope::Exit {
                    request_id,
                    is_success,
                    raw,
                }
            }
            None => RpcEnvelope::Other { raw },
        },
        "Defect" => RpcEnvelope::Defect { raw },
        _ => RpcEnvelope::Other { raw },
    }
}

/// Replaces `id` or `requestId` on an Effect RPC JSON envelope so multiple clients can share
/// a spoke's local `t3 serve` WebSocket without id collisions.
pub fn rewrite_envelope_id(raw: &Value, new_id: &str) -> Value {
    let mut cloned = raw.clone();
    if let Some(obj) = cloned.as_object_mut() {
        match obj.get("_tag").and_then(Value::as_str) {
            Some("Request") => {
                obj.insert("id".to_owned(), Value::String(new_id.to_owned()));
            }
            Some("Ack" | "Interrupt" | "Chunk" | "Exit") => {
                obj.insert("requestId".to_owned(), Value::String(new_id.to_owned()));
            }
            _ => {}
        }
    }
    cloned
}

/// Returns whether an Effect RPC tag is a server-streaming subscription rather than a unary call.
pub fn is_streaming_rpc_tag(tag: &str) -> bool {
    tag.contains(".subscribe")
        || tag.ends_with("Stream")
        || tag == "terminal.attach"
        || tag == "terminal.subscribeOutput"
}

/// Synthesizes a valid Effect RPC `Exit` failure envelope when a target node is unreachable/asleep.
pub fn synthetic_failure_exit(request_id: &str, code: &str, message: &str) -> Value {
    serde_json::json!({
        "_tag": "Exit",
        "requestId": request_id,
        "exit": {
            "_tag": "Failure",
            "cause": [{
                "_tag": "Fail",
                "error": {
                    "_tag": code,
                    "message": message,
                }
            }]
        }
    })
}

/// Synthesizes a valid Effect RPC `Exit` success envelope for locally queued idempotent commands.
/// Includes `sequence: 0` so `OrchestrationV2DispatchCommandResult` (`{ sequence: NonNegativeInt }`)
/// decodes cleanly while preserving `queued` metadata for callers that inspect it.
pub fn synthetic_queued_command_exit(request_id: &str, command_id: &str, node_id: &str) -> Value {
    serde_json::json!({
        "_tag": "Exit",
        "requestId": request_id,
        "exit": {
            "_tag": "Success",
            "value": {
                "sequence": 0,
                "commandId": command_id,
                "queued": true,
                "queuedForNode": node_id,
                "status": "queued_offline"
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_and_joins_multibyte_utf8() {
        let msg = format!(r#"{{"text":"{}"}}"#, "🚀éα".repeat(30));
        let parts = split_frame_parts(&msg, 24);
        assert!(parts.len() > 2);
        let mut joiner = FramePartJoiner::new(1024 * 1024);
        let mut out = None;
        for part in parts {
            out = joiner.push(&part).unwrap();
        }
        assert_eq!(out.as_deref(), Some(msg.as_str()));
    }

    #[test]
    fn client_owned_delivery_preserves_the_request_without_a_replay_key() {
        let text = r#"{"_tag":"Request","id":"7","tag":"orchestration.dispatchCommand","headers":[["x-t3-live-only","1"]],"payload":{"type":"message.dispatch","commandId":"cmd-123"}}"#;
        let envs = parse_envelopes(text).unwrap();
        let RpcEnvelope::Request {
            command_id, raw, ..
        } = &envs[0]
        else {
            panic!("expected request")
        };
        assert!(command_id.is_none());
        assert_eq!(raw["payload"]["commandId"], "cmd-123");
    }

    #[test]
    fn parses_dispatch_command_id_and_rewrites_id() {
        let text = r#"{"_tag":"Request","id":"7","tag":"orchestration.dispatchCommand","payload":{"type":"turn.send","commandId":"cmd-123"}}"#;
        let envs = parse_envelopes(text).unwrap();
        assert_eq!(envs.len(), 1);
        match &envs[0] {
            RpcEnvelope::Request {
                id,
                tag,
                command_id,
                raw,
            } => {
                assert_eq!(id, "7");
                assert_eq!(tag, "orchestration.dispatchCommand");
                assert_eq!(command_id.as_deref(), Some("cmd-123"));
                let rewritten = rewrite_envelope_id(raw, "99");
                assert_eq!(rewritten["id"], "99");
            }
            other => panic!("unexpected envelope: {other:?}"),
        }
    }
}
