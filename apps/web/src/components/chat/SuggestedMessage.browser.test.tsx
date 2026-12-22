import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2SendSuggestedMessageResult,
  type OrchestrationV2SuggestedMessage,
  ThreadId,
} from "@t3tools/contracts";
import fixtures from "@t3tools/shared/suggestedMessages.fixtures.json" with { type: "json" };
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";

type Suggestions = ReadonlyArray<OrchestrationV2SuggestedMessage>;
type SendResult = AsyncResult.AsyncResult<OrchestrationV2SendSuggestedMessageResult, Error>;

const environmentId = EnvironmentId.make("env-1");

const state = vi.hoisted(() => ({
  read: null as unknown,
  send: null as unknown as (input: unknown) => Promise<unknown>,
  connected: null as unknown,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => new Map([["env-1", { suggestedMessages: true }]])) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: () => [{ environmentId, label: "Here" }],
  useConnectedEnvironmentIds: () =>
    useAtomValue(state.connected as Atom.Atom<boolean>) ? [environmentId] : [],
}));
vi.mock(import("~/state/orchestration"), async (original) => {
  const { orchestrationEnvironment } = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    orchestrationEnvironment: {
      ...orchestrationEnvironment,
      suggestedMessages: () => state.read,
      sendSuggestedMessage: { permissionAtom: () => allowed },
    } as never,
  };
});
vi.mock(import("~/state/use-orchestration-command"), () => ({
  useOrchestrationCommand: (() => (input: unknown) => state.send(input)) as never,
}));
vi.mock(import("../ThreadContextChip"), () => ({
  ThreadContextChip: ({ record }) => <span>{record.title}</span>,
}));

const MARKDOWN =
  '```t3-message id="1" to="t3-thread://v2/env-1/target"\nThe block\'s own text.\n```';
const unsent: OrchestrationV2SuggestedMessage = {
  id: "1",
  label: "Unblock it",
  text: "Use the retry helper.",
  hiddenCharacters: 0,
  threadId: ThreadId.make("target"),
  title: "Fix the build",
  problem: null,
  sent: null,
};
const sent = {
  text: "Use the retry helper.",
  state: "delivered",
  at: "2026-01-01T00:00:00.000Z",
} as const;

/** Each test has its own source message: what a card remembers outlives the card. */
function setup(source: string, markdown = MARKDOWN, suggestions: Suggestions = [unsent]) {
  const read = Atom.make<AsyncResult.AsyncResult<Suggestions, string>>(
    AsyncResult.success(suggestions),
  );
  const send = vi.fn<(input: unknown) => Promise<SendResult>>();
  const connected = Atom.make(true);
  state.read = read;
  state.connected = connected;
  state.send = send;
  const registry = AtomRegistry.make();
  return {
    send,
    readAgain: (next: Suggestions, timestamp?: number) =>
      act(() => registry.set(read, AsyncResult.success(next, { timestamp }))),
    connect: (value: boolean) => act(() => registry.set(connected, value)),
    message: (
      <RegistryContext value={registry}>
        <ChatMarkdown
          text={markdown}
          cwd={undefined}
          environmentId={environmentId}
          suggestedMessageSource={MessageId.make(source)}
        />
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it.each(fixtures)("places the cards of $name", async ({ name, markdown, suggestions, web }) => {
  using test = setup(
    name,
    markdown,
    suggestions.map(({ environmentId: _, ...suggestion }) => ({
      ...unsent,
      ...suggestion,
      threadId: ThreadId.make(suggestion.threadId),
    })),
  );
  await using screen = await render(test.message);
  expect(
    Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-suggested-message]"),
      (card) => card.dataset.suggestedMessage,
    ),
  ).toEqual(web);
});

it("sends the server's text once for two presses", async () => {
  using test = setup("double-press");
  let finish = (_result: SendResult) => {};
  test.send.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  await using screen = await render(test.message);
  const send = screen.getByRole("button", { name: "Send to Fix the build" });
  await expect.element(send).toBeEnabled();
  await act(() => {
    const button = send.element() as HTMLButtonElement;
    button.click();
    button.click();
  });
  await expect.element(send).toBeDisabled();
  await act(() => finish(AsyncResult.success({ sent })));
  await expect.element(send).not.toBeInTheDocument();
  expect(test.send).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      messageId: "double-press",
      suggestionId: "1",
      text: "Use the retry helper.",
      creationSource: "web",
    },
  });
});

it("keeps an edit while the card is gone and after a refusal", async () => {
  using test = setup("edit");
  test.send.mockResolvedValue(AsyncResult.success({ refused: "command" }));
  {
    await using screen = await render(test.message);
    await screen.getByRole("button", { name: "Edit" }).click();
    const field = screen.getByRole("textbox");
    await expect.element(field).toHaveFocus();
    await userEvent.fill(field, "/compact ");
  }
  await using screen = await render(test.message);
  const field = screen.getByRole("textbox");
  await expect.element(field).toHaveValue("/compact ");
  await expect.element(field).not.toHaveFocus();
  const send = screen.getByRole("button", { name: "Send to Fix the build" });
  await send.click();
  await expect.element(screen.getByText(/^Not sent\. Text that starts with a slash/)).toBeVisible();
  expect(test.send.mock.lastCall).toMatchObject([{ input: { text: "/compact " } }]);
  await expect.element(field).toHaveValue("/compact ");
  await expect.element(send).toBeEnabled();
});

it("claims nothing about a send cut off by a lost connection until the next read", async () => {
  using test = setup("unconfirmed");
  let finish = (_result: SendResult) => {};
  test.send.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  await using screen = await render(test.message);
  const send = screen.getByRole("button", { name: "Send to Fix the build" });
  await send.click();
  await test.connect(false);
  await expect.element(screen.getByText(/not connected/)).not.toBeInTheDocument();
  await act(() => finish(AsyncResult.failure(Cause.fail(new Error("Socket closed")))));
  await expect.element(screen.getByText(/^Not confirmed\./)).toBeVisible();
  await expect.element(send).toBeDisabled();
  await test.connect(true);
  await test.readAgain([{ ...unsent, sent: { ...sent, state: "waiting" } }]);
  await expect.element(screen.getByText(/Waiting in the thread's queue\.$/)).toBeVisible();
});

it("shows what another device sent instead of this one's text", async () => {
  using test = setup("other-device");
  test.send.mockResolvedValue(
    AsyncResult.success({ sent: { ...sent, text: "Sent from the phone." } }),
  );
  await using screen = await render(test.message);
  await screen.getByRole("button", { name: "Send to Fix the build" }).click();
  await expect.element(screen.getByText("Sent from the phone.")).toBeVisible();
  await expect.element(screen.getByText(/It differs from yours\.$/)).toBeVisible();
});

it("offers only the text and the reason when the thread is on another machine", async () => {
  using test = setup("other-machine", MARKDOWN, [
    { ...unsent, title: null, problem: "other-machine" },
  ]);
  await using screen = await render(test.message);
  await expect.element(screen.getByText("This thread is on another machine.")).toBeVisible();
  await expect.element(screen.getByText("Use the retry helper.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /copy/i })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /send/i })).not.toBeInTheDocument();
});
