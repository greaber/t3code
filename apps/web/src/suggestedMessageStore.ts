import type { MessageId } from "@t3tools/contracts";
import { create } from "zustand";

export interface SuggestedMessageActivity {
  /** The user's edit; null while the suggestion reads as written. */
  readonly draft: string | null;
  readonly sending: boolean;
  /** What this client sent, shown until the server's own record arrives. */
  readonly sentText: string | null;
  readonly error: string | null;
}

const IDLE: SuggestedMessageActivity = {
  draft: null,
  sending: false,
  sentText: null,
  error: null,
};

interface SuggestedMessageStore {
  readonly byId: Readonly<Record<MessageId, SuggestedMessageActivity>>;
}

/** Outside the card, which unmounts when it scrolls away or another thread opens. */
const useSuggestedMessageStore = create<SuggestedMessageStore>()(() => ({ byId: {} }));

export function useSuggestedMessageActivity(id: MessageId): SuggestedMessageActivity {
  return useSuggestedMessageStore((state) => state.byId[id] ?? IDLE);
}

export function readSuggestedMessageActivity(id: MessageId): SuggestedMessageActivity {
  return useSuggestedMessageStore.getState().byId[id] ?? IDLE;
}

export function updateSuggestedMessageActivity(
  id: MessageId,
  update: Partial<SuggestedMessageActivity>,
): void {
  useSuggestedMessageStore.setState((state) => ({
    byId: { ...state.byId, [id]: { ...(state.byId[id] ?? IDLE), ...update } },
  }));
}
