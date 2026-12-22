import { useAtomMount, useAtomSet } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { use, useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useUiStateStore } from "../../uiStateStore";
import { readEnvironmentMarksWorkingUnread } from "../../state/entities";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { HiddenThreadContext, SidePaneShownContext } from "./backgroundThread";

const isDocumentViewed = () => {
  const activity = getDocumentActivity();
  return activity.visible && activity.focused;
};

const documentViewedAtom = Atom.make((get) => {
  get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isDocumentViewed())));
  return isDocumentViewed();
}).pipe(Atom.withLabel("document-viewed"));

const threadVisits = createThreadVisitTracker({
  threadShellAtom: environmentThreadShells.threadShellAtom,
  sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
  visit: threadEnvironment.visit,
  markLocalVisit: (ref, visitedAt) =>
    useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
  viewingAtom: documentViewedAtom,
  recordsVisitTime: readEnvironmentMarksWorkingUnread,
  // A reload brings back the thread and its open side chat before the user touches the page.
  isRestored: () => navigator.userActivation?.hasBeenActive === false,
});

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: {
  readonly threadRef: ScopedThreadRef;
  /** A maximized side panel has taken the chat's place. */
  readonly covered: boolean;
}) {
  const underModal = use(HiddenThreadContext);
  const paneShown = use(SidePaneShownContext);
  const shown = !props.covered && !underModal && paneShown;
  const setShown = useAtomSet(threadVisits.shownAtom(props.threadRef));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the tracker, which runs outside React, whether the thread is covered or its pane is closed
  useEffect(() => setShown(shown), [setShown, shown]);
  useAtomMount(threadVisits.trackerAtom(props.threadRef));
  useThreadHtmlPreviewTheme(props.threadRef);
  return null;
}
