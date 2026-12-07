#!/usr/bin/env bash
set -euo pipefail

# Encrypted, deduplicated backup / verify / restore for T3 Code, t3-link, and provider sessions.
# Uses restic (client-side symmetric 256-bit AEAD encryption — zero ECC/Ed25519 dependency).
#
# Required env:
#   RESTIC_REPOSITORY       e.g. s3:https://<endpoint>/<bucket>/t3-backups  (or b2:<bucket>:t3)
#   RESTIC_PASSWORD_FILE    path to 0600 file containing the restic passphrase (also store off-host!)
#   (plus AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY or B2_* credentials)
#
# Optional env:
#   T3_NODE_ID              defaults to `hostname -s`
#   T3_HOME                 defaults to "$HOME/.t3"
#   T3_LINK_DIR             defaults to "$HOME/.t3-link"
#   T3_ZFS_DATASET          if set (e.g. "state/home"), snapshots atomically via `zfs snapshot`
#   T3_INCLUDE_WORKTREES    "1" to include ~/.t3/worktrees (default: "0")
#   T3_EXTRA_PATHS          colon-separated extra paths (e.g. cliproxyapi config dir)
#   RESTIC_KEEP_HOURLY      default 24
#   RESTIC_KEEP_DAILY       default 14
#   RESTIC_KEEP_WEEKLY      default 8

NODE_ID="${T3_NODE_ID:-$(hostname -s)}"
T3_HOME="${T3_HOME:-$HOME/.t3}"
T3_LINK_DIR="${T3_LINK_DIR:-$HOME/.t3-link}"
USERDATA="$T3_HOME/userdata"
KEEP_HOURLY="${RESTIC_KEEP_HOURLY:-24}"
KEEP_DAILY="${RESTIC_KEEP_DAILY:-14}"
KEEP_WEEKLY="${RESTIC_KEEP_WEEKLY:-8}"

usage() {
  cat <<'EOF'
Usage: t3-backup.sh <init|backup|verify|restore> [args]

Subcommands:
  init                      Initialize a new restic repository (symmetric AES-256 / Poly1305)
  backup                    Snapshot live SQLite safely (ZFS atomic or sqlite3 .backup) and back up
  verify                    Check restic repo metadata + run sqlite3 quick_check on latest DB snapshot
  restore <dest-dir> [snap] Restore snapshot (default: latest for $T3_NODE_ID) into <dest-dir>
EOF
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "error: missing required command '$1'" >&2; exit 1; }
}

sqlite_backup() {
  local src="$1"
  local dst="$2"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -readonly "$src" ".timeout 10000" ".backup '$dst'"
  else
    require_cmd python3
    python3 - "$src" "$dst" <<'PY'
import sqlite3, sys
from urllib.parse import quote
src_uri = f"file:{quote(sys.argv[1], safe='/')}?mode=ro"
src = sqlite3.connect(src_uri, uri=True, timeout=10.0)
dst = sqlite3.connect(sys.argv[2])
try:
    src.backup(dst)
finally:
    dst.close()
    src.close()
PY
  fi
}

sqlite_quick_check() {
  local db="$1"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -readonly "$db" 'PRAGMA quick_check;'
  else
    require_cmd python3
    python3 - "$db" <<'PY'
import sqlite3, sys
from urllib.parse import quote
conn = sqlite3.connect(f"file:{quote(sys.argv[1], safe='/')}?mode=ro", uri=True)
try:
    rows = conn.execute("PRAGMA quick_check;").fetchall()
    print("\n".join(r[0] for r in rows))
finally:
    conn.close()
PY
  fi
}

cmd_init() {
  require_cmd restic
  restic init
}

cmd_backup() {
  require_cmd restic
  _T3_STAGE_DIR=""
  _T3_ZFS_SNAP=""
  cleanup_backup() {
    if [[ -n "${_T3_STAGE_DIR:-}" && -d "${_T3_STAGE_DIR}" ]]; then
      rm -rf "${_T3_STAGE_DIR}"
    fi
    if [[ -n "${_T3_ZFS_SNAP:-}" ]]; then
      zfs destroy "${_T3_ZFS_SNAP}" 2>/dev/null || true
    fi
  }
  trap cleanup_backup EXIT

  local -a paths=()
  local -a excludes=(
    "--exclude-caches"
    "--exclude=node_modules"
    "--exclude=target"
    "--exclude=.venv"
    "--exclude=antigravity-tmp"
    "--exclude=browser-artifacts"
    "--exclude=logs"
    "--exclude=caches"
    "--exclude=tools"
    "--exclude=*.sqlite-shm"
  )

  if [[ -n "${T3_ZFS_DATASET:-}" ]]; then
    require_cmd zfs
    local snap_name="t3backup-$(date -u +%Y%m%dT%H%M%SZ)"
    _T3_ZFS_SNAP="${T3_ZFS_DATASET}@${snap_name}"
    zfs snapshot "$_T3_ZFS_SNAP"
    local mountpoint
    mountpoint="$(zfs get -H -o value mountpoint "$T3_ZFS_DATASET")"
    paths+=("${mountpoint}/.zfs/snapshot/${snap_name}")
  else
    _T3_STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3-backup.XXXXXX")"
    chmod 700 "$_T3_STAGE_DIR"

    # Never copy live SQLite files raw on XFS/ext4 — use SQLite's online read-only backup API.
    if [[ -f "$USERDATA/statev2.sqlite" ]]; then
      sqlite_backup "$USERDATA/statev2.sqlite" "$_T3_STAGE_DIR/statev2.sqlite"
    fi
    if [[ -f "$T3_LINK_DIR/hub-state.sqlite" ]]; then
      sqlite_backup "$T3_LINK_DIR/hub-state.sqlite" "$_T3_STAGE_DIR/hub-state.sqlite"
    fi
    paths+=("$_T3_STAGE_DIR")
    excludes+=(
      "--exclude=$USERDATA/statev2.sqlite"
      "--exclude=$USERDATA/statev2.sqlite-wal"
      "--exclude=$USERDATA/statev2.sqlite-shm"
      "--exclude=$T3_LINK_DIR/hub-state.sqlite"
      "--exclude=$T3_LINK_DIR/hub-state.sqlite-wal"
      "--exclude=$T3_LINK_DIR/hub-state.sqlite-shm"
    )

    local candidate
    for candidate in \
      "$USERDATA/environment-id" \
      "$USERDATA/settings.json" \
      "$USERDATA/keybindings.json" \
      "$USERDATA/attachments" \
      "$USERDATA/secrets" \
      "$USERDATA/themes" \
      "$USERDATA/providers" \
      "$T3_HOME/service.env" \
      "$T3_LINK_DIR" \
      "$HOME/.config/systemd/user" \
      "$HOME/.claude/projects" \
      "$HOME/.claude/settings.json" \
      "$HOME/.codex/sessions" \
      "$HOME/.codex/config.toml" \
      "$HOME/.codex/auth.json" \
      "$HOME/.gemini" \
      "$HOME/.local/bin/claude-proxy" \
      "$HOME/.local/bin/codex-proxy" \
      "$HOME/.config/cliproxyapi" \
      "$HOME/.cliproxyapi"; do
      [[ -e "$candidate" ]] && paths+=("$candidate")
    done

    if [[ "${T3_INCLUDE_WORKTREES:-0}" == "1" && -d "$T3_HOME/worktrees" ]]; then
      paths+=("$T3_HOME/worktrees")
    fi

    if [[ -n "${T3_EXTRA_PATHS:-}" ]]; then
      IFS=':' read -r -a extra <<< "$T3_EXTRA_PATHS"
      for candidate in "${extra[@]}"; do
        [[ -n "$candidate" && -e "$candidate" ]] && paths+=("$candidate")
      done
    fi
  fi

  local -a extra_opts=()
  if [[ "${RESTIC_REPOSITORY:-}" == s3:* ]]; then
    extra_opts+=("-o" "s3.connections=${RESTIC_S3_CONNECTIONS:-3}")
  fi

  restic backup \
    "${extra_opts[@]}" \
    --pack-size "${RESTIC_PACK_SIZE:-64}" \
    --compression "${RESTIC_COMPRESSION:-auto}" \
    --host "$NODE_ID" \
    --tag "t3-node:${NODE_ID}" \
    "${excludes[@]}" \
    "${paths[@]}"

  restic forget \
    --host "$NODE_ID" \
    --tag "t3-node:${NODE_ID}" \
    --keep-hourly "$KEEP_HOURLY" \
    --keep-daily "$KEEP_DAILY" \
    --keep-weekly "$KEEP_WEEKLY" \
    --prune
}

cmd_verify() {
  require_cmd restic
  restic check --read-data-subset=5%

  _T3_VERIFY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3-verify.XXXXXX")"
  trap 'rm -rf "${_T3_VERIFY_DIR:-}"' EXIT
  restic restore latest \
    --host "$NODE_ID" \
    --tag "t3-node:${NODE_ID}" \
    --include '*statev2.sqlite' \
    --target "$_T3_VERIFY_DIR"

  local db
  db="$(find "$_T3_VERIFY_DIR" -name 'statev2.sqlite' -type f | head -n 1 || true)"
  if [[ -n "$db" ]]; then
    local result
    result="$(sqlite_quick_check "$db")"
    echo "sqlite3 quick_check ($db): $result"
    [[ "$result" == "ok" ]]
  else
    echo "warning: no statev2.sqlite found in latest snapshot for $NODE_ID" >&2
  fi
}

cmd_restore() {
  require_cmd restic
  local dest="${1:?missing <dest-dir>}"
  local snap="${2:-latest}"
  mkdir -p "$dest"
  restic restore "$snap" \
    --host "$NODE_ID" \
    --tag "t3-node:${NODE_ID}" \
    --target "$dest"
  echo "Restored snapshot '$snap' for node '$NODE_ID' into $dest"
  echo "Copy the backed-up statev2.sqlite into ~/.t3/userdata/statev2.sqlite while t3 serve is stopped."
}

case "${1:-}" in
  init) shift; cmd_init "$@" ;;
  backup) shift; cmd_backup "$@" ;;
  verify) shift; cmd_verify "$@" ;;
  restore) shift; cmd_restore "$@" ;;
  *) usage; exit 1 ;;
esac
