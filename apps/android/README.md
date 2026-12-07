# T3 Code for Android (Native)

Local-first native Android client (Kotlin, Jetpack Compose, Room SQLite, OkHttp) built for instant launch, zero-lag conversation switching, and continuous background sync over direct / Tailscale connections.

## Build & Install

To bundle the embedded Rust `t3-link` post-quantum QUIC transport (`libt3_link_ffi.so`):

```bash
cargo ndk -t arm64-v8a -o apps/android/app/src/main/jniLibs \
  build --locked --release --manifest-path native/t3-link/Cargo.toml -p t3-link-ffi
```

Then build and install the APK (or push an `android-v<version>` tag to trigger `.github/workflows/fork-android-apk.yml`):

```bash
cd apps/android
./gradlew :app:testDebugUnitTest :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

On macOS with Android Studio installed, pass its bundled JDK if `java` is not on `PATH`:

```bash
JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
  ./gradlew :app:testDebugUnitTest :app:assembleDebug
```

## Pairing a Server

### Recommended: `t3-link` Mesh (PQ QUIC)

1. Mint a single-use, 5-minute invite on the hub with `t3-link pair-invite --id phone` (renders a short `t3code://link-pair?...` link small enough for a standard QR code).
2. Scan the QR code with Android's camera (opens T3 Code directly) or paste the link into **Servers & Sync → t3-link Mesh (PQ QUIC)** and tap **Pair & Connect**. *(Importing/pasting `phone.json` directly is also supported.)*
3. The app redeems and burns the one-time code over cert-pinned PQ QUIC, stores its freshly minted key privately, auto-discovers every authorized cluster host as a stable `t3link://<node_id>` entry, and migrates QUIC sockets seamlessly across Wi-Fi ↔ cellular handoffs.

### Direct / Tailscale pairing

1. On your T3 Code host (e.g. `hetz` or your Mac), mint a pairing URL or token:
   ```bash
   t3 pair
   ```
2. Open **Servers & Sync** (gear icon) in T3 Code on Android and paste either the full pairing URL (`https://<host>:<port>/?token=...`) or the server URL and token separately.
3. Keep **Always-on background sync** enabled (and allow Unrestricted battery) for 0ms catch-up and instant local notifications without Firebase or T3 Cloud.
