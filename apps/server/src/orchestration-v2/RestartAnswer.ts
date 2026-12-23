import type { AgentPrograms } from "@t3tools/shared/AgentScope";

/** One provider process with work. Several threads can share it, and then they move together. */
export interface RestartSession {
  readonly driver: string;
  /** Running turns. An idle session with background work counts as one. */
  readonly turns: number;
  /** Why the next server can't take it over now. Undefined if it can. */
  readonly stays?: string | undefined;
  /** Whether nothing it started runs and recovery continues it, so a cut only repeats a step. */
  readonly continues: boolean;
}

export interface RestartAnswer {
  readonly allowed: boolean;
  /** Turns that move, by agent. */
  readonly moves: Readonly<Record<string, number>>;
  /** What the restart waits for, with the number of turns or programs. */
  readonly waits: Readonly<Record<string, number>>;
  /** Turns of agents that can never move: `running` ones block, `continued` ones are cut. */
  readonly cuts: Readonly<Record<string, { readonly running: number; readonly continued: number }>>;
  /** Whose programs it waits for, if an idle agent left any running. */
  readonly left?: readonly AgentPrograms[];
}

// Other agents have no host that outlives the server.
export const canMove = (driver: string) => driver === "codex" || driver === "claudeAgent";

/**
 * Decides whether the server may restart now. Codex and Claude always have to move. A turn of
 * another agent may be cut only if nothing it started is running and recovery continues it.
 */
export function answerRestart(
  sessions: readonly RestartSession[],
  serverWork: readonly string[],
): RestartAnswer {
  const moves: Record<string, number> = {};
  const waits: Record<string, number> = {};
  const cuts: Record<string, { running: number; continued: number }> = {};
  const add = (counts: Record<string, number>, key: string, turns = 1) =>
    void (counts[key] = (counts[key] ?? 0) + turns);
  for (const reason of serverWork) add(waits, reason);
  for (const { driver, turns, stays, continues } of sessions) {
    if (!canMove(driver)) {
      const cut = (cuts[driver] ??= { running: 0, continued: 0 });
      cut[continues ? "continued" : "running"] += turns;
    } else if (stays !== undefined) add(waits, `${driver}: ${stays}`, turns);
    else add(moves, driver, turns);
  }
  return {
    allowed:
      Object.keys(waits).length === 0 && Object.values(cuts).every(({ running }) => running === 0),
    moves,
    waits,
    cuts,
  };
}

/** Counts and programs change all the time. This changes only when the answer does. */
export const describesSameAnswer = (one: RestartAnswer, other: RestartAnswer) => {
  const reasons = ({ allowed, waits, left = [] }: RestartAnswer) =>
    [
      String(allowed),
      ...Object.keys(waits).sort(),
      ...left.map(({ agent, threadId }) => `${agent} ${threadId}`).sort(),
    ].join();
  return reasons(one) === reasons(other);
};
