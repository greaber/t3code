import * as NodeOS from "node:os";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readNetworkInterfaces } from "./networkInterfaces.ts";

it.effect("reads the machine's interfaces in a worker", () =>
  Effect.gen(function* () {
    const interfaces = yield* readNetworkInterfaces;
    const loopback = Object.values(NodeOS.networkInterfaces())
      .flat()
      .find((entry) => entry?.internal);
    assert.deepInclude(Object.values(interfaces).flat(), loopback);
  }),
);
