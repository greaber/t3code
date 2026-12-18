import * as Effect from "effect/Effect";

// Never wait for a dispatch that could itself be waiting for a provider response.
// A restart loses to any operation already admitted.
export function makeRestartAdmission() {
  let paused = false;
  let active = 0;
  const enter = Effect.sync(() => {
    if (paused) return false;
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
    pause: Effect.sync(() => {
      if (paused || active !== 0) return false;
      paused = true;
      return true;
    }),
    resume: Effect.sync(() => {
      paused = false;
    }),
  };
}

export interface RestartHold {
  readonly confirm: Effect.Effect<boolean>;
  readonly cancel: Effect.Effect<void>;
}

export interface RestartParticipant extends RestartHold {
  readonly reserve: Effect.Effect<boolean>;
}

export const reserveAll = Effect.fn("RestartAdmission.reserveAll")(function* <E, E2>(
  admission: ReturnType<typeof makeRestartAdmission>,
  inspect: Effect.Effect<readonly RestartParticipant[] | undefined, E>,
  recheck: Effect.Effect<boolean, E2>,
) {
  if (!(yield* admission.pause)) return;
  const attempted: RestartParticipant[] = [];
  const cancel = Effect.suspend(() =>
    Effect.forEach(attempted, (item) => item.cancel.pipe(Effect.ignoreCause({ log: true })), {
      concurrency: "unbounded",
      discard: true,
    }),
  ).pipe(Effect.ensuring(admission.resume), Effect.uninterruptible);
  let held = false;
  return yield* Effect.gen(function* () {
    const candidates = yield* inspect;
    if (!candidates?.length) return;
    for (const item of candidates) {
      attempted.push(item);
      if (!(yield* item.reserve)) return;
    }
    const confirm = Effect.gen(function* () {
      if (!(yield* recheck)) return false;
      for (const item of candidates) {
        if (!(yield* item.confirm)) return false;
      }
      return true;
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!(yield* confirm)) return;
    held = true;
    return { confirm, cancel } satisfies RestartHold;
  }).pipe(
    Effect.ensuring(Effect.suspend(() => (held ? Effect.void : cancel))),
    Effect.catchCause(() => Effect.undefined),
  );
}, Effect.uninterruptible);
