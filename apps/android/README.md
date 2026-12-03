# T3 Code for Android (Native)

Local-first native Android client (Kotlin, Jetpack Compose, Room SQLite, OkHttp) built for instant launch, zero-lag conversation switching, and continuous background sync over direct / Tailscale connections.

## Build & Install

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

1. On your T3 Code host (e.g. `hetz` or your Mac), mint a pairing URL or token:
   ```bash
   t3 pair
   ```
2. Open **Servers & Sync** (gear icon) in T3 Code on Android and paste either the full pairing URL (`https://<host>:<port>/?token=...`) or the server URL and token separately.
3. Keep **Always-on background sync** enabled (and allow Unrestricted battery) for 0ms catch-up and instant local notifications without Firebase or T3 Cloud.
