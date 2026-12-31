# Voice input

Dictate into the composer, citation comments, diff/file annotations, PR comments, and desktop browser annotations. Transcripts land in your draft for review—nothing is sent to an agent until you submit.

## Send a recording to a model

On desktop or web, turn on **Settings → Voice → Raw audio** on each device where you want it. Choose a model that accepts audio, such as GPT-6.3 Astra. Use **Record audio** or the dictation shortcut to record, then select the checkmark to attach a WAV file. You can listen to it, remove it or type more before sending. Press **Esc** to discard a recording or **Send** to finish and submit it immediately.

Finishing uploads the recording to the thread’s environment. Sending shares it with the model and saves it in the conversation. If a different model is still working, your audio waits for the next turn.

**Raw audio** controls the microphone. Turning it off cancels an active raw recording and restores dictation. Other models and text fields keep using your dictation settings. An existing WAV file you attach yourself goes to a supported model as audio even when the switch is off.

In the Android app installed from this fork’s releases, use the microphone in a new or existing thread with an audio-capable model. Allow microphone access when prompted, stop recording and send the clip with or without text.

Select **Transcript** under a sent recording to read what the [local transcription model](#set-up-a-local-transcription-model) on the thread’s environment heard. The transcript appears when it’s ready and stays with the recording. Your chat model gets the original audio without waiting for transcription. If your first message includes a recording, T3 Code also sends its transcript to the usual [title model](./text-generation.md), including any fallback, to help name the thread.

T3 Code recognizes recordings by their WAV format and filename (`recording.wav` or `recording-<timestamp>.wav`). This includes files you attach with the same format and name. If local transcription is unavailable, T3 Code uses the text and attachment details it has. You can regenerate the title after setting up a local model.

## Choose where dictation audio goes

- **Web and desktop**: For dictation, choose a destination in **Settings → Voice → Transcribe with**:
  - **On this Mac (Apple Speech)** (macOS 26+ desktop): Transcribes locally on your Mac (silence filtering and filler removal unavailable; dictionary applies only with cleanup enabled).
  - **A connected environment**: Sends audio over your authenticated connection to transcribe locally on that host and discards the audio. Never silently fails over to another host.
  - **Cloud providers (OpenAI, Grok Voice Transcribe, OpenRouter)**: Configure an API key (or [secret reference](./secrets.md)) on an environment to forward recordings to that provider. OpenRouter lets each user pick a model from its live STT catalog and requests zero data retention.
- **Mobile app from the App Store or Google Play**: Transcribes on-device by default (iOS 26+ or Android 12+ with compatible Google speech services; first use may download a speech model, then works offline). To transcribe on a paired environment or cloud provider instead, configure **Settings → Voice → Transcribe on**. Keep T3 Code open while dictating on Android.

## Set up a local transcription model

In **Settings → Voice → Transcription**, filter by language, download a model, and select **Use model** (reuses matching files from Handy or the Hugging Face cache, or link an existing file via **Use existing**—Core ML/ONNX/MLX builds aren't supported).

- **Advanced**: Configure GPU/CPU (**Auto** falls back to CPU once on GPU error), idle unload timeout, and **Streaming transcription** (disable if live preview lags).

## Dictate and shortcuts

- Press the microphone button or `mod+shift+d` to start/stop (`Esc` discards; max recording length: **5 minutes**).
- Configure tap vs. hold behavior in **Settings → Voice → Dictation shortcut** (**Auto**, **Hold**, or **Toggle**), or remap the chord in [Keybindings](./keybindings.md).
- Pressing **Send** (or Save/Comment/Submit) while recording finishes transcription and submits automatically.

## Improve recognition and cleanup

- **Language & translation**: Pick a language or **Auto** (plus **Translate to English** where supported).
- **Personal & project dictionaries**: Add custom terms and common misspelling aliases in **Settings → Voice** (device-level) or scoped to a project/environment (up to 100 combined entries; project entries take priority).
- **Silence filtering & filler removal**: Skip silence (on by default) and strip hesitation words.
- **Transcript cleanup** (off by default): Sends the finished transcript and surrounding draft text (never audio) to your [text generation model](./text-generation.md) (or a dedicated **Cleanup model**) to fix punctuation, numbers, and spoken self-corrections (optionally using a custom **Correction cue** like "scratch that"). Press **Skip** during cleanup to insert raw text.

## Microphones and testing

- **Microphone priority**: Rank built-in, wired, Bluetooth, and CarPlay (iOS) devices in **Settings → Voice**—T3 Code uses the first connected device in the list.
- **Test**: Use **Test microphone** (local 10-second loopback, no transcription) to verify input, and **Test model** to preview raw transcription without cleanup.
- Browser recording requires **HTTPS** or `localhost`—for plain-HTTP remote servers, use the desktop app.
