# `t3-link`: Post-Quantum QUIC Hub-and-Spoke Mesh & Backups

`native/t3-link` replaces T3 Connect (`cloudflared` + Clerk), SSH tunnels, manual $N(N-1)$ peer links, and single-stream TCP WebSockets with a single Rust binary (`t3-link`) and embeddable Android/C FFI library (`t3-link-ffi`).

## Architecture

- **Single hub (`hetz`)**: Accepts persistent **outbound** tunnels from every machine (`j3`, `j5`, `macbook`, future boxes, phone). Works behind NAT/CGNAT/hotel Wi-Fi without inbound ports or tunnels.
- **No HoL blocking under packet loss**: Uses **QUIC (`quinn`) with BBR congestion control** and connection migration. The loopback WebSocket demuxer (`rpc_demux`) splits every Effect RPC call/subscription onto its **own prioritized QUIC bidirectional stream** (`Control` → `Interactive` (`terminal.*`, `dispatchCommand`) → `ActiveStream` (`subscribeThread`, `subscribeShell`) → `Normal` → `Bulk` (`syncThreads`, `getFullThreadDiff`, files/assets)) with zstd compression. Local `Ping` frames are answered on loopback so transient loss never triggers 2.5 s reconnect spirals.
- **UDP-blocked Wi-Fi fallback**: Happy Eyeballs races PQ TLS 1.3 + `yamux` over TCP if QUIC transport connect stalls past `fallback_delay_ms` (400 ms).
- **Zero Ed25519 / zero 256-bit curves**:
  - TLS 1.3 cert defaults to **FIPS 204 `ML-DSA-65`** (with `ECDSA P-384` optional), SHA-256 pinned.
  - Key exchange enforces **`ML-KEM-1024`** / **`X25519MLKEM768`** (`strict_pq = true`).
  - Channel-bound mutual authentication (RFC 9266 `tls-exporter` + 32-byte nonces) supports `psk-blake3-v1` (256-bit symmetric keyed BLAKE3), `mldsa65-v1`, `slhdsa-shake128f-v1` (FIPS 205 hash-based), and `hybrid-mldsa65-slhdsa-v1` (both must verify), with dual-key zero-downtime rotation (`t3-link rotate-key`).
- **Offline cache & durable outbox**: Sleeping spokes (`macbook`) stay readable from SQLite cache and accept idempotent `orchestration.dispatchCommand` sends (`commandId`, returning `{ sequence: 0, queued: true, ... }` for `OrchestrationV2DispatchCommandResult` compatibility), draining automatically on wakeup.
- **Least-privilege per-peer ACLs**: Every `[[peers]]` entry supports `allow_proxy_to` and `allow_exec_to` (`node_id`, `tag:<name>`, or `"*"`). `spoke` nodes (`j3`, `j5`) default to **`[]`** (isolated: a compromise on `j3`/`j5` cannot proxy, exec, or inspect the catalog of `hetz` or `macbook`), while controller roles (`client`, `spoke_client`) default to `["*"]`.
- **Live hot-reload (`SIGHUP` / `t3-link reload`)**: Reloads `hub.toml` peers, rotated keys, ACLs, and `local_t3_token` without dropping active QUIC sessions, and immediately closes sessions for any removed peer.
- **Multi-port bind (`443` ready)**: Set `extra_quic_binds` / `extra_tcp_fallback_binds` in `hub.toml` (e.g. `["116.202.146.123:443"]` with `setcap cap_net_bind_service=+ep ~/.local/bin/t3-link`, or redirect `443 → 4433/4434` via firewall) to survive restrictive hotel/corporate Wi-Fi without breaking existing `:4433`/`:4434` configs.
- **Transitive auto-linking**: Point each `t3 serve` at its local daemon via `T3CODE_CLUSTER_HUB_URL=http://127.0.0.1:4480` in `~/.t3/service.env` to expose every authorized cluster node automatically without manual pairing cards.

## Build

```bash
cargo build --release --manifest-path native/t3-link/Cargo.toml -p t3-link-cli
# Binary: native/t3-link/target/release/t3-link (or $CARGO_TARGET_DIR/release/t3-link)
```

For Android (`apps/android`, JNI wrapper `codes.t3.android.protocol.T3LinkNative`):

```bash
cargo ndk -t arm64-v8a -o apps/android/app/src/main/jniLibs \
  build --release --manifest-path native/t3-link/Cargo.toml -p t3-link-ffi
```

## Cluster setup (`hetz` + `j3` + `j5` + `macbook` + phone)

1. **Initialize hub on `hetz`:**

   ```bash
   t3-link init \
     --dir ~/.t3-link \
     --id hetz \
     --public-host t3.yourdomain.example \
     --quic-bind 0.0.0.0:4433 \
     --tcp-fallback-bind 0.0.0.0:4434 \
     --local-http-bind 127.0.0.1:4480 \
     --cert-alg mldsa65 \
     --hub-auth-alg hybrid-pqc \
     --tags linux,hub \
     --exec-enabled
   ```

   Open UDP `4433` (and TCP `4434`, or `443` if dedicated) in the firewall on `hetz`.

2. **Enroll each machine (writes `0600` configs):**

   ```bash
   t3-link add-node --hub-config ~/.t3-link/hub.toml --id j3 --role spoke --alg psk-blake3 --tags gpu,linux --exec-enabled --out ~/.t3-link/j3.toml
   t3-link add-node --hub-config ~/.t3-link/hub.toml --id j5 --role spoke --alg psk-blake3 --tags gpu,linux --exec-enabled --out ~/.t3-link/j5.toml
   t3-link add-node --hub-config ~/.t3-link/hub.toml --id macbook --role spoke-client --alg hybrid-pqc --tags macos --exec-enabled --out ~/.t3-link/macbook.toml
   t3-link add-node --hub-config ~/.t3-link/hub.toml --id phone --role client --alg psk-blake3 --tags android --out ~/.t3-link/phone.toml --json-out ~/.t3-link/phone.json
   ```

   _(Raw IPs such as `--public-host 116.202.146.123` are supported directly: `t3-link init` automatically includes the IP + `t3-link.local` in cert SANs and sets TLS SNI to `t3-link.local` per RFC 6066 while pinning the exact SHA-256 cert fingerprint. Convert any existing TOML later with `t3-link export-json --config <file.toml>`.)_

   **systemd user unit (`~/.config/systemd/user/t3-link-hub.service` on `hetz`, or `t3-link-node.service` with `node --config ~/.t3-link/node.toml` on `j3`/`j5`):**

   ```ini
   [Unit]
   Description=t3-link PQ QUIC cluster daemon
   After=network-online.target

   [Service]
   Type=simple
   ExecStart=%h/.local/bin/t3-link hub --config %h/.t3-link/hub.toml
   ExecReload=/bin/kill -HUP $MAINPID
   Restart=always
   RestartSec=2

   [Install]
   WantedBy=default.target
   ```

   **macOS desktop:** Place `t3-link` at `~/.local/bin/t3-link` (or inside `T3.app/Contents/Resources/t3-link`) and your config at `~/.t3-link/node.toml`. The Electron desktop app (`DesktopT3Link`) auto-spawns and stops it automatically—no separate LaunchAgent needed unless you want `macbook` reachable as a spoke while the desktop app is closed.
   Set `local_t3_token` on each spoke's TOML (and `hub.toml`) to a local full-access bearer token from `t3 auth session issue` so cross-node `/mcp` calls authenticate automatically on loopback. Copy each `.toml` to its device over a secure channel (`chmod 600`), then shred the temporary copy on `hetz`.

3. **Run services:**
   - Hub (`hetz`): `t3-link hub --config ~/.t3-link/hub.toml`
   - Spokes (`j3`, `j5`, `macbook`): `t3-link node --config ~/.t3-link/<id>.toml`
   - In `~/.t3/service.env` on each host:
     ```env
     T3CODE_LAN=false
     T3CODE_TELEMETRY_ENABLED=false
     T3CODE_CLUSTER_HUB_URL=http://127.0.0.1:4480
     ```
   - Point Electron desktop & CLI at `http://127.0.0.1:4480` (default node `hetz`, or `/nodes/<id>` for any spoke; `macbook` short-circuits `/nodes/macbook/*` directly to `127.0.0.1:3773`).

   A desktop with Local environment turned off can still accept commands through its independent
   T3 Link agent. For an install from a T3 thread, use `t3_node_exec` with the machine's node ID or
   environment ID. If the hub refuses a command because the node is asleep, the caller's server
   saves a wake notice. It checks for recent heartbeats and command access a minute apart to
   filter out brief wakes. A timeout on a known node can trigger a notice while its last heartbeat
   still looks fresh. Other lost results require evidence of a disconnect. Verify what ran before
   retrying. The notice never queues a command.
   Shell invocations of `t3-link exec` have no calling thread to notify. Calls to hosted sessions
   wait for the remote T3 server to answer. Both kinds of notice survive a caller restart.

4. **Verify & remote-exec by capability:**

   ```bash
   t3-link status
   t3-link exec --target tag:gpu -- nvidia-smi
   t3-link exec --target tag:macos -- sw_vers
   ```

5. **Zero-downtime key / algorithm rotation & ACL reload:**
   ```bash
   t3-link rotate-key --hub-config ~/.t3-link/hub.toml --id j3 --alg hybrid-pqc
   t3-link reload   # or: systemctl --user reload t3-link-hub
   # Update j3.toml `local_key`, restart j3, then prune old key and reload again:
   # t3-link rotate-key --hub-config ~/.t3-link/hub.toml --id j3 --alg hybrid-pqc --prune-previous
   # t3-link reload
   ```
   _(To let `j3` reach `j5` without exposing `hetz` or `macbook`, set `allow_proxy_to = ["j5"]` in `j3`'s `[[peers]]` block in `hub.toml` and run `t3-link reload`.)_

## Phase 0: Disabling T3 Connect on live hosts

Run **after** `t3-link` (or Tailscale Serve) is verified working so you don't drop your own remote session:

```bash
t3 connect unlink
t3 connect logout
```

Fork builds from `.github/workflows/fork-release.yml` no longer bake production `relay.t3.codes` / Clerk identifiers by default, and telemetry defaults to off (`T3CODE_TELEMETRY_ENABLED=false`).

## Encrypted backups & `hetz` failover

`scripts/t3-backup.sh` uses `restic` (symmetric AES-256 / Poly1305 — zero ECC) to back up `statev2.sqlite` (via atomic `zfs snapshot` when `T3_ZFS_DATASET` is set, or `sqlite3 .backup` on XFS/ext4), `t3-link` hub state/keys, `settings.json`, `secrets/`, `attachments/`, `~/.claude/projects`, `~/.codex/sessions`, `providers/antigravity`, `~/.gemini`, `claude-proxy`, `codex-proxy`, and `cliproxyapi` config.

1. Store your `restic` passphrase + S3 credentials (Backblaze B2 / Cloudflare R2 / AWS S3 — use a vendor separate from Hetzner) in `~/.config/t3-backup.env` (`0600`) **and** in your password manager.
2. Initialize and run:
   ```bash
   source ~/.config/t3-backup.env
   scripts/t3-backup.sh init
   scripts/t3-backup.sh backup
   scripts/t3-backup.sh verify
   ```
3. Run hourly or nightly via a `systemd --user` timer on `hetz`, `j3`, and `j5`.
4. **If `hetz` permanently fails:**
   - Provision a new server (or promote `j3`), run `scripts/t3-backup.sh restore /tmp/restore`.
   - Restore `statev2.sqlite`, `secrets/`, `settings.json`, `environment-id`, `attachments/`, and `~/.t3-link/` first (~15 s), start `t3 serve` and `t3-link hub`.
   - Update DNS for `t3.yourdomain.example` (60 s TTL) to the new IP. Every surviving spoke and client automatically reconnects with zero re-linking or re-pairing.
   - Restore `~/.claude/projects`, `~/.codex/sessions`, and `providers/antigravity` in the background for native session resume.
