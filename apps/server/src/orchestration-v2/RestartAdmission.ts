import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";

export const RestartAdmission = Context.Reference<
  ReturnType<typeof makeRestartAdmission> | undefined
>("t3/RestartAdmission", { defaultValue: () => undefined });

// Never wait for a dispatch that could itself be waiting for a provider response.
// A restart loses to any operation already admitted.
export function makeRestartAdmission() {
  const accepting = Latch.makeUnsafe(true);
  let cancelling = false;
  let shuttingDown = false;
  let active = 0;
  const enter = Effect.sync(() => {
    if (!accepting.isOpen()) return false;
    active++;
    return true;
  });
  const leave = (entered: boolean) =>
    Effect.sync(() => {
      if (entered) active--;
    });
  return {
    track<A, E, R, E2>(work: Effect.Effect<A, E, R>, refused: Effect.Effect<A, E2>) {
      return Effect.acquireUseRelease(
        enter,
        (ok): Effect.Effect<A, E | E2, R> => (ok ? work : refused),
        leave,
      );
    },
    pause: Effect.sync(() => !cancelling && active === 0 && accepting.closeUnsafe()),
    whenOpen: accepting.await,
    /**
     * From now on nothing gives a reservation up. Sessions are parked from it, or closed. Reading
     * them again or releasing their tool calls would come after T3's tool endpoint has closed.
     */
    shutDown: Effect.sync(() => {
      shuttingDown = true;
    }),
    isShuttingDown: () => shuttingDown,
    // A held MCP mutation can arrive as soon as the first helper resumes.
    beginCancellation: Effect.sync(() => {
      cancelling = true;
      accepting.openUnsafe();
    }),
    resume: Effect.sync(() => {
      cancelling = false;
      accepting.openUnsafe();
    }),
  };
}

/**
 * Makes work wait for the end of a reservation, and a reservation fail while the work is under way.
 * Untraced: every keystroke in a terminal comes through here.
 */
export const trackWhenOpen = (admission: ReturnType<typeof makeRestartAdmission> | undefined) =>
  Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
    if (admission === undefined) return yield* work;
    while (true) {
      const done = yield* admission.track(Effect.asSome(work), Effect.succeedNone);
      if (Option.isSome(done)) return done.value;
      yield* admission.whenOpen;
    }
  });

export interface RestartHold {
  readonly confirm: Effect.Effect<boolean>;
  readonly cancel: Effect.Effect<void>;
}

export interface RestartParticipant extends RestartHold {
  readonly reserve: Effect.Effect<boolean>;
}

export const reserveAll = Effect.fn("RestartAdmission.reserveAll")(function* <E, E2>(
  admission: ReturnType<typeof makeRestartAdmission>,
  inspect: "idle" | Effect.Effect<readonly RestartParticipant[] | undefined, E>,
  recheck: Effect.Effect<boolean, E2>,
) {
  if (!(yield* admission.pause)) return;
  const attempted: RestartParticipant[] = [];
  const giveUp = admission.beginCancellation.pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(attempted, (item) => item.cancel.pipe(Effect.ignoreCause({ log: true })), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    ),
    Effect.ensuring(admission.resume),
    Effect.uninterruptible,
  );
  const cancel = Effect.suspend(() => (admission.isShuttingDown() ? Effect.void : giveUp));
  let held = false;
  return yield* Effect.gen(function* () {
    if (inspect !== "idle") {
      const candidates = yield* Effect.interruptible(inspect);
      if (!candidates?.length) return;
      attempted.push(...candidates);
      const reserved = yield* Effect.interruptible(
        Effect.forEach(candidates, (item) => item.reserve, { concurrency: "unbounded" }),
      );
      if (reserved.includes(false)) return;
    }
    const confirm = Effect.gen(function* () {
      if (!(yield* recheck)) return false;
      const confirmed = yield* Effect.forEach(attempted, (item) => item.confirm, {
        concurrency: "unbounded",
      });
      return !confirmed.includes(false);
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!(yield* Effect.interruptible(confirm))) return;
    held = true;
    return { confirm, cancel } satisfies RestartHold;
  }).pipe(
    Effect.ensuring(Effect.suspend(() => (held ? Effect.void : cancel))),
    Effect.catchCause(() => Effect.undefined),
  );
}, Effect.uninterruptible);
