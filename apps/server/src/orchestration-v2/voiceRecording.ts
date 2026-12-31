import type { ChatAttachment } from "@t3tools/contracts";

// Android uses recording.wav and the web composer adds a timestamp.
export function isVoiceRecording(attachment: ChatAttachment) {
  return (
    attachment.type === "file" &&
    attachment.mimeType === "audio/wav" &&
    /^recording(?:-\d+)?\.wav$/.test(attachment.name)
  );
}
