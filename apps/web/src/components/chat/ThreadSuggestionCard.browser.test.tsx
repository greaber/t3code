import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { readThreadShell } from "../../state/entities";
import { SuggestionHistoryRow } from "./ThreadSuggestionCard";

const navigate = vi.hoisted(() => vi.fn());
const loadFamily = vi.hoisted(() => vi.fn());
const hidden = vi.hoisted(() => new Set<string>());
vi.mock("../../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => loadFamily }));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: () => navigate,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: vi.fn(),
  useHiddenThreadKeys: () => hidden,
  useAnyEnvironmentHiding: () => hidden.size > 0,
}));

const source = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("working"));
const watcher = scopeThreadRef(source.environmentId, ThreadId.make("overview"));
const history = {
  outcome: "dismissed",
  suggestion: {
    id: "card",
    headline: "Pause?",
    reason: "Usage is high.",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    watcherThreadId: watcher.threadId,
    drafts: [{ label: "Stop", text: "Stop work now." }],
  },
} as const;

it("shows saved advice without a discussion action on read-only timelines", async () => {
  await using screen = await render(<SuggestionHistoryRow threadRef={null} history={history} />);
  await expect.element(screen.getByText("Usage is high.")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Discuss with watcher" }))
    .not.toBeInTheDocument();
});

it("only drafts for an available watcher and keeps an existing draft", async () => {
  using _cleanup = {
    [Symbol.dispose]() {
      useComposerDraftStore.getState().clearComposerContent(watcher);
      vi.resetAllMocks();
      hidden.clear();
    },
  };
  const shell = vi.mocked(readThreadShell, { partial: true });
  shell.mockReturnValue(null);
  loadFamily.mockResolvedValue({ _tag: "Success", value: { threads: [] } });
  await using screen = await render(<SuggestionHistoryRow threadRef={source} history={history} />);
  const discuss = screen.getByRole("button", { name: "Discuss with watcher" });
  const store = useComposerDraftStore.getState();
  await userEvent.click(discuss);
  expect(navigate).not.toHaveBeenCalled();
  expect(store.getComposerDraft(watcher)?.prompt).toBeFalsy();
  shell.mockReturnValueOnce({
    id: watcher.threadId,
    archivedAt: null,
    handoff: {
      state: "departed",
      handoffId: "move",
      environmentId: EnvironmentId.make("elsewhere"),
      threadId: ThreadId.make("moved"),
      label: "Elsewhere",
    },
  });
  await userEvent.click(discuss);
  expect(navigate).not.toHaveBeenCalled();
  expect(store.getComposerDraft(watcher)?.prompt).toBeFalsy();
  hidden.add(threadKey(watcher));
  shell.mockReturnValue({ id: watcher.threadId, archivedAt: null });
  await userEvent.click(discuss);
  expect(navigate).not.toHaveBeenCalled();
  expect(store.getComposerDraft(watcher)?.prompt).toBeFalsy();
  hidden.clear();
  shell.mockReturnValue(null);
  loadFamily.mockResolvedValue({
    _tag: "Success",
    value: { threads: [{ id: watcher.threadId, archivedAt: null, deletedAt: null }] },
  });
  await userEvent.click(discuss);
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(loadFamily).toHaveBeenCalledWith({
    environmentId: watcher.environmentId,
    input: { threadId: watcher.threadId },
  });
  const draft = store.getComposerDraft(watcher);
  expect(draft?.prompt).toContain("> Usage is high.");
  expect(draft?.prompt).not.toContain("Stop work now.");
  expect(draft?.threadContexts).toMatchObject([{ threadId: source.threadId }]);
  store.setPrompt(watcher, "An existing thought");
  shell.mockReturnValueOnce({ id: watcher.threadId, archivedAt: null });
  await userEvent.click(discuss);
  expect(navigate).toHaveBeenCalledTimes(2);
  expect(store.getComposerDraft(watcher)?.prompt).toContain("An existing thought");
});
