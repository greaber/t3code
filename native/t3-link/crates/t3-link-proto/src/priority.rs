use serde::{Deserialize, Serialize};

/// Stream scheduling priority mapped directly to QUIC `SendStream::set_priority`.
/// Higher integer values are scheduled ahead of lower ones under congestion or loss.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[repr(i32)]
pub enum StreamPriority {
    Bulk = 0,
    Normal = 20,
    ActiveStream = 50,
    Interactive = 80,
    Control = 100,
}

impl StreamPriority {
    pub const fn as_quic_priority(self) -> i32 {
        self as i32
    }
}

/// Maps a T3 Code Effect RPC method tag to an independent QUIC stream priority class.
pub fn classify_rpc_tag(tag: &str) -> StreamPriority {
    match tag {
        "server.probe" | "server.getConfig" | "server.subscribeConfig" | "server.subscribeLifecycle" => {
            StreamPriority::Control
        }
        "orchestration.dispatchCommand"
        | "orchestration.launchThread"
        | "orchestration.forceStopThread"
        | "orchestration.stopWorkflow" => StreamPriority::Interactive,
        t if t.starts_with("terminal.") => StreamPriority::Interactive,
        "orchestration.subscribeThread"
        | "orchestration.subscribeShell"
        | "orchestration.subscribeCommandOutput"
        | "orchestration.subscribePromptSuggestion" => StreamPriority::ActiveStream,
        "orchestration.syncThreads"
        | "orchestration.getFullThreadDiff"
        | "orchestration.getTurnDiff"
        | "orchestration.getThreadProjection"
        | "orchestration.getArchivedShellSnapshot"
        | "orchestration.getOlderSettledThreads"
        | "orchestration.searchThreads"
        | "orchestration.searchThread"
        | "orchestration.searchThreadStream" => StreamPriority::Bulk,
        t if t.starts_with("projects.readFile")
            || t.starts_with("projects.writeFile")
            || t.starts_with("projects.search")
            || t.starts_with("projects.listEntries")
            || t.starts_with("filesystem.")
            || t.starts_with("assets.")
            || t.starts_with("attachments.")
            || t.starts_with("agentSessions.") =>
        {
            StreamPriority::Bulk
        }
        _ => StreamPriority::Normal,
    }
}

/// Maps an HTTP request path to a QUIC stream priority class.
pub fn classify_http_path(path: &str) -> StreamPriority {
    if path.starts_with("/_cluster/")
        || path.starts_with("/.well-known/t3/")
        || path.starts_with("/api/auth")
    {
        StreamPriority::Control
    } else if path == "/mcp" || path.starts_with("/mcp/") {
        StreamPriority::Interactive
    } else if path.starts_with("/api/assets/")
        || path.starts_with("/api/attachments/")
        || path.contains("/diff")
        || path.contains("/history")
    {
        StreamPriority::Bulk
    } else {
        StreamPriority::Normal
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interactive_outranks_active_stream_outranks_bulk() {
        assert!(classify_rpc_tag("server.probe") > classify_rpc_tag("terminal.write"));
        assert!(classify_rpc_tag("terminal.write") > classify_rpc_tag("orchestration.subscribeThread"));
        assert!(
            classify_rpc_tag("orchestration.dispatchCommand")
                > classify_rpc_tag("orchestration.subscribeThread")
        );
        assert!(
            classify_rpc_tag("orchestration.subscribeThread")
                > classify_rpc_tag("orchestration.getFullThreadDiff")
        );
        assert!(
            classify_rpc_tag("orchestration.subscribeThread")
                > classify_rpc_tag("orchestration.syncThreads")
        );
    }
}
