import { ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodeThread = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ threadId: ThreadId })),
);

test(
  "Another client cannot force-remove a thread's active checkout",
  WEB,
  async ({ t3, app, screen }) => {
    const cwd = await t3.project("shared-worktree");
    const { stdout } = await runPromise(
      makeState(T3_HOME).cli([
        "thread",
        "start",
        cwd,
        "Keep this checkout",
        "--worktree",
        "main",
        "--title",
        "Still using this checkout",
        "--provider",
        "devReplay",
        "--model",
        "default",
        "--wait",
        "--json",
      ]),
    );
    const { threadId } = decodeThread(stdout);
    await t3.open({ threadId });
    await screen.getByRole("button", "Toggle terminal drawer").waitFor();
    const { survived, refusal } = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const { thread } = yield* client["orchestration.getThreadProjection"]({ threadId });
        const path = thread.worktreePath;
        if (!path || path === cwd || !path.startsWith(T3_HOME + "/")) {
          throw new Error("Missing isolated scenario worktree");
        }
        const fs = yield* FileSystem.FileSystem;
        const draft = path + "/draft.txt";
        yield* fs.writeFileString(draft, "uncommitted");
        const removal = yield* client["vcs.removeWorktree"]({ cwd, path, force: true }).pipe(
          Effect.result,
        );
        const survived =
          (yield* fs.exists(draft)) && (yield* fs.readFileString(draft)) === "uncommitted";
        return { survived, refusal: removal._tag === "Failure" ? removal.failure.message : "" };
      }).pipe(Effect.scoped),
    );
    await app.screenshot("checkout-after-second-device-removal");
    expect(survived).toBe(true);
    expect(refusal).toContain("still used by a thread");
  },
);
