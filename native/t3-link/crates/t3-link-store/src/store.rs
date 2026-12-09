use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use t3_link_proto::wire::{NodeDescriptor, NodeStatus, RepoInfo};
use thiserror::Error;

use crate::schema::SCHEMA_SQL;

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

#[derive(Clone)]
pub struct ClusterStore {
    conn: Arc<Mutex<Connection>>,
}

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl ClusterStore {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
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

    pub fn save_shell_snapshot(&self, node_id: &str, payload_json: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO shell_cache (node_id, payload_json, updated_unix_ms)
            VALUES (?1, ?2, ?3)
            ON CONFLICT(node_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_unix_ms = excluded.updated_unix_ms
            "#,
            params![node_id, payload_json, now_unix_ms() as i64],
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
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO thread_cache (node_id, thread_id, payload_json, updated_unix_ms)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(node_id, thread_id) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_unix_ms = excluded.updated_unix_ms
            "#,
            params![node_id, thread_id, payload_json, now_unix_ms() as i64],
        )?;
        Ok(())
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
        Ok(())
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
}
