import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { answerRestart, describesSameAnswer, type RestartSession } from "./RestartAnswer.ts";

const claude: RestartSession = { driver: "claudeAgent", turns: 1, continues: true };
const codex: RestartSession = { driver: "codex", turns: 9, continues: true };
const antigravity: RestartSession = { driver: "antigravity", turns: 1, continues: true };

describe("the answer to a restart", () => {
  it("allows a restart that moves everything, and one of an idle server", () => {
    const answer = answerRestart([claude, claude, codex], []);
    assert.isTrue(answer.allowed);
    assert.deepEqual(answer.moves, { claudeAgent: 2, codex: 9 });
    assert.isTrue(answerRestart([], []).allowed);
  });

  it.each([
    [{ ...claude, stays: "a turn is starting" }, "claudeAgent: a turn is starting", 1],
    [
      { ...claude, stays: "a T3 tool call is running" },
      "claudeAgent: a T3 tool call is running",
      1,
    ],
    [{ ...claude, stays: "it is not hosted" }, "claudeAgent: it is not hosted", 1],
    // All Codex turns share one process, so whatever holds one holds them all.
    [{ ...codex, stays: "a web search is running" }, "codex: a web search is running", 9],
    [
      { ...codex, stays: "its history is being compacted" },
      "codex: its history is being compacted",
      9,
    ],
  ])("waits for a session that cannot move now (%#)", (session, reason, turns) => {
    // Whether it could be continued makes no difference: these agents are never cut.
    const answer = answerRestart([claude, session], []);
    assert.isFalse(answer.allowed);
    assert.deepEqual(answer.waits, { [reason]: turns });
  });

  it.each([
    "server work is queued",
    "a workflow step is running",
    "a terminal program is running",
    "a preview page is open",
    "a device session is open",
  ])("waits while %s", (work) => {
    const answer = answerRestart([claude], [work]);
    assert.isFalse(answer.allowed);
    assert.deepEqual(answer.waits, { [work]: 1 });
  });

  it("cuts only turns that lose nothing but a step", () => {
    const idle = answerRestart([claude, codex, antigravity, antigravity], []);
    assert.isTrue(idle.allowed);
    assert.deepEqual(idle.cuts, { antigravity: { running: 0, continued: 2 } });
    assert.deepEqual(idle.moves, { claudeAgent: 1, codex: 9 });

    const busy = answerRestart([claude, antigravity, { ...antigravity, continues: false }], []);
    assert.isFalse(busy.allowed);
    assert.deepEqual(busy.cuts, { antigravity: { running: 1, continued: 1 } });

    assert.isFalse(answerRestart([antigravity], ["server work is queued"]).allowed);
    const stays = { ...claude, stays: "a turn is starting" };
    assert.isFalse(answerRestart([antigravity, stays], []).allowed);
  });

  it("changes when the reasons do, not with every count", () => {
    const one = answerRestart([claude, antigravity], []);
    assert.isTrue(describesSameAnswer(one, answerRestart([claude, claude, antigravity], [])));
    const busy = { ...antigravity, continues: false };
    assert.isFalse(describesSameAnswer(one, answerRestart([claude, busy], [])));
    const waiting = answerRestart([claude, antigravity], ["work"]);
    assert.isFalse(describesSameAnswer(one, waiting));
    assert.isFalse(
      describesSameAnswer(waiting, answerRestart([claude, antigravity], ["other work"])),
    );
    const left = (threadId: string, ...programs: string[]) => ({
      ...waiting,
      left: [{ agent: "acp", threadId, programs }],
    });
    assert.isTrue(describesSameAnswer(left("a", "make"), left("a", "make", "cc")));
    assert.isFalse(describesSameAnswer(left("a", "make"), left("b", "make")));
  });
});

it.effect("reads the server's own work: due effects, starting turns and workflow steps", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const work = outbox.restartWork!;
    yield* TestClock.setTime(Date.UTC(2026, 11, 23, 12));
    assert.deepEqual(yield* work, []);

    const effect = (id: string, status: string, at: string) => sql`
      INSERT INTO orchestration_v2_effect_outbox
        (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
      VALUES (${id}, 'command', 'thread', 'test', '{}', ${status}, ${at}, ${at}, ${at})`;
    yield* effect("done", "succeeded", "2026-12-23T11:00:00.000Z");
    // It waits in the database, so the next server runs it on time.
    yield* effect("later", "pending", "2026-12-23T13:00:00.000Z");
    assert.deepEqual(yield* work, []);
    yield* effect("due", "pending", "2026-12-23T12:00:00.000Z");
    assert.deepEqual(yield* work, ["server work is queued"]);
    yield* sql`DELETE FROM orchestration_v2_effect_outbox`;

    const run = (id: string, status: string) => sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES (${id}, ${id}, 1, 'codex', 'codex', ${status}, '2026-12-23T11:00:00.000Z', '{}')`;
    yield* run("queued", "queued");
    yield* run("running", "running");
    assert.deepEqual(yield* work, []);
    yield* run("starting", "starting");
    assert.deepEqual(yield* work, ["a turn is starting"]);
    yield* sql`DELETE FROM orchestration_v2_projection_runs`;

    const step = (name: string, kind: string) => sql`
      INSERT INTO workflow_steps (run_id, name, kind, status, started_at)
      VALUES ('run', ${name}, ${kind}, 'running', '2026-12-23T11:00:00.000Z')`;
    // An agent works in its own thread, and a sleep is only a date.
    yield* step("agent", "agent");
    yield* step("sleep", "sleep");
    assert.deepEqual(yield* work, []);
    yield* step("build", "step");
    assert.deepEqual(yield* work, ["a workflow step is running"]);
  }).pipe(
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);
