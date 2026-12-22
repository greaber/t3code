import { RegistryContext } from "@effect/atom-react";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2SuggestedMessage,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { SuggestedMessageCard } from "./SuggestedMessageCard";

const environmentId = EnvironmentId.make("environment");

const state = vi.hoisted(() => ({
  reply: null as unknown,
  startTurn: null as unknown as (input: unknown) => Promise<unknown>,
}));
vi.mock(import("~/state/entities"), () => ({
  useThreadShell: () => null,
  useServerConfigs: (() => new Map([["environment", { suggestedMessages: true }]])) as never,
}));
vi.mock(import("~/state/environments"), () => ({
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironmentIdentities: () => [{ environmentId, label: "Here" }],
  useConnectedEnvironmentIds: () => [environmentId],
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
}));
vi.mock(import("~/state/threads"), () => ({ threadEnvironment: { startTurn: {} } as never }));
vi.mock(import("~/state/orchestration"), () => ({
  orchestrationEnvironment: { suggestedMessage: () => state.reply } as never,
}));
vi.mock(import("~/state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => (input: unknown) => state.startTurn(input)) as never,
}));
vi.mock(import("../ThreadContextChip"), () => ({
  ThreadContextChip: ({ record }) => <span>{record.title}</span>,
}));

const unsent: OrchestrationV2SuggestedMessage = {
  title: "Fix the build",
  blocked: null,
  delivery: "start",
  commandId: CommandId.make("command:0"),
  sent: null,
};

/** Each test sends its own suggestion: what a card remembers outlives the card. */
function setup(source: string) {
  const reply = Atom.make<AsyncResult.AsyncResult<OrchestrationV2SuggestedMessage | null, string>>(
    AsyncResult.success(unsent),
  );
  state.reply = reply;
  const startTurn = vi.fn((_input: unknown) => Promise.resolve(AsyncResult.success({})));
  state.startTurn = startTurn as never;
  const registry = AtomRegistry.make();
  const card = (
    <RegistryContext value={registry}>
      <SuggestedMessageCard
        message={{
          target: { environmentId, threadId: ThreadId.make("target") },
          label: "Unblock it",
          text: "Use the retry helper.",
          hiddenCharacters: 0,
        }}
        sourceMessageId={MessageId.make(source)}
        block="complete"
      />
    </RegistryContext>
  );
  return { reply, registry, startTurn, card, [Symbol.dispose]: () => registry.dispose() };
}

it("sends once for two presses, under the server's command id", async () => {
  using test = setup("double-press");
  let finish = (_result: AsyncResult.AsyncResult<object>) => {};
  test.startTurn.mockImplementation(() => new Promise((resolve) => (finish = resolve as never)));
  await using screen = await render(test.card);
  const send = screen.getByRole("button", { name: "Send to Fix the build" });
  await expect.element(send).toBeEnabled();
  await act(() => {
    const button = send.element() as HTMLButtonElement;
    button.click();
    button.click();
  });
  await expect.element(send).toBeDisabled();
  await act(() => finish(AsyncResult.success({})));
  await expect.element(screen.getByText("Sent", { exact: true })).toBeVisible();
  await expect.element(send).not.toBeInTheDocument();
  expect(test.startTurn).toHaveBeenCalledOnce();
  expect(test.startTurn.mock.calls[0]![0]).toMatchObject({
    input: { commandId: "command:0", message: { text: "Use the retry helper." } },
  });
});

it("keeps an edit while the card is gone and after a refused send", async () => {
  using test = setup("edit");
  test.startTurn.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Still preparing its worktree."))) as never,
  );
  {
    await using screen = await render(test.card);
    await screen.getByRole("button", { name: "Edit" }).click();
    const field = screen.getByRole("textbox");
    await expect.element(field).toHaveFocus();
    await userEvent.fill(field, "Use the new helper.");
  }
  await using screen = await render(test.card);
  const field = screen.getByRole("textbox");
  await expect.element(field).toHaveValue("Use the new helper.");
  await expect.element(field).not.toHaveFocus();
  await screen.getByRole("button", { name: "Send to Fix the build" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Not sent. Still preparing its worktree.");
  await expect.element(field).toHaveValue("Use the new helper.");
});

it("shows what another device sent instead of this one's text", async () => {
  using test = setup("other-device");
  await using screen = await render(test.card);
  await screen.getByRole("button", { name: "Send to Fix the build" }).click();
  await act(() =>
    test.registry.set(
      test.reply,
      AsyncResult.success({
        ...unsent,
        sent: { text: "Sent from the phone.", state: "started", at: "2026-01-01T00:00:00.000Z" },
      }),
    ),
  );
  await expect.element(screen.getByText("Sent from the phone.")).toBeVisible();
  await expect
    .element(screen.getByText("This is the text that was sent. It differs from yours."))
    .toBeVisible();
});
