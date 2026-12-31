import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { decodeSpeechWav, SPEECH_WAV_HEADER_BYTES } from "@t3tools/shared/speech";
import {
  CommandId,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type ChatAttachment,
  type OrchestrationV2ConversationMessage,
  type ServerSettingsError,
  type SpeechCustomWords,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { isVoiceRecording } from "./voiceRecording.ts";

export class RecordingTranscription extends Context.Service<
  RecordingTranscription,
  {
    readonly execute: (
      threadId: ThreadId,
      itemId: TurnItemId,
      requestId: CommandId,
      message?: OrchestrationV2ConversationMessage,
    ) => Effect.Effect<
      ReadonlyMap<string, string>,
      | OrchestratorV2Error
      | ServerSettingsError
      | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
    >;
  }
>()("t3/orchestration-v2/RecordingTranscription") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const speech = yield* SpeechService.SpeechService;

  const readRecording = Effect.fnUntraced(function* (path: string) {
    const file = yield* fileSystem.open(path);
    const size = Number((yield* file.stat).size);
    // Recorder WAVs use two bytes per sample, the speech service uses four.
    if (
      size <= SPEECH_WAV_HEADER_BYTES ||
      size > SPEECH_WAV_HEADER_BYTES + SpeechService.MAX_SPEECH_BYTES / 2
    )
      return;
    const bytes = new Uint8Array(size);
    for (let offset = 0; offset < size;) {
      const read = yield* file.read(bytes.subarray(offset));
      if (read === 0) return;
      offset += read;
    }
    return decodeSpeechWav(bytes);
  }, Effect.scoped);

  const transcribe = Effect.fn("RecordingTranscription.transcribe")(
    function* (attachment: ChatAttachment, speechCustomWords: SpeechCustomWords) {
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      if (path === null) return "";
      const samples = yield* readRecording(path);
      if (!samples) return "";
      return (yield* speech
        .transcribe(
          new Uint8Array(samples.buffer),
          {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechCustomWords,
          },
          "background",
        )
        .pipe(
          Effect.retry({
            while: (error) => error._tag === "SpeechBusyError",
            schedule: Schedule.spaced("1 second"),
          }),
        )).trim();
    },
    Effect.orElseSucceed(() => ""),
  );

  const transcribeRecordings = Effect.fn("RecordingTranscription.transcribeRecordings")(function* (
    attachments: ReadonlyArray<ChatAttachment>,
    words: SpeechCustomWords,
    transcripts: Map<string, string>,
  ) {
    for (const attachment of attachments) {
      if (!isVoiceRecording(attachment) || transcripts.has(attachment.id)) continue;
      const text = yield* transcribe(attachment, words);
      if (text) transcripts.set(attachment.id, text);
    }
  }, Effect.timeoutOption("45 seconds"));

  const execute = Effect.fn("RecordingTranscription.execute")(function* (
    threadId: ThreadId,
    itemId: TurnItemId,
    requestId: CommandId,
    message?: OrchestrationV2ConversationMessage,
  ) {
    const transcripts = new Map<string, string>();
    const { item } = yield* threads.getTurnItem({ threadId, itemId });
    // A queued first message can be titled before its turn exists.
    const turn = item?.type === "user_message" ? item : undefined;
    const source = turn ?? message;
    if (source?.createdBy !== "user" || !source.attachments.some(isVoiceRecording))
      return transcripts;
    for (const { attachmentId, text } of turn?.recordingTranscripts ?? []) {
      transcripts.set(attachmentId, text);
    }
    if (source.attachments.every((file) => !isVoiceRecording(file) || transcripts.has(file.id)))
      return transcripts;
    const before = transcripts.size;
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    if (thread.deletedAt !== null) return transcripts;
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      thread.projectId,
    );
    yield* transcribeRecordings(source.attachments, settings.speechProjectCustomWords, transcripts);
    if (turn && transcripts.size > before) {
      yield* threads.dispatch({
        type: "recording.transcribed",
        commandId: CommandId.make(`${requestId}:recording:${itemId}`),
        threadId,
        itemId,
        transcripts: Array.from(transcripts, ([attachmentId, text]) => ({ attachmentId, text })),
      });
    }
    return transcripts;
  });
  return RecordingTranscription.of({ execute });
});

export const layer = Layer.effect(RecordingTranscription, make);
