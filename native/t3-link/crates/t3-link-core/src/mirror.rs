use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use serde_json::{Value, json};
use t3_link_proto::frame::{read_frame, write_frame, write_json_frame};
use t3_link_proto::priority::StreamPriority;
use t3_link_proto::wire::StreamOpen;
use t3_link_store::{ClusterStore, store::SnapshotWriter};
use t3_link_transport::mux::MuxSession;
use tokio::sync::watch;

use crate::local_t3::LocalT3Bridge;

const MAX_INITIAL_MIRROR_THREADS: usize = 200;
const SYNC_THREADS_BATCH_SIZE: usize = 25;

/// Maintains a canonical, live-merged `OrchestrationV2ShellSnapshot` for one node
/// so the hub's `shell_cache` always holds a complete snapshot rather than an isolated delta.
#[derive(Default)]
pub struct ShellMirrorState {
    pub schema_version: u64,
    pub snapshot_sequence: u64,
    pub projects: BTreeMap<String, Value>,
    pub threads: BTreeMap<String, Value>,
    pub archived_threads: BTreeMap<String, Value>,
    pub older_settled: Option<Value>,
}

pub struct ShellDeltaOutcome {
    pub dirty: bool,
    pub changed_thread_ids: Vec<String>,
    pub deleted_thread_ids: Vec<String>,
}

// Enrichment can run ahead of replay. Only a matching project's repository identity
// belongs to this frame, including an explicit null for a resolved root.
fn merge_repository_identities<'a>(
    projects: impl Iterator<Item = &'a mut Value>,
    item: &Value,
) -> bool {
    let (Some(roots), Some(updates)) = (
        item["resolvedRepositoryIdentityRoots"].as_array(),
        item["snapshot"]["projects"].as_array(),
    ) else {
        return false;
    };
    let by_id: HashMap<_, _> = updates
        .iter()
        .filter_map(|p| Some((p["id"].as_str()?, p)))
        .collect();
    let mut dirty = false;
    for project in projects {
        let Some(candidate) = project["id"].as_str().and_then(|id| by_id.get(id)) else {
            continue;
        };
        let root = &project["workspaceRoot"];
        let Some(identity) = candidate.get("repositoryIdentity") else {
            continue;
        };
        if root.is_string()
            && root == &candidate["workspaceRoot"]
            && (roots.contains(root) || project["repositoryIdentity"].is_null())
            && &project["repositoryIdentity"] != identity
        {
            project["repositoryIdentity"] = identity.clone();
            dirty = true;
        }
    }
    dirty
}

impl ShellMirrorState {
    pub fn apply_stream_item(&mut self, item: &Value) -> ShellDeltaOutcome {
        let mut out = ShellDeltaOutcome {
            dirty: false,
            changed_thread_ids: Vec::new(),
            deleted_thread_ids: Vec::new(),
        };
        let Some(kind) = item.get("kind").and_then(Value::as_str) else {
            return out;
        };
        match kind {
            "snapshot" => {
                if item["cached"] == true {
                    return out;
                }
                if item.get("resolvedRepositoryIdentityRoots").is_some() {
                    out.dirty = merge_repository_identities(self.projects.values_mut(), item);
                    return out;
                }
                let Some(snap) = item.get("snapshot").filter(|s| s.is_object()) else {
                    return out;
                };
                self.older_settled = snap.get("olderSettled").cloned();
                self.schema_version = snap
                    .get("schemaVersion")
                    .and_then(Value::as_u64)
                    .unwrap_or_else(|| self.schema_version.max(1));
                self.snapshot_sequence = snap
                    .get("snapshotSequence")
                    .and_then(Value::as_u64)
                    .unwrap_or(self.snapshot_sequence);
                self.projects.clear();
                if let Some(arr) = snap.get("projects").and_then(Value::as_array) {
                    for p in arr {
                        if let Some(id) = p.get("id").and_then(Value::as_str) {
                            self.projects.insert(id.to_owned(), p.clone());
                        }
                    }
                }
                self.threads.clear();
                if let Some(arr) = snap.get("threads").and_then(Value::as_array) {
                    for t in arr {
                        if let Some(id) = t.get("id").and_then(Value::as_str) {
                            self.threads.insert(id.to_owned(), t.clone());
                        }
                    }
                }
                self.archived_threads.clear();
                if let Some(arr) = snap.get("archivedThreads").and_then(Value::as_array) {
                    for t in arr {
                        if let Some(id) = t.get("id").and_then(Value::as_str) {
                            self.archived_threads.insert(id.to_owned(), t.clone());
                        }
                    }
                }
                out.dirty = true;
                out.changed_thread_ids = self.top_thread_ids(MAX_INITIAL_MIRROR_THREADS);
            }
            "project.updated" => {
                if let Some(seq) = item.get("sequence").and_then(Value::as_u64) {
                    self.snapshot_sequence = self.snapshot_sequence.max(seq);
                }
                if let Some(proj) = item.get("project")
                    && let Some(id) = proj.get("id").and_then(Value::as_str)
                {
                    self.projects.insert(id.to_owned(), proj.clone());
                    out.dirty = true;
                }
            }
            "project.removed" => {
                if let Some(seq) = item.get("sequence").and_then(Value::as_u64) {
                    self.snapshot_sequence = self.snapshot_sequence.max(seq);
                }
                if let Some(id) = item.get("projectId").and_then(Value::as_str) {
                    self.projects.remove(id);
                    out.dirty = true;
                }
            }
            "thread.updated" => {
                if let Some(seq) = item.get("sequence").and_then(Value::as_u64) {
                    self.snapshot_sequence = self.snapshot_sequence.max(seq);
                }
                if let Some(thread) = item.get("thread")
                    && let Some(id) = thread.get("id").and_then(Value::as_str)
                {
                    let is_deleted = thread
                        .get("deletedAt")
                        .is_some_and(|v| !v.is_null());
                    if is_deleted {
                        self.threads.remove(id);
                        self.archived_threads.remove(id);
                        out.deleted_thread_ids.push(id.to_owned());
                        out.dirty = true;
                    } else {
                        let is_archived = item.get("location").and_then(Value::as_str)
                            == Some("archive")
                            || thread.get("archivedAt").is_some_and(|v| !v.is_null());
                        if is_archived {
                            self.threads.remove(id);
                            self.archived_threads.insert(id.to_owned(), thread.clone());
                        } else {
                            self.archived_threads.remove(id);
                            self.threads.insert(id.to_owned(), thread.clone());
                        }
                        out.changed_thread_ids.push(id.to_owned());
                        out.dirty = true;
                    }
                }
            }
            "thread.removed" => {
                if let Some(seq) = item.get("sequence").and_then(Value::as_u64) {
                    self.snapshot_sequence = self.snapshot_sequence.max(seq);
                }
                if let Some(id) = item.get("threadId").and_then(Value::as_str) {
                    self.threads.remove(id);
                    self.archived_threads.remove(id);
                    out.deleted_thread_ids.push(id.to_owned());
                    out.dirty = true;
                }
            }
            _ => {}
        }
        out
    }

    pub fn thread_updated_at(&self, thread_id: &str) -> Option<String> {
        self.threads
            .get(thread_id)
            .or_else(|| self.archived_threads.get(thread_id))
            .and_then(|t| t.get("updatedAt"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    pub fn top_thread_ids(&self, limit: usize) -> Vec<String> {
        let mut active: Vec<(&str, &str)> = self
            .threads
            .iter()
            .filter(|(_, t)| t.get("deletedAt").is_none_or(Value::is_null))
            .map(|(id, t)| {
                (
                    id.as_str(),
                    t.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
                )
            })
            .collect();
        active.sort_by(|a, b| b.1.cmp(a.1));

        let mut archived: Vec<(&str, &str)> = self
            .archived_threads
            .iter()
            .filter(|(_, t)| t.get("deletedAt").is_none_or(Value::is_null))
            .map(|(id, t)| {
                (
                    id.as_str(),
                    t.get("updatedAt").and_then(Value::as_str).unwrap_or(""),
                )
            })
            .collect();
        archived.sort_by(|a, b| b.1.cmp(a.1));

        active
            .into_iter()
            .chain(archived)
            .take(limit)
            .map(|(id, _)| id.to_owned())
            .collect()
    }

    pub fn to_shell_snapshot_value(&self) -> Value {
        let projects: Vec<Value> = self.projects.values().cloned().collect();
        let threads: Vec<Value> = self.threads.values().cloned().collect();
        let archived_threads: Vec<Value> = self.archived_threads.values().cloned().collect();
        let mut snapshot = json!({
            "schemaVersion": self.schema_version.max(1),
            "snapshotSequence": self.snapshot_sequence,
            "projects": projects,
            "threads": threads,
            "archivedThreads": archived_threads,
        });
        if let Some(older) = &self.older_settled {
            snapshot["olderSettled"] = older.clone();
        }
        snapshot
    }

    pub fn to_chunk_envelope(&self) -> Value {
        json!({
            "_tag": "Chunk",
            "requestId": "0",
            "values": [
                {
                    "kind": "snapshot",
                    "snapshot": self.to_shell_snapshot_value(),
                }
            ]
        })
    }
}

fn full_shell_snapshot(item: &Value) -> Option<&Value> {
    if item["kind"] != "snapshot"
        || item.get("resolvedRepositoryIdentityRoots").is_some()
        || item["cached"] == true
    {
        return None;
    }
    item.get("snapshot").filter(|s| s.is_object())
}

pub fn extract_shell_snapshot(stored_json: &str) -> Option<Value> {
    let mut val: Value = serde_json::from_str(stored_json).ok()?;
    if val["_tag"] == "Chunk" {
        return val["values"]
            .as_array_mut()?
            .iter_mut()
            .rev()
            .find(|item| full_shell_snapshot(item).is_some())
            .map(|item| item["snapshot"].take());
    }
    if val.get("resolvedRepositoryIdentityRoots").is_none()
        && val["cached"] != true
        && (val.get("projects").is_some() || val.get("threads").is_some())
    {
        return Some(val);
    }
    None
}

pub(crate) fn cache_shell_chunk(cache: SnapshotWriter<'_>, node_id: &str, values: &[Value]) {
    for item in values {
        if let Some(snapshot) = full_shell_snapshot(item) {
            let _ = cache.save_shell_snapshot(node_id, &snapshot.to_string());
        } else if item["kind"] == "snapshot"
            && item["cached"] != true
            && item.get("resolvedRepositoryIdentityRoots").is_some()
            && let Ok(Some((stored, _))) = cache.store.get_shell_snapshot(node_id)
            && let Some(mut snapshot) = extract_shell_snapshot(&stored)
            && let Some(projects) = snapshot["projects"].as_array_mut()
            && merge_repository_identities(projects.iter_mut(), item)
        {
            let _ = cache.store.replace_shell_snapshot_if_current(
                node_id,
                &stored,
                &snapshot.to_string(),
            );
        }
    }
}

/// Extracts the inner `OrchestrationV2ThreadProjection` JSON from a stored `thread_cache` row.
pub fn extract_thread_projection(stored_json: &str) -> Option<Value> {
    let val: Value = serde_json::from_str(stored_json).ok()?;
    if val.get("_tag").and_then(Value::as_str) == Some("Exit") {
        return val.get("exit").and_then(|e| e.get("value")).cloned();
    }
    if val.get("thread").is_some() || val.get("projection").is_some() {
        return val.get("projection").cloned().or(Some(val));
    }
    None
}

pub enum MirrorBackend {
    Local(LocalT3Bridge),
    Spoke(MuxSession),
}

/// Continuously mirrors a single node's shell + recent/changed thread projections into `store`.
/// Runs until `shutdown_rx` fires or (for a spoke) its `MuxSession` closes.
pub async fn run_node_mirror_loop(
    node_id: String,
    backend: MirrorBackend,
    store: ClusterStore,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut mirrored_updated_at: HashMap<String, String> = HashMap::new();
    let mut shell_state = ShellMirrorState::default();

    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        if let MirrorBackend::Spoke(ref sess) = backend
            && sess.is_closed()
        {
            break;
        }

        let res = mirror_once(
            &node_id,
            &backend,
            &store,
            &mut shell_state,
            &mut mirrored_updated_at,
            &mut shutdown_rx,
        )
        .await;

        if *shutdown_rx.borrow() {
            break;
        }
        if let MirrorBackend::Spoke(ref sess) = backend
            && sess.is_closed()
        {
            break;
        }

        if let Err(err) = res {
            tracing::debug!(node_id = %node_id, error = %err, "proactive mirror stream interrupted; retrying");
        }

        tokio::select! {
            _ = shutdown_rx.changed() => break,
            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
        }
    }
}

async fn mirror_once(
    node_id: &str,
    backend: &MirrorBackend,
    store: &ClusterStore,
    shell_state: &mut ShellMirrorState,
    mirrored_updated_at: &mut HashMap<String, String>,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> anyhow::Result<()> {
    let req_id = "mirror-shell-1";
    let cache = store.snapshot_writer();
    let sub_req = json!({
        "_tag": "Request",
        "id": req_id,
        "tag": "orchestration.subscribeShell",
        "payload": {
            "requestCompletionMarker": true,
            "omitIdleSubagents": false,
        },
        "headers": [],
    });

    match backend {
        MirrorBackend::Local(bridge) => {
            let mut sub = bridge.start_request(&sub_req, None).await?;
            let local_id = sub.local_id.clone();
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        sub.interrupt().await;
                        return Ok(());
                    }
                    maybe_resp = sub.rx.recv() => {
                        let Some(resp) = maybe_resp else { break; };
                        let tag = resp.get("_tag").and_then(Value::as_str);
                        if tag == Some("Chunk") {
                            let _ = sub.send_control(&json!({ "_tag": "Ack", "requestId": local_id })).await;
                            handle_shell_chunk(
                                node_id,
                                backend,
                                cache,
                                shell_state,
                                mirrored_updated_at,
                                &resp,
                            ).await;
                        } else if tag == Some("Exit") || tag == Some("Defect") {
                            break;
                        }
                    }
                }
            }
        }
        MirrorBackend::Spoke(session) => {
            let (mut send, mut recv) = session.open_bi(StreamPriority::Bulk).await?;
            let open = StreamOpen::RpcStream {
                target_node: node_id.to_owned(),
                rpc_tag: "orchestration.subscribeShell".to_owned(),
                priority: StreamPriority::Bulk,
                command_id: None,
                ws_query: None,
            };
            write_json_frame(&mut send, &open, false).await?;
            let req_bytes = serde_json::to_vec(&sub_req)?;
            write_frame(&mut send, &req_bytes, true).await?;

            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        let interrupt = serde_json::to_vec(&json!({ "_tag": "Interrupt", "requestId": req_id }))?;
                        let _ = write_frame(&mut send, &interrupt, false).await;
                        let _ = send.finish_stream().await;
                        return Ok(());
                    }
                    frame = read_frame(&mut recv) => {
                        let bytes = frame?;
                        let Ok(resp) = serde_json::from_slice::<Value>(&bytes) else { continue; };
                        let tag = resp.get("_tag").and_then(Value::as_str);
                        if tag == Some("Chunk") {
                            let ack = serde_json::to_vec(&json!({ "_tag": "Ack", "requestId": req_id }))?;
                            let _ = write_frame(&mut send, &ack, false).await;
                            handle_shell_chunk(
                                node_id,
                                backend,
                                cache,
                                shell_state,
                                mirrored_updated_at,
                                &resp,
                            ).await;
                        } else if tag == Some("Exit") || tag == Some("Defect") {
                            break;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

async fn handle_shell_chunk(
    node_id: &str,
    backend: &MirrorBackend,
    cache: SnapshotWriter<'_>,
    shell_state: &mut ShellMirrorState,
    mirrored_updated_at: &mut HashMap<String, String>,
    chunk: &Value,
) {
    let Some(values) = chunk.get("values").and_then(Value::as_array) else {
        return;
    };
    let mut dirty = false;
    let mut to_sync: Vec<String> = Vec::new();
    for item in values {
        let delta = shell_state.apply_stream_item(item);
        if delta.dirty {
            dirty = true;
        }
        for del_id in delta.deleted_thread_ids {
            mirrored_updated_at.remove(&del_id);
            let _ = cache.store.delete_thread_snapshot(node_id, &del_id);
        }
        for tid in delta.changed_thread_ids {
            let latest = shell_state.thread_updated_at(&tid).unwrap_or_default();
            if mirrored_updated_at.get(&tid).map(String::as_str) != Some(latest.as_str())
                && !to_sync.contains(&tid)
            {
                to_sync.push(tid);
            }
        }
    }

    if dirty && let Ok(encoded) = serde_json::to_string(&shell_state.to_chunk_envelope()) {
        let _ = cache.save_shell_snapshot(node_id, &encoded);
    }

    if !to_sync.is_empty() {
        sync_threads_batch(
            node_id,
            backend,
            cache.store,
            shell_state,
            mirrored_updated_at,
            &to_sync,
        )
        .await;
    }
}

async fn sync_threads_batch(
    node_id: &str,
    backend: &MirrorBackend,
    store: &ClusterStore,
    shell_state: &ShellMirrorState,
    mirrored_updated_at: &mut HashMap<String, String>,
    thread_ids: &[String],
) {
    for (idx, chunk) in thread_ids.chunks(SYNC_THREADS_BATCH_SIZE).enumerate() {
        if idx > 0 {
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        let ok = try_batch_sync_threads(node_id, backend, store, shell_state, mirrored_updated_at, chunk)
            .await;
        if !ok {
            // Older servers can return a bounded window even without syncThreads.
            for tid in chunk {
                if let Some(updated) = shell_state.thread_updated_at(tid)
                    && mirrored_updated_at.get(tid) == Some(&updated)
                {
                    continue;
                }
                let cache = store.snapshot_writer();
                if let Some(snapshot) = fetch_single_thread_snapshot(node_id, backend, tid).await {
                    persist_thread_snapshot(
                        node_id,
                        tid,
                        &snapshot,
                        cache,
                        shell_state,
                        mirrored_updated_at,
                    );
                }
            }
        }
    }
}

fn persist_thread_snapshot(
    node_id: &str,
    thread_id: &str,
    snapshot: &Value,
    cache: SnapshotWriter<'_>,
    shell_state: &ShellMirrorState,
    mirrored_updated_at: &mut HashMap<String, String>,
) {
    if let Ok(encoded) = serde_json::to_string(snapshot)
        && let Ok(true) = cache.save_thread_snapshot(node_id, thread_id, &encoded)
    {
        let updated_at = shell_state
            .thread_updated_at(thread_id)
            .or_else(|| {
                snapshot["projection"]
                    .get("thread")
                    .and_then(|t| t.get("updatedAt"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        mirrored_updated_at.insert(thread_id.to_owned(), updated_at);
    }
}

async fn try_batch_sync_threads(
    node_id: &str,
    backend: &MirrorBackend,
    store: &ClusterStore,
    shell_state: &ShellMirrorState,
    mirrored_updated_at: &mut HashMap<String, String>,
    thread_ids: &[String],
) -> bool {
    let cache = store.snapshot_writer();
    let req_id = "mirror-sync-1";
    let threads_arg: Vec<Value> = thread_ids
        .iter()
        .map(|tid| json!({ "threadId": tid }))
        .collect();
    let req = json!({
        "_tag": "Request",
        "id": req_id,
        "tag": "orchestration.syncThreads",
        "payload": {
            "acceptBoundedSnapshot": true,
            "threads": threads_arg,
        },
        "headers": [],
    });

    let mut saw_success_exit = false;

    match backend {
        MirrorBackend::Local(bridge) => {
            let Ok(mut sub) = bridge.start_request(&req, None).await else {
                return false;
            };
            let local_id = sub.local_id.clone();
            while let Ok(Some(resp)) = tokio::time::timeout(Duration::from_secs(30), sub.rx.recv()).await {
                let tag = resp.get("_tag").and_then(Value::as_str);
                if tag == Some("Chunk") {
                    let _ = sub.send_control(&json!({ "_tag": "Ack", "requestId": local_id })).await;
                    apply_sync_chunk(node_id, &resp, cache, shell_state, mirrored_updated_at);
                } else if tag == Some("Exit") {
                    saw_success_exit = resp
                        .get("exit")
                        .and_then(|e| e.get("_tag"))
                        .and_then(Value::as_str)
                        == Some("Success");
                    break;
                } else if tag == Some("Defect") {
                    break;
                }
            }
            if !saw_success_exit {
                sub.interrupt().await;
            }
        }
        MirrorBackend::Spoke(session) => {
            let Ok((mut send, mut recv)) = session.open_bi(StreamPriority::Bulk).await else {
                return false;
            };
            let open = StreamOpen::RpcStream {
                target_node: node_id.to_owned(),
                rpc_tag: "orchestration.syncThreads".to_owned(),
                priority: StreamPriority::Bulk,
                command_id: None,
                ws_query: None,
            };
            let Ok(req_bytes) = serde_json::to_vec(&req) else {
                return false;
            };
            if write_json_frame(&mut send, &open, false).await.is_err()
                || write_frame(&mut send, &req_bytes, true).await.is_err()
            {
                return false;
            }
            while let Ok(Ok(bytes)) = tokio::time::timeout(Duration::from_secs(30), read_frame(&mut recv)).await {
                let Ok(resp) = serde_json::from_slice::<Value>(&bytes) else {
                    continue;
                };
                let tag = resp.get("_tag").and_then(Value::as_str);
                if tag == Some("Chunk") {
                    if let Ok(ack) = serde_json::to_vec(&json!({ "_tag": "Ack", "requestId": req_id })) {
                        let _ = write_frame(&mut send, &ack, false).await;
                    }
                    apply_sync_chunk(node_id, &resp, cache, shell_state, mirrored_updated_at);
                } else if tag == Some("Exit") {
                    saw_success_exit = resp
                        .get("exit")
                        .and_then(|e| e.get("_tag"))
                        .and_then(Value::as_str)
                        == Some("Success");
                    break;
                } else if tag == Some("Defect") {
                    break;
                }
            }
            let _ = send.finish_stream().await;
        }
    }

    saw_success_exit
}

fn apply_sync_chunk(
    node_id: &str,
    chunk: &Value,
    cache: SnapshotWriter<'_>,
    shell_state: &ShellMirrorState,
    mirrored_updated_at: &mut HashMap<String, String>,
) {
    let Some(values) = chunk.get("values").and_then(Value::as_array) else {
        return;
    };
    for item in values {
        if item.get("kind").and_then(Value::as_str) == Some("thread.snapshot")
            && let Some(tid) = item.get("threadId").and_then(Value::as_str)
            && item["projection"].is_object()
            && item["snapshotSequence"].is_u64()
            && item["cached"] != true
        {
            persist_thread_snapshot(node_id, tid, item, cache, shell_state, mirrored_updated_at);
        }
    }
}

async fn fetch_single_thread_snapshot(
    node_id: &str,
    backend: &MirrorBackend,
    thread_id: &str,
) -> Option<Value> {
    let req_id = "mirror-proj-1";
    let tag = "orchestration.subscribeThread";
    let req = json!({
        "_tag": "Request",
        "id": req_id,
        "tag": tag,
        "payload": { "threadId": thread_id, "acceptBoundedSnapshot": true },
        "headers": [],
    });
    let timeout = Duration::from_secs(20);
    let response: Value = match backend {
        MirrorBackend::Local(bridge) => {
            let mut sub = bridge.start_request(&req, None).await.ok()?;
            let first = tokio::time::timeout(timeout, sub.rx.recv()).await;
            sub.interrupt().await;
            first.ok()??
        }
        MirrorBackend::Spoke(session) => {
            let (mut send, mut recv) = session.open_bi(StreamPriority::Bulk).await.ok()?;
            let open = StreamOpen::RpcStream {
                target_node: node_id.to_owned(),
                rpc_tag: tag.to_owned(),
                priority: StreamPriority::Bulk,
                command_id: None,
                ws_query: None,
            };
            write_json_frame(&mut send, &open, false).await.ok()?;
            write_json_frame(&mut send, &req, true).await.ok()?;
            let first = tokio::time::timeout(timeout, read_frame(&mut recv)).await;
            let interrupt = json!({"_tag":"Interrupt", "requestId":req_id});
            let _ = write_json_frame(&mut send, &interrupt, false).await;
            let _ = send.finish_stream().await;
            serde_json::from_slice(&first.ok()?.ok()?).ok()?
        }
    };
    single_thread_snapshot(response, thread_id)
}

fn single_thread_snapshot(mut reply: Value, thread_id: &str) -> Option<Value> {
    if reply["_tag"] != "Chunk" {
        return None;
    }
    reply["values"]
        .as_array_mut()?
        .iter_mut()
        .find(|item| {
            item["kind"] == "snapshot"
                && item["cached"] != true
                && item["snapshotSequence"].is_u64()
                && item["projection"]["thread"]["id"] == thread_id
        })
        .map(Value::take)
}

/// Starts a background mirror task bound to a cancellation handle.
pub fn spawn_node_mirror(
    node_id: String,
    backend: MirrorBackend,
    store: ClusterStore,
) -> watch::Sender<bool> {
    let (tx, rx) = watch::channel(false);
    tokio::spawn(async move {
        run_node_mirror_loop(node_id, backend, store, rx).await;
    });
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enrichment_only_updates_matching_repositories_in_the_sleeping_node_snapshot() {
        let mut state = ShellMirrorState::default();
        let initial = json!({
            "schemaVersion": 2, "snapshotSequence": 40,
            "projects": [
                {"id": "p", "workspaceRoot": "/repo", "title": "current", "repositoryIdentity": null},
                {"id": "q", "workspaceRoot": "/other", "repositoryIdentity": {"canonicalKey": "other"}}
            ],
            "threads": [{"id": "active"}],
            "olderSettled": {"asOfSequence": 40, "counts": []},
            "archivedThreads": [{"id": "old"}]
        });
        let mut metadata = json!({
            "kind": "snapshot", "resolvedRepositoryIdentityRoots": ["/repo", "/moved"],
            "snapshot": {
                "schemaVersion": 3, "snapshotSequence": 55,
                "projects": [
                    {"id": "p", "workspaceRoot": "/repo", "title": "stale", "repositoryIdentity": {"canonicalKey": "key"}},
                    {"id": "q", "workspaceRoot": "/moved", "repositoryIdentity": null},
                    {"id": "new", "workspaceRoot": "/repo", "repositoryIdentity": null}
                ],
                "threads": [], "archivedThreads": []
            }
        });
        assert!(!state.apply_stream_item(&metadata).dirty);
        state.apply_stream_item(&json!({"kind": "snapshot", "snapshot": initial}));
        let change = state.apply_stream_item(&metadata);
        assert!(change.dirty);
        assert!(change.changed_thread_ids.is_empty() && change.deleted_thread_ids.is_empty());
        let cached = json!({"kind": "snapshot", "cached": true, "snapshot": metadata["snapshot"]});
        assert!(!state.apply_stream_item(&cached).dirty);
        assert!(!state.apply_stream_item(&metadata).dirty);

        let store = ClusterStore::open_in_memory().unwrap();
        store
            .save_shell_snapshot("node", &state.to_chunk_envelope().to_string())
            .unwrap();
        let cached = crate::rpc_demux::try_cached_rpc_response(
            &store,
            "node",
            "orchestration.subscribeShell",
            None,
            "99",
        )
        .unwrap();
        let mut expected = initial.clone();
        expected["projects"][0]["repositoryIdentity"] = json!({"canonicalKey": "key"});
        assert_eq!(
            cached,
            json!({
                "_tag": "Chunk", "requestId": "99",
                "values": [{"kind": "snapshot", "cached": true, "snapshot": expected}]
            })
        );
        metadata["snapshot"]["projects"][0]["repositoryIdentity"] = Value::Null;
        assert!(state.apply_stream_item(&metadata).dirty);
        assert_eq!(state.to_shell_snapshot_value(), initial);
    }

    #[test]
    fn individual_fallback_retains_the_resumable_window_for_the_requested_thread() {
        let item = json!({
            "kind":"snapshot","snapshotSequence":7,"projection":{"thread":{"id":"a"}},
            "historyCursor":"earlier","hasMoreHistory":true
        });
        let mut reply = json!({"_tag":"Chunk","values":[item]});
        assert_eq!(single_thread_snapshot(reply.clone(), "a"), Some(item));
        assert!(single_thread_snapshot(reply.clone(), "b").is_none());
        reply["values"][0]["cached"] = json!(true);
        assert!(single_thread_snapshot(reply, "a").is_none());
    }

    #[test]
    fn skipped_unary_fallback_does_not_mark_a_stale_mirror_current() {
        let store = ClusterStore::open_in_memory().unwrap();
        let snapshot = json!({"snapshotSequence": 40, "projection":{"thread":{"id":"t","updatedAt":"before"}}});
        store
            .save_thread_snapshot("node", "t", &snapshot.to_string())
            .unwrap();
        let fallback = json!({"projection":{"thread":{"id":"t","updatedAt":"now"}}});
        let state = ShellMirrorState::default();
        let mut stamps = HashMap::from([("t".to_string(), "before".to_string())]);
        persist_thread_snapshot(
            "node",
            "t",
            &fallback,
            store.snapshot_writer(),
            &state,
            &mut stamps,
        );
        assert_eq!(stamps["t"], "before");
        let latest = json!({"snapshotSequence": 45, "projection":fallback["projection"]});
        persist_thread_snapshot(
            "node",
            "t",
            &latest,
            store.snapshot_writer(),
            &state,
            &mut stamps,
        );
        assert_eq!(stamps["t"], "now");
    }

    #[test]
    fn mirrored_batch_snapshots_keep_history_and_remain_searchable() {
        let store = ClusterStore::open_in_memory().unwrap();
        let item = json!({
            "kind": "thread.snapshot", "threadId": "t", "snapshotSequence": 40,
            "historyCursor": "older", "hasMoreHistory": true, "latestLocalTurnOrdinal": 17,
            "projection": {"thread": {"id": "t", "title": "Needle"}, "messages": []}
        });
        apply_sync_chunk(
            "node",
            &json!({"values": [item]}),
            store.snapshot_writer(),
            &ShellMirrorState::default(),
            &mut HashMap::new(),
        );
        let stored = store.get_thread_snapshot("node", "t").unwrap().unwrap().0;
        assert_eq!(
            extract_thread_projection(&stored).unwrap(),
            item["projection"]
        );
        assert_eq!(
            store
                .search_threads("Needle", Some("node"), 5)
                .unwrap()
                .len(),
            1
        );
        let cached = crate::rpc_demux::try_cached_rpc_response(
            &store,
            "node",
            "orchestration.subscribeThread",
            Some("t"),
            "1",
        )
        .unwrap();
        let mut expected = item;
        expected.as_object_mut().unwrap().remove("threadId");
        expected["kind"] = json!("snapshot");
        expected["cached"] = json!(true);
        assert_eq!(cached["values"], json!([expected]));
    }

    #[test]
    fn merges_shell_snapshot_and_incremental_updates() {
        let mut state = ShellMirrorState::default();
        let init = json!({
            "kind": "snapshot",
            "snapshot": {
                "snapshotSequence": 10,
                "projects": [{ "id": "p1", "title": "t3code" }],
                "threads": [{ "id": "t1", "title": "First", "updatedAt": "2026-12-09T01:00:00Z" }],
                "archivedThreads": []
            }
        });
        let out = state.apply_stream_item(&init);
        assert!(out.dirty);
        assert_eq!(out.changed_thread_ids, vec!["t1"]);

        let upd = json!({
            "kind": "thread.updated",
            "sequence": 12,
            "location": "active",
            "thread": { "id": "t2", "title": "Second", "updatedAt": "2026-12-09T02:00:00Z" }
        });
        let out2 = state.apply_stream_item(&upd);
        assert!(out2.dirty);
        assert_eq!(out2.changed_thread_ids, vec!["t2"]);
        assert_eq!(state.snapshot_sequence, 12);
        assert_eq!(state.threads.len(), 2);

        let wrapped = serde_json::to_string(&state.to_chunk_envelope()).unwrap();
        let extracted = extract_shell_snapshot(&wrapped).unwrap();
        assert_eq!(extracted["schemaVersion"], 1);
        assert_eq!(extracted["snapshotSequence"], 12);
        assert_eq!(extracted["threads"].as_array().unwrap().len(), 2);
    }
}
