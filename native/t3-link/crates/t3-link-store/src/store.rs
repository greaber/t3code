use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use t3_link_proto::wire::{NodeDescriptor, NodeStatus, RepoInfo};
use thiserror::Error;

use crate::schema::SCHEMA_SQL;

pub const DEFAULT_MAX_BLOB_STORE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_FTS_BODY_BYTES: usize = 64 * 1024;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxEntry {
    pub id: i64,
    pub command_id: String,
    pub target_node: String,
    pub rpc_tag: String,
    pub envelope_json: String,
    pub created_unix_ms: u64,
    pub attempts: u32,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonicalSettings {
    pub version: u64,
    pub settings_json: String,
    pub updated_unix_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchHit {
    pub node_id: String,
    pub thread_id: String,
    pub title: String,
    pub snippet: String,
    pub updated_unix_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMeta {
    pub sha256: String,
    pub size_bytes: u64,
    pub content_type: String,
    pub kind: String,
    pub created_unix_ms: u64,
    pub last_accessed_unix_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadBundleRecord {
    pub node_id: String,
    pub thread_id: String,
    pub branch: Option<String>,
    pub tip: String,
    pub snapshot: String,
    pub repo_canonical_key: Option<String>,
    pub bundle_sha256: String,
    pub bundle_bytes: u64,
    pub updated_unix_ms: u64,
}

#[derive(Clone)]
pub struct ClusterStore {
    conn: Arc<Mutex<Connection>>,
    blobs_dir: Option<PathBuf>,
    mem_blobs: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

// Capture before requesting a live snapshot. A restored backend can legitimately
// rewind a cursor, but a delayed request must not regress a concurrent cache write.
// Unsolicited pushes have no read boundary and keep strict sequence ordering.
#[derive(Clone, Copy)]
pub struct SnapshotWriter<'a> {
    pub store: &'a ClusterStore,
    started_ms: u64,
}

impl<'a> From<&'a ClusterStore> for SnapshotWriter<'a> {
    fn from(store: &'a ClusterStore) -> Self {
        Self {
            store,
            started_ms: 0,
        }
    }
}

impl SnapshotWriter<'_> {
    pub fn save_shell_snapshot(&self, node_id: &str, payload_json: &str) -> Result<(), StoreError> {
        let conn = self.store.conn.lock().expect("store mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO shell_cache (node_id, payload_json, updated_unix_ms)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(node_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_unix_ms = excluded.updated_unix_ms
            WHERE coalesce(json_extract(excluded.payload_json, '$.snapshotSequence'),
                           json_extract(excluded.payload_json, '$.values[0].snapshot.snapshotSequence'), -1)
               >= coalesce(json_extract(shell_cache.payload_json, '$.snapshotSequence'),
                           json_extract(shell_cache.payload_json, '$.values[0].snapshot.snapshotSequence'), -1)
               OR (shell_cache.updated_unix_ms < ?4
                   AND coalesce(json_extract(excluded.payload_json, '$.snapshotSequence'),
                                json_extract(excluded.payload_json, '$.values[0].snapshot.snapshotSequence')) IS NOT NULL)
            "#,
            params![node_id, payload_json, now_unix_ms() as i64, self.started_ms as i64],
        )?;
        Ok(())
    }

    pub fn save_thread_snapshot(
        &self,
        node_id: &str,
        thread_id: &str,
        payload_json: &str,
    ) -> Result<bool, StoreError> {
        let (title, body) = extract_thread_index_text(payload_json);
        let conn = self.store.conn.lock().expect("store mutex poisoned");
        // A unary projection has no cursor and cannot replace a resumable snapshot.
        let changed = conn.execute(
            r#"
            INSERT INTO thread_cache (node_id, thread_id, payload_json, updated_unix_ms)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(node_id, thread_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_unix_ms = excluded.updated_unix_ms
            WHERE coalesce(json_extract(excluded.payload_json, '$.snapshotSequence'), -1)
               >= coalesce(json_extract(thread_cache.payload_json, '$.snapshotSequence'), -1)
               OR (thread_cache.updated_unix_ms < ?5 AND json_extract(excluded.payload_json, '$.snapshotSequence') IS NOT NULL)
            "#,
            params![node_id, thread_id, payload_json, now_unix_ms() as i64, self.started_ms as i64],
        )?;
        if changed == 0 {
            return Ok(false);
        }
        let _ = conn.execute(
            "DELETE FROM thread_search_fts WHERE node_id = ?1 AND thread_id = ?2",
            params![node_id, thread_id],
        );
        if !title.is_empty() || !body.is_empty() {
            let _ = conn.execute(
                "INSERT INTO thread_search_fts (node_id, thread_id, title, body) VALUES (?1, ?2, ?3, ?4)",
                params![node_id, thread_id, title, body],
            );
        }
        Ok(true)
    }
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn extract_thread_index_text(payload_json: &str) -> (String, String) {
    let Ok(val) = serde_json::from_str::<Value>(payload_json) else {
        return (String::new(), String::new());
    };
    let proj = if val.get("_tag").and_then(Value::as_str) == Some("Exit") {
        val.get("exit").and_then(|e| e.get("value")).unwrap_or(&val)
    } else if let Some(p) = val.get("projection") {
        p
    } else {
        &val
    };
    let title = proj
        .get("thread")
        .and_then(|t| t.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let mut body = String::new();
    if let Some(messages) = proj.get("messages").and_then(Value::as_array) {
        for msg in messages {
            if let Some(text) = msg.get("text").and_then(Value::as_str) {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !body.is_empty() {
                    body.push('\n');
                }
                let remaining = MAX_FTS_BODY_BYTES.saturating_sub(body.len());
                if remaining == 0 {
                    break;
                }
                if trimmed.len() <= remaining {
                    body.push_str(trimmed);
                } else {
                    let mut end = remaining;
                    while end > 0 && !trimmed.is_char_boundary(end) {
                        end -= 1;
                    }
                    body.push_str(&trimmed[..end]);
                    break;
                }
            }
        }
    }
    (title, body)
}

fn build_fts_query(raw: &str) -> Option<String> {
    let tokens: Vec<String> = raw
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
        .filter(|t| !t.is_empty())
        .take(12)
        .map(|t| format!("\"{}\"*", t.replace('"', "")))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

impl ClusterStore {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        let blobs_dir = if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
            Some(parent.join("blobs"))
        } else {
            Some(PathBuf::from("blobs"))
        };
        let conn = Connection::open(path)?;
        conn.execute_batch(SCHEMA_SQL)?;
        let store = Self {
            conn: Arc::new(Mutex::new(conn)),
            blobs_dir,
            mem_blobs: Arc::new(Mutex::new(HashMap::new())),
        };
        let _ = store.backfill_search_index_if_empty();
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            blobs_dir: None,
            mem_blobs: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    fn backfill_search_index_if_empty(&self) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let fts_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM thread_search_fts", [], |row| row.get(0))?;
        if fts_count > 0 {
            return Ok(());
        }
        let mut stmt =
            conn.prepare("SELECT node_id, thread_id, payload_json FROM thread_cache")?;
        let rows: Vec<(String, String, String)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        for (node_id, thread_id, payload_json) in rows {
            let (title, body) = extract_thread_index_text(&payload_json);
            if !title.is_empty() || !body.is_empty() {
                let _ = conn.execute(
                    "INSERT INTO thread_search_fts (node_id, thread_id, title, body) VALUES (?1, ?2, ?3, ?4)",
                    params![node_id, thread_id, title, body],
                );
            }
        }
        Ok(())
    }

    pub fn upsert_node(&self, node: &NodeDescriptor) -> Result<(), StoreError> {
        let tags_json = serde_json::to_string(&node.tags)?;
        let repos_json = serde_json::to_string(&node.repos)?;
        let status = match node.status {
            NodeStatus::Online => "online",
            NodeStatus::Asleep => "asleep",
        };
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO nodes (
                node_id, label, environment_id, os, arch, tags_json, repos_json,
                status, last_seen_unix_ms, exec_enabled
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            ON CONFLICT(node_id) DO UPDATE SET
                label = excluded.label,
                environment_id = COALESCE(excluded.environment_id, nodes.environment_id),
                os = excluded.os,
                arch = excluded.arch,
                tags_json = excluded.tags_json,
                repos_json = excluded.repos_json,
                status = excluded.status,
                last_seen_unix_ms = excluded.last_seen_unix_ms,
                exec_enabled = excluded.exec_enabled
            "#,
            params![
                node.node_id,
                node.label,
                node.environment_id,
                node.os,
                node.arch,
                tags_json,
                repos_json,
                status,
                node.last_seen_unix_ms as i64,
                i32::from(node.exec_enabled),
            ],
        )?;
        Ok(())
    }

    pub fn mark_node_asleep(&self, node_id: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE nodes SET status = 'asleep' WHERE node_id = ?1",
            params![node_id],
        )?;
        Ok(())
    }

    pub fn mark_all_nodes_asleep(&self) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute("UPDATE nodes SET status = 'asleep'", [])?;
        Ok(())
    }

    pub fn list_nodes(&self) -> Result<Vec<NodeDescriptor>, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT
                n.node_id, n.label, n.environment_id, n.os, n.arch,
                n.tags_json, n.repos_json, n.status, n.last_seen_unix_ms, n.exec_enabled,
                (SELECT COUNT(*) FROM outbox o WHERE o.target_node = n.node_id AND o.status = 'pending')
            FROM nodes n
            ORDER BY n.node_id ASC
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            let tags_json: String = row.get(5)?;
            let repos_json: String = row.get(6)?;
            let status_str: String = row.get(7)?;
            let last_seen: i64 = row.get(8)?;
            let exec_enabled: i32 = row.get(9)?;
            let pending_outbox: i64 = row.get(10)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                tags_json,
                repos_json,
                status_str,
                last_seen,
                exec_enabled,
                pending_outbox,
            ))
        })?;
        let mut out = Vec::new();
        for item in rows {
            let (
                node_id,
                label,
                environment_id,
                os,
                arch,
                tags_json,
                repos_json,
                status_str,
                last_seen,
                exec_enabled,
                pending_outbox,
            ) = item?;
            let tags: Vec<String> = serde_json::from_str(&tags_json)?;
            let repos: Vec<RepoInfo> = serde_json::from_str(&repos_json)?;
            out.push(NodeDescriptor {
                node_id,
                label,
                environment_id,
                os,
                arch,
                tags,
                repos,
                status: if status_str == "online" {
                    NodeStatus::Online
                } else {
                    NodeStatus::Asleep
                },
                last_seen_unix_ms: last_seen.max(0) as u64,
                exec_enabled: exec_enabled != 0,
                pending_outbox: pending_outbox.max(0) as usize,
            });
        }
        Ok(out)
    }

    pub fn snapshot_writer(&self) -> SnapshotWriter<'_> {
        SnapshotWriter {
            store: self,
            started_ms: now_unix_ms(),
        }
    }

    pub fn save_shell_snapshot(&self, node_id: &str, payload_json: &str) -> Result<(), StoreError> {
        SnapshotWriter::from(self).save_shell_snapshot(node_id, payload_json)
    }

    // A mirror or another subscriber may have advanced the shell during enrichment.
    pub fn replace_shell_snapshot_if_current(
        &self,
        node_id: &str,
        previous: &str,
        updated: &str,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE shell_cache SET payload_json = ?3, updated_unix_ms = ?4
             WHERE node_id = ?1 AND payload_json = ?2",
            params![node_id, previous, updated, now_unix_ms() as i64],
        )?;
        Ok(())
    }

    pub fn get_shell_snapshot(&self, node_id: &str) -> Result<Option<(String, u64)>, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row = conn
            .query_row(
                "SELECT payload_json, updated_unix_ms FROM shell_cache WHERE node_id = ?1",
                params![node_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?.max(0) as u64)),
            )
            .optional()?;
        Ok(row)
    }

    pub fn save_thread_snapshot(
        &self,
        node_id: &str,
        thread_id: &str,
        payload_json: &str,
    ) -> Result<(), StoreError> {
        SnapshotWriter::from(self)
            .save_thread_snapshot(node_id, thread_id, payload_json)
            .map(|_| ())
    }

    pub fn get_thread_snapshot(
        &self,
        node_id: &str,
        thread_id: &str,
    ) -> Result<Option<(String, u64)>, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row = conn
            .query_row(
                "SELECT payload_json, updated_unix_ms FROM thread_cache WHERE node_id = ?1 AND thread_id = ?2",
                params![node_id, thread_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?.max(0) as u64)),
            )
            .optional()?;
        Ok(row)
    }

    pub fn delete_thread_snapshot(&self, node_id: &str, thread_id: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "DELETE FROM thread_cache WHERE node_id = ?1 AND thread_id = ?2",
            params![node_id, thread_id],
        )?;
        let _ = conn.execute(
            "DELETE FROM thread_search_fts WHERE node_id = ?1 AND thread_id = ?2",
            params![node_id, thread_id],
        );
        let _ = conn.execute(
            "DELETE FROM thread_bundles WHERE node_id = ?1 AND thread_id = ?2",
            params![node_id, thread_id],
        );
        Ok(())
    }

    pub fn search_threads(
        &self,
        query: &str,
        node_filter: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ThreadSearchHit>, StoreError> {
        let Some(fts_query) = build_fts_query(query) else {
            return Ok(Vec::new());
        };
        let cap = limit.clamp(1, 100) as i64;
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut out = Vec::new();
        if let Some(node) = node_filter {
            let mut stmt = conn.prepare(
                r#"
                SELECT
                    f.node_id,
                    f.thread_id,
                    f.title,
                    snippet(thread_search_fts, 3, '[', ']', '...', 18),
                    COALESCE(c.updated_unix_ms, 0)
                FROM thread_search_fts f
                LEFT JOIN thread_cache c
                    ON c.node_id = f.node_id AND c.thread_id = f.thread_id
                WHERE thread_search_fts MATCH ?1 AND f.node_id = ?2
                ORDER BY bm25(thread_search_fts) ASC, c.updated_unix_ms DESC
                LIMIT ?3
                "#,
            )?;
            let rows = stmt.query_map(params![fts_query, node, cap], |row| {
                Ok(ThreadSearchHit {
                    node_id: row.get(0)?,
                    thread_id: row.get(1)?,
                    title: row.get(2)?,
                    snippet: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    updated_unix_ms: row.get::<_, i64>(4)?.max(0) as u64,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                r#"
                SELECT
                    f.node_id,
                    f.thread_id,
                    f.title,
                    snippet(thread_search_fts, 3, '[', ']', '...', 18),
                    COALESCE(c.updated_unix_ms, 0)
                FROM thread_search_fts f
                LEFT JOIN thread_cache c
                    ON c.node_id = f.node_id AND c.thread_id = f.thread_id
                WHERE thread_search_fts MATCH ?1
                ORDER BY bm25(thread_search_fts) ASC, c.updated_unix_ms DESC
                LIMIT ?2
                "#,
            )?;
            let rows = stmt.query_map(params![fts_query, cap], |row| {
                Ok(ThreadSearchHit {
                    node_id: row.get(0)?,
                    thread_id: row.get(1)?,
                    title: row.get(2)?,
                    snippet: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                    updated_unix_ms: row.get::<_, i64>(4)?.max(0) as u64,
                })
            })?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    fn blob_disk_path(&self, sha256: &str) -> Option<PathBuf> {
        let root = self.blobs_dir.as_ref()?;
        Some(root.join(&sha256[..2]).join(sha256))
    }

    pub fn put_blob(
        &self,
        sha256: &str,
        content_type: &str,
        kind: &str,
        bytes: &[u8],
        max_total_bytes: u64,
    ) -> Result<BlobMeta, StoreError> {
        if !is_valid_sha256_hex(sha256) {
            return Err(StoreError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid sha256 hex digest",
            )));
        }
        if let Some(dest) = self.blob_disk_path(sha256) {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            if !dest.exists() {
                let tmp = dest.with_extension(format!("tmp.{}", now_unix_ms()));
                std::fs::write(&tmp, bytes)?;
                std::fs::rename(&tmp, &dest)?;
            }
        } else {
            self.mem_blobs
                .lock()
                .expect("mem_blobs mutex poisoned")
                .insert(sha256.to_owned(), bytes.to_vec());
        }

        let now = now_unix_ms();
        let size_bytes = bytes.len() as u64;
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO blob_meta (sha256, size_bytes, content_type, kind, created_unix_ms, last_accessed_unix_ms)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(sha256) DO UPDATE SET
                last_accessed_unix_ms = excluded.last_accessed_unix_ms
            "#,
            params![
                sha256,
                size_bytes as i64,
                content_type,
                kind,
                now as i64,
                now as i64,
            ],
        )?;

        // Enforce LRU storage budget without evicting the newly stored blob.
        let mut total: i64 = conn.query_row(
            "SELECT COALESCE(SUM(size_bytes), 0) FROM blob_meta",
            [],
            |row| row.get(0),
        )?;
        if total as u64 > max_total_bytes {
            let mut stmt = conn.prepare(
                "SELECT sha256, size_bytes FROM blob_meta WHERE sha256 != ?1 ORDER BY last_accessed_unix_ms ASC",
            )?;
            let victims: Vec<(String, i64)> = stmt
                .query_map(params![sha256], |row| Ok((row.get(0)?, row.get(1)?)))?
                .filter_map(Result::ok)
                .collect();
            drop(stmt);
            for (victim_sha, victim_size) in victims {
                if (total as u64) <= max_total_bytes {
                    break;
                }
                conn.execute("DELETE FROM blob_meta WHERE sha256 = ?1", params![victim_sha])?;
                if let Some(p) = self.blob_disk_path(&victim_sha) {
                    let _ = std::fs::remove_file(p);
                } else {
                    self.mem_blobs
                        .lock()
                        .expect("mem_blobs mutex poisoned")
                        .remove(&victim_sha);
                }
                total = (total - victim_size).max(0);
            }
        }

        Ok(BlobMeta {
            sha256: sha256.to_owned(),
            size_bytes,
            content_type: content_type.to_owned(),
            kind: kind.to_owned(),
            created_unix_ms: now,
            last_accessed_unix_ms: now,
        })
    }

    pub fn head_blob(&self, sha256: &str) -> Result<Option<BlobMeta>, StoreError> {
        if !is_valid_sha256_hex(sha256) {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("store mutex poisoned");
        let meta = conn
            .query_row(
                "SELECT sha256, size_bytes, content_type, kind, created_unix_ms, last_accessed_unix_ms FROM blob_meta WHERE sha256 = ?1",
                params![sha256],
                |row| {
                    Ok(BlobMeta {
                        sha256: row.get(0)?,
                        size_bytes: row.get::<_, i64>(1)?.max(0) as u64,
                        content_type: row.get(2)?,
                        kind: row.get(3)?,
                        created_unix_ms: row.get::<_, i64>(4)?.max(0) as u64,
                        last_accessed_unix_ms: row.get::<_, i64>(5)?.max(0) as u64,
                    })
                },
            )
            .optional()?;
        if let Some(ref m) = meta
            && let Some(p) = self.blob_disk_path(&m.sha256)
            && !p.exists()
        {
            return Ok(None);
        }
        Ok(meta)
    }

    pub fn get_blob(&self, sha256: &str) -> Result<Option<(BlobMeta, Vec<u8>)>, StoreError> {
        let Some(meta) = self.head_blob(sha256)? else {
            return Ok(None);
        };
        let bytes = if let Some(p) = self.blob_disk_path(sha256) {
            match std::fs::read(&p) {
                Ok(b) => b,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(err) => return Err(StoreError::Io(err)),
            }
        } else {
            match self
                .mem_blobs
                .lock()
                .expect("mem_blobs mutex poisoned")
                .get(sha256)
                .cloned()
            {
                Some(b) => b,
                None => return Ok(None),
            }
        };
        let conn = self.conn.lock().expect("store mutex poisoned");
        let _ = conn.execute(
            "UPDATE blob_meta SET last_accessed_unix_ms = ?2 WHERE sha256 = ?1",
            params![sha256, now_unix_ms() as i64],
        );
        Ok(Some((meta, bytes)))
    }

    pub fn save_thread_bundle(&self, record: &ThreadBundleRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO thread_bundles (
                node_id, thread_id, branch, tip, snapshot, repo_canonical_key,
                bundle_sha256, bundle_bytes, updated_unix_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            ON CONFLICT(node_id, thread_id) DO UPDATE SET
                branch = excluded.branch,
                tip = excluded.tip,
                snapshot = excluded.snapshot,
                repo_canonical_key = excluded.repo_canonical_key,
                bundle_sha256 = excluded.bundle_sha256,
                bundle_bytes = excluded.bundle_bytes,
                updated_unix_ms = excluded.updated_unix_ms
            "#,
            params![
                record.node_id,
                record.thread_id,
                record.branch,
                record.tip,
                record.snapshot,
                record.repo_canonical_key,
                record.bundle_sha256,
                record.bundle_bytes as i64,
                record.updated_unix_ms as i64,
            ],
        )?;
        Ok(())
    }

    pub fn get_thread_bundle(
        &self,
        node_id: &str,
        thread_id: &str,
    ) -> Result<Option<ThreadBundleRecord>, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row = conn
            .query_row(
                r#"
                SELECT node_id, thread_id, branch, tip, snapshot, repo_canonical_key,
                       bundle_sha256, bundle_bytes, updated_unix_ms
                FROM thread_bundles
                WHERE node_id = ?1 AND thread_id = ?2
                "#,
                params![node_id, thread_id],
                |row| {
                    Ok(ThreadBundleRecord {
                        node_id: row.get(0)?,
                        thread_id: row.get(1)?,
                        branch: row.get(2)?,
                        tip: row.get(3)?,
                        snapshot: row.get(4)?,
                        repo_canonical_key: row.get(5)?,
                        bundle_sha256: row.get(6)?,
                        bundle_bytes: row.get::<_, i64>(7)?.max(0) as u64,
                        updated_unix_ms: row.get::<_, i64>(8)?.max(0) as u64,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn mirror_summary_for_node(&self, node_id: &str) -> Result<(Option<u64>, usize), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let shell_updated: Option<u64> = conn
            .query_row(
                "SELECT updated_unix_ms FROM shell_cache WHERE node_id = ?1",
                params![node_id],
                |row| Ok(row.get::<_, i64>(0)?.max(0) as u64),
            )
            .optional()?;
        let cached_threads: i64 = conn.query_row(
            "SELECT COUNT(*) FROM thread_cache WHERE node_id = ?1",
            params![node_id],
            |row| row.get(0),
        )?;
        Ok((shell_updated, cached_threads.max(0) as usize))
    }

    /// Idempotently queues an outgoing Effect RPC command by `command_id`.
    /// Returns `true` if newly inserted, `false` if already present (deduplicated).
    pub fn enqueue_outbox(
        &self,
        command_id: &str,
        target_node: &str,
        rpc_tag: &str,
        envelope_json: &str,
    ) -> Result<bool, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let inserted = conn.execute(
            r#"
            INSERT OR IGNORE INTO outbox (
                command_id, target_node, rpc_tag, envelope_json, created_unix_ms, status
            ) VALUES (?1, ?2, ?3, ?4, ?5, 'pending')
            "#,
            params![
                command_id,
                target_node,
                rpc_tag,
                envelope_json,
                now_unix_ms() as i64
            ],
        )?;
        Ok(inserted > 0)
    }

    pub fn list_pending_outbox(&self, target_node: Option<&str>) -> Result<Vec<OutboxEntry>, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<OutboxEntry> {
            Ok(OutboxEntry {
                id: row.get(0)?,
                command_id: row.get(1)?,
                target_node: row.get(2)?,
                rpc_tag: row.get(3)?,
                envelope_json: row.get(4)?,
                created_unix_ms: row.get::<_, i64>(5)?.max(0) as u64,
                attempts: row.get::<_, i64>(6)?.max(0) as u32,
                last_error: row.get(7)?,
            })
        };
        let mut out = Vec::new();
        if let Some(node) = target_node {
            let mut stmt = conn.prepare(
                r#"
                SELECT id, command_id, target_node, rpc_tag, envelope_json, created_unix_ms, attempts, last_error
                FROM outbox
                WHERE target_node = ?1 AND status = 'pending'
                ORDER BY id ASC
                "#,
            )?;
            for item in stmt.query_map(params![node], map_row)? {
                out.push(item?);
            }
        } else {
            let mut stmt = conn.prepare(
                r#"
                SELECT id, command_id, target_node, rpc_tag, envelope_json, created_unix_ms, attempts, last_error
                FROM outbox
                WHERE status = 'pending'
                ORDER BY id ASC
                "#,
            )?;
            for item in stmt.query_map([], map_row)? {
                out.push(item?);
            }
        }
        Ok(out)
    }

    pub fn mark_outbox_delivered(&self, command_id: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE outbox SET status = 'delivered', last_error = NULL WHERE command_id = ?1",
            params![command_id],
        )?;
        Ok(())
    }

    pub fn record_outbox_attempt_error(
        &self,
        command_id: &str,
        error: &str,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE outbox SET attempts = attempts + 1, last_error = ?2 WHERE command_id = ?1",
            params![command_id, error],
        )?;
        Ok(())
    }

    pub fn set_settings(&self, settings_json: &str) -> Result<CanonicalSettings, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let current_version: u64 = conn
            .query_row(
                "SELECT version FROM settings_state WHERE singleton_id = 1",
                [],
                |row| Ok(row.get::<_, i64>(0)?.max(0) as u64),
            )
            .optional()?
            .unwrap_or(0);
        let next_version = current_version + 1;
        let updated_unix_ms = now_unix_ms();
        conn.execute(
            r#"
            INSERT INTO settings_state (singleton_id, version, settings_json, updated_unix_ms)
            VALUES (1, ?1, ?2, ?3)
            ON CONFLICT(singleton_id) DO UPDATE SET
                version = excluded.version,
                settings_json = excluded.settings_json,
                updated_unix_ms = excluded.updated_unix_ms
            "#,
            params![next_version as i64, settings_json, updated_unix_ms as i64],
        )?;
        Ok(CanonicalSettings {
            version: next_version,
            settings_json: settings_json.to_owned(),
            updated_unix_ms,
        })
    }

    pub fn get_settings(&self) -> Result<Option<CanonicalSettings>, StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row = conn
            .query_row(
                "SELECT version, settings_json, updated_unix_ms FROM settings_state WHERE singleton_id = 1",
                [],
                |row| {
                    Ok(CanonicalSettings {
                        version: row.get::<_, i64>(0)?.max(0) as u64,
                        settings_json: row.get(1)?,
                        updated_unix_ms: row.get::<_, i64>(2)?.max(0) as u64,
                    })
                },
            )
            .optional()?;
        Ok(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_outbox_by_command_id_and_tracks_node_counts() {
        let store = ClusterStore::open_in_memory().unwrap();
        store
            .upsert_node(&NodeDescriptor {
                node_id: "macbook".into(),
                label: "MacBook Pro".into(),
                environment_id: Some("env-mac".into()),
                os: "macos".into(),
                arch: "aarch64".into(),
                tags: vec!["macos".into()],
                repos: vec![],
                status: NodeStatus::Asleep,
                last_seen_unix_ms: 1000,
                exec_enabled: true,
                pending_outbox: 0,
            })
            .unwrap();

        assert!(
            store
                .enqueue_outbox("cmd-1", "macbook", "orchestration.dispatchCommand", "{}")
                .unwrap()
        );
        assert!(
            !store
                .enqueue_outbox("cmd-1", "macbook", "orchestration.dispatchCommand", "{}")
                .unwrap()
        );
        let nodes = store.list_nodes().unwrap();
        assert_eq!(nodes[0].pending_outbox, 1);

        store.mark_outbox_delivered("cmd-1").unwrap();
        assert!(store.list_pending_outbox(Some("macbook")).unwrap().is_empty());
        assert_eq!(store.list_nodes().unwrap()[0].pending_outbox, 0);
    }

    #[test]
    fn only_a_new_read_can_recover_a_restored_server_cursor() {
        let store = ClusterStore::open_in_memory().unwrap();
        let stale = store.snapshot_writer();
        let fresh = r#"{"snapshotSequence":40,"projection":{"thread":{"title":"Before"}}}"#;
        let restored = r#"{"snapshotSequence":12,"projection":{"thread":{"title":"Restored"}}}"#;
        store.save_shell_snapshot("n", fresh).unwrap();
        store.save_thread_snapshot("n", "t", fresh).unwrap();
        stale.save_shell_snapshot("n", restored).unwrap();
        assert!(!stale.save_thread_snapshot("n", "t", restored).unwrap());
        assert_eq!(store.get_shell_snapshot("n").unwrap().unwrap().0, fresh);
        let read = SnapshotWriter {
            store: &store,
            started_ms: now_unix_ms() + 1,
        };
        read.save_shell_snapshot("n", restored).unwrap();
        assert!(read.save_thread_snapshot("n", "t", restored).unwrap());
        assert!(
            !read
                .save_thread_snapshot("n", "t", r#"{"projection":{}}"#)
                .unwrap()
        );
        assert_eq!(store.get_shell_snapshot("n").unwrap().unwrap().0, restored);
        assert_eq!(
            store.get_thread_snapshot("n", "t").unwrap().unwrap().0,
            restored
        );
        assert_eq!(
            store
                .search_threads("Restored", Some("n"), 2)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn caches_shells_threads_and_bumps_settings_version() {
        let store = ClusterStore::open_in_memory().unwrap();
        store.save_shell_snapshot("j3", r#"{"threads":[]}"#).unwrap();
        assert_eq!(store.get_shell_snapshot("j3").unwrap().unwrap().0, r#"{"threads":[]}"#);

        store.save_thread_snapshot("j3", "t-1", r#"{"id":"t-1"}"#).unwrap();
        assert_eq!(
            store.get_thread_snapshot("j3", "t-1").unwrap().unwrap().0,
            r#"{"id":"t-1"}"#
        );

        let v1 = store.set_settings(r#"{"idleCompaction":"off"}"#).unwrap();
        let v2 = store.set_settings(r#"{"idleCompaction":"on"}"#).unwrap();
        assert_eq!(v1.version, 1);
        assert_eq!(v2.version, 2);
        assert_eq!(store.get_settings().unwrap().unwrap().version, 2);
    }

    #[test]
    fn indexes_threads_for_fts5_search_and_cleans_up_on_delete() {
        let store = ClusterStore::open_in_memory().unwrap();
        let payload = r#"{
            "_tag": "Exit",
            "exit": {
                "_tag": "Success",
                "value": {
                    "thread": { "id": "t-gpu", "title": "Tune CUDA kernel throughput" },
                    "messages": [
                        { "role": "user", "text": "Profile flash attention on j5 H100" },
                        { "role": "assistant", "text": "Measured 412 TFLOPS after warp tiling" }
                    ]
                }
            }
        }"#;
        store.save_thread_snapshot("j5", "t-gpu", payload).unwrap();
        let hits = store.search_threads("flash attention", None, 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].node_id, "j5");
        assert_eq!(hits[0].thread_id, "t-gpu");
        assert!(store.search_threads("flash", Some("hetz"), 10).unwrap().is_empty());

        store.delete_thread_snapshot("j5", "t-gpu").unwrap();
        assert!(store.search_threads("flash", None, 10).unwrap().is_empty());
    }

    #[test]
    fn stores_blobs_with_lru_eviction_and_thread_bundles() {
        let store = ClusterStore::open_in_memory().unwrap();
        let sha_a = "a".repeat(64);
        let sha_b = "b".repeat(64);
        store
            .put_blob(&sha_a, "application/x-git-bundle", "git_bundle", &[1u8; 60], 100)
            .unwrap();
        store
            .put_blob(&sha_b, "application/x-git-bundle", "git_bundle", &[2u8; 60], 100)
            .unwrap();
        // Total 120 > 100 => sha_a evicted, sha_b kept.
        assert!(store.head_blob(&sha_a).unwrap().is_none());
        let (meta, bytes) = store.get_blob(&sha_b).unwrap().unwrap();
        assert_eq!(meta.size_bytes, 60);
        assert_eq!(bytes, vec![2u8; 60]);

        let rec = ThreadBundleRecord {
            node_id: "macbook".into(),
            thread_id: "t-1".into(),
            branch: Some("grant/main".into()),
            tip: "111111".into(),
            snapshot: "222222".into(),
            repo_canonical_key: Some("github.com/greaber/t3code".into()),
            bundle_sha256: sha_b.clone(),
            bundle_bytes: 60,
            updated_unix_ms: 12345,
        };
        store.save_thread_bundle(&rec).unwrap();
        assert_eq!(store.get_thread_bundle("macbook", "t-1").unwrap(), Some(rec));
    }
}
