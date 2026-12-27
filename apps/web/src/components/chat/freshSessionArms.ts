import { setFreshSessionArm, useComposerDraftStore } from "../../composerDraftStore";

export function armFreshSession(threadKey: string): void {
  setFreshSessionArm(threadKey, Date.now());
}

/** With `arm`, clears only that arm, so a send never consumes one made while it was in flight. */
export function disarmFreshSession(threadKey: string, arm?: number): void {
  if (arm !== undefined && readFreshSessionArm(threadKey) !== arm) return;
  setFreshSessionArm(threadKey, undefined);
}

export function readFreshSessionArm(threadKey: string): number | undefined {
  return useComposerDraftStore.getState().draftsByThreadKey[threadKey]?.freshSessionArm;
}

export function useFreshSessionArmed(threadKey: string): boolean {
  return useComposerDraftStore(
    (state) => state.draftsByThreadKey[threadKey]?.freshSessionArm !== undefined,
  );
}
