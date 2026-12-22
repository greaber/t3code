import type {
  OrchestrationV2SendSuggestedMessageResult,
  OrchestrationV2SuggestedMessage,
} from "@t3tools/contracts";
import { create } from "zustand";

export interface SuggestedMessageActivity {
  /** The user's edit; null while the suggestion reads as written. */
  readonly draft: string | null;
  readonly sending: boolean;
  /** This client's own answer, until the next read has it. */
  readonly sent: OrchestrationV2SuggestedMessage["sent"];
  readonly refused:
    | Extract<OrchestrationV2SendSuggestedMessageResult, { refused: unknown }>["refused"]
    | null;
  /** When a send ended without an answer. Any later read settles whether it arrived. */
  readonly unconfirmedAt: number | null;
}

const IDLE: SuggestedMessageActivity = {
  draft: null,
  sending: false,
  sent: null,
  refused: null,
  unconfirmedAt: null,
};

/** Outside the card, which unmounts when it scrolls away or another thread opens. */
const useSuggestedMessageStore = create<{
  readonly byKey: Readonly<Record<string, SuggestedMessageActivity>>;
}>()(() => ({ byKey: {} }));

export function useSuggestedMessageActivity(key: string): SuggestedMessageActivity {
  return useSuggestedMessageStore((state) => state.byKey[key] ?? IDLE);
}

export function readSuggestedMessageActivity(key: string): SuggestedMessageActivity {
  return useSuggestedMessageStore.getState().byKey[key] ?? IDLE;
}

export function updateSuggestedMessageActivity(
  key: string,
  update: Partial<SuggestedMessageActivity>,
): void {
  useSuggestedMessageStore.setState((state) => ({
    byKey: { ...state.byKey, [key]: { ...(state.byKey[key] ?? IDLE), ...update } },
  }));
}
