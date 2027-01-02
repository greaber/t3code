# T3 Code for Android (Native)

Local-first native Android client (Kotlin, Jetpack Compose, Room SQLite, OkHttp) that caches conversations and syncs over direct and Tailscale connections.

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

## Drafts, delivery and updates

Each conversation keeps its unsent text, cursor position, dispatch mode and unfinished answers while you switch threads or servers. **New Thread** also keeps its text and choices when you close it. Drafts stay in memory and can be lost when Android closes the app. Tap the conversation title to sync again.

The phone saves submitted text messages and question answers and retries interrupted sends. Use **Cancel message** or **Cancel answer** until delivery starts. Before sending an answer, the phone checks that the same question is still open. If the question closed or changed, you can copy or discard your answer. **Stop retrying on this phone** stops local retries once delivery has started. The server or relay may already have the message. Check the conversation before sending it again.

During a run, **Steer** sends instructions to that run. **Queue** saves a follow-up. If steering is unavailable, the composer switches to **Queue**. **Stop run** interrupts the displayed run. A queued follow-up can start next. If another client paused the queue, choose **Resume queue** to continue or **Cancel message** to drop a follow-up. Sending another message also resumes the queue.

Home follows the desktop sidebar’s default order. **Needs you** comes first, with threads that have a suggested message, ask you something or wait for your answer. Open one to send, edit or dismiss the suggestion above the message box, then choose **Next** for the following thread. **Pinned** keeps your pin order. **Inbox** shows returning threads first. Expand **Working** for ongoing runs and threads that wait for something, **Snoozed** for reminders and **Settled** for finished conversations. Long-press a parent and choose **Child threads** to find delegated work, including older tasks omitted from the list.

Each card says what its agent asks you, waits for and recommends as a follow-up. Tap the ✕ on a question or follow-up to take it off the card. **Ready to settle** means the work is done and nothing is left to add. A thread that waits longer than its agent expected returns to **Inbox**, marked as overdue. **New** means something happened since you last opened the thread. A bold title means the same, or that the thread needs something from you.

Swipe left across a conversation until you see **Release to settle**, or choose **Settle** from the thread menu. Start away from the screen edge to avoid Android’s Back gesture. Once the server confirms, you return to Home. Tap **Undo** to restore the thread, including its position, pin or active snooze. Later, you can still find it under **Settled** and choose **Move to Inbox**.

**New Thread** shows five projects first on the selected server, starting with pinned projects and then the ones with the most recent thread activity. The first is selected by default. Tap **All projects** to see the rest.

Tap a link in a message to open a web page, a file on the server or another thread. Swipe sideways on a wide table to see the rest of it.

Messages go to the current thread’s agent. For suggestions from a watcher, **Discuss with watcher** opens the watcher’s thread and quotes the suggestion in a new draft if the message box is empty. Sent and dismissed suggestions remain in the conversation with their original choices.

Open **Attention** to find questions and approvals, including those from child agents. With agent notifications enabled, questions and approvals alert you immediately. A thread that finishes working alerts you after five seconds if it stays idle. The alert says what its card says, such as the agent’s question. A thread that only waits for something stays quiet until it has something for you or the wait takes longer than its agent expected. For a secret request, tap **Enter secret** and review who can use it before choosing **Save securely** or **Decline**. Values go directly to the connected server and stay out of chat and offline drafts. Use the web or desktop app for machine links.

Choose an audio-capable Codex model, then tap **Record audio** in a new or existing thread. Stop and play back the clip or discard it before sending. Sent audio stays attached to the conversation. Unsent audio stays in memory while you visit Files or Diff. Leaving the thread, dismissing the new-thread sheet or closing the app can discard it.

When you open the app, it checks GitHub for updates. After a successful check it waits one hour before checking again in the same session. If the check failed it can retry after five minutes. A dot on the settings icon marks a new release. Open **Servers & settings → App Updates** to install it, check immediately or turn off automatic checks.

If you close the installer, T3 can reuse the saved download when you try again. It checks the file against the release checksum first. Android still runs its usual installation checks.

## Pairing a Server

### Recommended: `t3-link` Mesh (PQ QUIC)

1. Mint a single-use, 5-minute invite on the hub with `t3-link pair-invite --id phone` (renders a short `t3code://link-pair?...` link small enough for a standard QR code).
2. Scan the QR code with Android's camera (opens T3 Code directly) or paste the link into **Servers & Sync → t3-link Mesh (PQ QUIC)** and tap **Pair & Connect**. _(Importing/pasting `phone.json` directly is also supported.)_
3. The app redeems and burns the one-time code over cert-pinned PQ QUIC, stores its freshly minted key privately, auto-discovers every authorized cluster host as a stable `t3link://<node_id>` entry, and migrates QUIC sockets seamlessly across Wi-Fi ↔ cellular handoffs.

### Direct / Tailscale pairing

1. On your T3 Code host (e.g. `hetz` or your Mac), mint a pairing URL or token:
   ```bash
   t3 pair
   ```
2. Open **Servers & Sync** (gear icon) in T3 Code on Android and paste either the full pairing URL (`https://<host>:<port>/?token=...`) or the server URL and token separately.
3. Enable **Live background sync** to keep connections open while Android permits it. Android can limit [foreground service time](https://developer.android.com/develop/background-work/services/fgs/timeout). Periodic checks continue when the service stops or is off, subject to network and battery constraints.

Pull down on Home or choose **Sync now** in the quick switcher to check the thread list. The list stays readable while each server responds. If a server fails to confirm the refresh, tap **Retry**. Open **Archived** to fetch archived threads. Recent conversations download separately in the background.
