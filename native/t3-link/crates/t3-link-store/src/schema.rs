pub const SCHEMA_SQL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS nodes (
    node_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    environment_id TEXT,
    os TEXT NOT NULL,
    arch TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    repos_json TEXT NOT NULL,
    status TEXT NOT NULL,
    last_seen_unix_ms INTEGER NOT NULL,
    exec_enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS shell_cache (
    node_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_unix_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_cache (
    node_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_unix_ms INTEGER NOT NULL,
    PRIMARY KEY (node_id, thread_id)
);

CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    command_id TEXT NOT NULL UNIQUE,
    target_node TEXT NOT NULL,
    rpc_tag TEXT NOT NULL,
    envelope_json TEXT NOT NULL,
    created_unix_ms INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
    ON outbox (target_node, status, id);

CREATE TABLE IF NOT EXISTS settings_state (
    singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
    version INTEGER NOT NULL,
    settings_json TEXT NOT NULL,
    updated_unix_ms INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS thread_search_fts USING fts5(
    node_id UNINDEXED,
    thread_id UNINDEXED,
    title,
    body,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS blob_meta (
    sha256 TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'attachment',
    created_unix_ms INTEGER NOT NULL,
    last_accessed_unix_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blob_meta_lru
    ON blob_meta (last_accessed_unix_ms ASC);

CREATE TABLE IF NOT EXISTS thread_bundles (
    node_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    branch TEXT,
    tip TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    repo_canonical_key TEXT,
    bundle_sha256 TEXT NOT NULL,
    bundle_bytes INTEGER NOT NULL,
    updated_unix_ms INTEGER NOT NULL,
    PRIMARY KEY (node_id, thread_id)
);
"#;
