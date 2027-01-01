import type { ProviderApprovalDecision } from "@t3tools/contracts";

/** What an agent reads in place of answers once the user closed its question. */
export function unansweredQuestionNotice(decision: ProviderApprovalDecision): string {
  return decision === "decline"
    ? "The user sent you a message instead of answering. They chose none of the options and approved nothing. Respond to their message before anything else, and ask again only if you still need an answer. If you can't see the message yet, end your turn to receive it."
    : "The user closed this without answering. They chose none of the options and approved nothing. Don't ask the same thing again right away. Go on with work that doesn't depend on the answer. If none is left, say what you still need and end your turn.";
}
