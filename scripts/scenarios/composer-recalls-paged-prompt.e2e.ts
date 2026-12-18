import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "ArrowUp recalls the last typed prompt when only agent activity is loaded",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    await t3.open();
    await screen.getByText("demo", { exact: true }).first().waitFor();
    await app.open("/.well-known/t3/environment");
    const thread = await t3.thread({
      project,
      title: "Long review",
      model: "bench-heavy",
      messages: ["Start"],
    });
    const prompt = "Check the billing totals";
    // Send as a user on another client so opening the thread gets a cold snapshot.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make(`prompt-command-${thread.threadId}`),
          threadId: ThreadId.make(thread.threadId),
          messageId: MessageId.make(`prompt-${thread.threadId}`),
          createdBy: "user",
          creationSource: "web",
          text: prompt,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      }).pipe(Effect.scoped),
    );

    // CLI messages are agent-authored. Push the typed prompt past the snapshot byte budget.
    const { cli } = makeState(T3_HOME);
    for (let index = 1; index <= 8; index++) {
      const report = `Report ${index}\n${"Reviewed invoice. ".repeat(6000)}`;
      await runPromise(cli(["thread", "send", thread.threadId, report, "--wait", "--json"]));
    }
    await t3.open(thread);
    await screen.getByRole("button", /^Agent Report 8/).waitFor();
    const composer = screen.getByRole("textbox");
    await composer.press("ArrowUp");
    try {
      await expect(composer).toHaveText(prompt);
    } finally {
      await app.screenshot("recalled-prompt");
    }
    await composer.press("ArrowDown");
    await expect(composer).toHaveText("");
  },
);
