import { pickThread } from "@t3tools/client-runtime/state/thread-visits";

import type { AppRouter } from "../router";
import { resolveThreadRouteTarget } from "../threadRoutes";

let restored = false;

/**
 * True until the user presses something or the app moves to another page, so a thread shown now came
 * back with the page. `navigator.userActivation` cannot tell: scripts that Electron or a debugger
 * runs in the page set it without any input.
 */
export const isPageRestored = () => restored;

/**
 * Follows which threads the user chooses. A navigation to the page already shown, such as clicking
 * the open thread's row, a link to it, or its notification, does not remount the thread view. A
 * citation link leaves its hash in the address, so only the path tells.
 */
export function startThreadPicks(router: AppRouter): () => void {
  const touch = () => {
    restored = false;
  };
  restored = true;
  window.addEventListener("pointerdown", touch, true);
  window.addEventListener("keydown", touch, true);
  const unsubscribe = router.subscribe("onBeforeLoad", ({ fromLocation, pathChanged }) => {
    // Startup loads its page more than once, with no page to come from.
    if (!fromLocation) return;
    touch();
    if (pathChanged) return;
    const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    if (target?.kind === "server") pickThread(target.threadRef);
  });
  return () => {
    unsubscribe();
    window.removeEventListener("pointerdown", touch, true);
    window.removeEventListener("keydown", touch, true);
  };
}
