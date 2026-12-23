import { isOrchestrationV2WorkActive } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";

/**
 * Bump when the adapter's saved state changes shape, nested values included: the test pins only
 * the top-level fields. A session saved in another format isn't restored: its turn is interrupted
 * and continued instead.
 */
export const CLAUDE_HANDOFF_FORMAT = 1;

type Encoded = null | string | number | boolean | readonly [index: number] | { undefined: true };
type Node =
  | { readonly array: ReadonlyArray<Encoded> }
  | { readonly map: ReadonlyArray<readonly [Encoded, Encoded]> }
  | { readonly set: ReadonlyArray<Encoded> }
  | { readonly time: number }
  | { readonly symbol: true }
  | { readonly object: Readonly<Record<string, Encoded>> };

export interface SavedGraph {
  readonly root: Encoded;
  readonly nodes: ReadonlyArray<Node>;
}

/**
 * Saves adapter state as JSON. The same subagent or turn is reachable through several maps, so
 * shared references stay shared. Functions and values `isProcessBound` names are left out of
 * their objects; the restoring session supplies its own. Any other value that can't be saved is
 * reported by path.
 */
export function saveGraph(
  value: unknown,
  isProcessBound: (value: object) => boolean = () => false,
): SavedGraph | { readonly unsupported: string } {
  const nodes: Node[] = [];
  const indexes = new Map<unknown, number>();
  let unsupported: string | undefined;
  const visit = (item: unknown, path: string): Encoded => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (item === undefined) return { undefined: true };
    if (typeof item !== "object" && typeof item !== "symbol") {
      unsupported ??= path;
      return null;
    }
    const known = indexes.get(item);
    if (known !== undefined) return [known];
    const index = nodes.length;
    indexes.set(item, index);
    // Reserves the index before visiting children, which can point back here.
    nodes.push({ symbol: true });
    if (typeof item === "symbol") return [index];
    if (DateTime.isDateTime(item)) nodes[index] = { time: DateTime.toEpochMillis(item) };
    else if (Array.isArray(item))
      nodes[index] = { array: item.map((entry, i) => visit(entry, `${path}[${i}]`)) };
    else if (item instanceof Map)
      nodes[index] = {
        map: Array.from(item, ([key, entry]) => [visit(key, path), visit(entry, `${path}{}`)]),
      };
    else if (item instanceof Set)
      nodes[index] = { set: Array.from(item, (entry) => visit(entry, `${path}{}`)) };
    else {
      const prototype: unknown = Object.getPrototypeOf(item);
      if (prototype !== null && prototype !== Object.prototype) unsupported ??= path;
      else
        nodes[index] = {
          object: Object.fromEntries(
            Object.entries(item).flatMap(([key, entry]) =>
              typeof entry === "function" ||
              (typeof entry === "object" && entry !== null && isProcessBound(entry))
                ? []
                : [[key, visit(entry, `${path}.${key}`)]],
            ),
          ),
        };
    }
    return [index];
  };
  const root = visit(value, "");
  return unsupported === undefined ? { root, nodes } : { unsupported };
}

export function loadGraph({ root, nodes }: SavedGraph): unknown {
  const values = nodes.map((node): unknown => {
    if ("array" in node) return [];
    if ("map" in node) return new Map();
    if ("set" in node) return new Set();
    if ("time" in node) return DateTime.makeUnsafe(node.time);
    return "symbol" in node ? Symbol() : {};
  });
  const read = (encoded: Encoded): unknown =>
    Array.isArray(encoded)
      ? values[encoded[0] as number]
      : typeof encoded === "object" && encoded !== null
        ? undefined
        : encoded;
  for (const [index, node] of nodes.entries()) {
    const value = values[index];
    if ("array" in node) for (const entry of node.array) (value as unknown[]).push(read(entry));
    else if ("map" in node)
      for (const [key, entry] of node.map)
        (value as Map<unknown, unknown>).set(read(key), read(entry));
    else if ("set" in node) for (const entry of node.set) (value as Set<unknown>).add(read(entry));
    else if ("object" in node)
      for (const [key, entry] of Object.entries(node.object))
        (value as Record<string, unknown>)[key] = read(entry);
  }
  return read(root);
}

/** Compares by saved form, where an absent field and an undefined one are the same. */
export const sameSavedValue = (left: unknown, right: unknown) =>
  Equal.equals(
    ...([left, right].map((value) => JSON.parse(JSON.stringify(value ?? null))) as [
      unknown,
      unknown,
    ]),
  );

type Update = ProviderAdapter.ProviderAdapterV2Event;

/** The record an update replaces and whether its work is still open. Undefined can't be sent twice. */
function describeUpdate(
  event: Update,
): { readonly key: string; readonly open: boolean } | undefined {
  const row = (id: string, status: string) => ({
    key: `${event.type}:${id}`,
    open: isOrchestrationV2WorkActive(status as Parameters<typeof isOrchestrationV2WorkActive>[0]),
  });
  switch (event.type) {
    case "turn_item.updated":
      return row(event.turnItem.id, event.turnItem.status);
    case "node.updated":
      return row(event.node.id, event.node.status);
    case "subagent.updated":
      return row(event.subagent.id, event.subagent.status);
    case "provider_turn.updated":
      return row(event.providerTurn.id, event.providerTurn.status);
    case "runtime_request.updated":
      return row(event.runtimeRequest.id, event.runtimeRequest.status);
    case "background_work.updated":
      return { key: `${event.type}:${event.providerTurnId}`, open: event.pending };
    case "message.updated":
      return { key: `${event.type}:${event.message.id}`, open: event.message.streaming };
    case "provider_thread.updated":
      return { key: `${event.type}:${event.providerThread.id}`, open: false };
    case "app_thread.created":
      return { key: `${event.type}:${event.appThread.id}`, open: false };
    case "plan.updated":
      return { key: `${event.type}:${event.plan.id}`, open: false };
    case "steer.updated":
      return { key: `${event.type}:${event.messageId}`, open: event.status === "pending" };
    case "thread_model_selection.updated":
      return { key: `${event.type}:${event.threadId}`, open: false };
    case "turn.terminal":
      return { key: `${event.type}:${event.providerTurnId}`, open: false };
    case "provider_session.updated":
    case "background_work.lost":
    case "command_output.delta":
    case "prompt_suggestion.updated":
      return;
  }
}

/** The request a card, its node or the request record itself waits on. */
function requestOf(event: Update) {
  switch (event.type) {
    case "runtime_request.updated":
      return event.runtimeRequest.id;
    case "node.updated":
      return event.node.runtimeRequestId ?? undefined;
    case "turn_item.updated":
      return event.turnItem.type === "approval_request" ||
        event.turnItem.type === "user_input_request"
        ? event.turnItem.requestId
        : undefined;
    default:
      return;
  }
}

// Saving lags an update by milliseconds, or seconds on an overloaded host. Longer would undo what
// a person changed meanwhile.
const RECENT_MS = 20_000;

/**
 * Keeps the last update of every open record and of every recent one. The next server
 * sends them again: some may not have been saved, and its run has to learn what is still open.
 */
export function makeLatestUpdates() {
  const latest = new Map<string, { readonly event: Update; readonly open: boolean; at: number }>();
  const prune = (now: number) => {
    for (const [key, entry] of latest)
      if (!entry.open && now - entry.at > RECENT_MS) latest.delete(key);
  };
  let pruneAt = 256;
  return {
    record(event: Update, now: number) {
      const described = describeUpdate(event);
      if (!described) return;
      latest.delete(described.key);
      latest.set(described.key, { event, open: described.open, at: now });
      if (latest.size < pruneAt) return;
      prune(now);
      pruneAt = Math.max(256, latest.size * 2);
    },
    /**
     * An answer closes a request without an update from the adapter, so it names the ones left.
     * `activeRunId` is the run whose turn is still going, if any.
     */
    list(
      now: number,
      isWaiting: (requestId: string) => boolean,
      activeRunId: string | undefined,
    ): ReadonlyArray<Update> {
      prune(now);
      for (const [key, { event, open }] of latest) {
        const request = open ? requestOf(event) : undefined;
        if (request !== undefined && !isWaiting(request)) latest.delete(key);
      }
      // An ended run stops listening once its last subagent ends, so that update comes late. The
      // active run needs its own first, to accept what else happened in that subagent's thread.
      // A run that failed stops listening at its own end, so that comes after everything else.
      const place = ({ event, open }: { readonly event: Update; readonly open: boolean }) =>
        event.type === "turn.terminal"
          ? 2
          : event.type === "subagent.updated" && !open && event.subagent.runId !== activeRunId
            ? 1
            : 0;
      return [...latest.values()]
        .sort((left, right) => place(left) - place(right))
        .map(({ event }) => event);
    },
  };
}
