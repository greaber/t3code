import type { OrchestrationV2SuggestedMessage } from "@t3tools/contracts";
import { resolveComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { SUGGESTED_MESSAGE_MAX_LENGTH } from "@t3tools/shared/suggestedMessages";

export type SuggestedMessageProblem =
  | "writing"
  | "incomplete"
  | "unknown-environment"
  | "disconnected"
  | "not-permitted"
  | "unsupported"
  | "missing"
  | NonNullable<OrchestrationV2SuggestedMessage["blocked"]>;

/** Why this client cannot send the suggestion; null while it can, or is still finding out. */
export function suggestedMessageProblem(input: {
  readonly block: "writing" | "incomplete" | "complete";
  readonly environment: {
    readonly saved: boolean;
    readonly connected: boolean;
    readonly denied: boolean;
    /** Null until the environment has sent its configuration. */
    readonly supported: boolean | null;
  };
  /** Undefined until the environment has answered. */
  readonly state: OrchestrationV2SuggestedMessage | null | undefined;
}): SuggestedMessageProblem | null {
  const { environment } = input;
  if (input.block !== "complete") return input.block;
  if (!environment.saved) return "unknown-environment";
  if (!environment.connected) return "disconnected";
  if (environment.denied) return "not-permitted";
  if (environment.supported === false) return "unsupported";
  if (input.state === null) return "missing";
  return input.state?.blocked ?? null;
}

/** The composer's own choice for the thread: steer or queue while it works, otherwise start. */
export function suggestedMessageDispatchMode(input: {
  readonly delivery: OrchestrationV2SuggestedMessage["delivery"];
  readonly followUpBehavior: "queue" | "steer";
  readonly text: string;
}) {
  return resolveComposerDispatchMode({
    running: input.delivery !== "start",
    alternateModifier: false,
    activeTurnDefault: input.followUpBehavior,
    // The server queues a command it is asked to steer.
    canSteer: input.delivery === "steer" && !isSlashCommand({ text: input.text, attachments: [] }),
  });
}

export function suggestedMessageTextProblem(text: string): "empty" | "too-long" | null {
  const trimmed = text.trim();
  if (trimmed === "") return "empty";
  return trimmed.length > SUGGESTED_MESSAGE_MAX_LENGTH ? "too-long" : null;
}
