import * as NodeServices from "@effect/platform-node/NodeServices";
import type { SignOptions } from "@electron/osx-sign";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const forkMacSigning = Config.Boolean("T3CODE_FORK_MAC_SIGNING").pipe(
  Config.withDefault(false),
);

export class ForkMacSigningError extends Schema.TaggedError<ForkMacSigningError>()(
  "ForkMacSigningError",
  { message: Schema.String },
) {}

const signingDirectory = Effect.gen(function* () {
  return (yield* Path.Path).join(yield* HostProcess.HomeDirectory, ".local/share/t3-fork-signing");
});

const signForkMac = Effect.fn("signForkMac")(function* (app: string) {
  const path = yield* Path.Path;
  const dir = yield* signingDirectory;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const signer = path.join(dir, "rcodesign");
  // Only pass the Keychain secret to the provisioned arm64 rcodesign 0.29.0 binary.
  const hash = yield* spawner.string(ChildProcess.make("/usr/bin/shasum", ["-a", "256", signer]));
  if (!hash.startsWith("6c4623db45f1d89af439a2ce42fd65798ef56aaaa3e4ced48879be05f750aacb ")) {
    return yield* new ForkMacSigningError({ message: "Missing or unexpected local Mac signer." });
  }
  const password = ChildProcess.make("/usr/bin/security", [
    "find-generic-password",
    "-s",
    "nz.fri.t3code.mac-build",
    "-a",
    "greaber/t3code",
    "-w",
  ]);
  const sign = ChildProcess.make(
    signer,
    [
      "--config-file",
      "/dev/null",
      "sign",
      "--shallow",
      "--timestamp-url",
      "none",
      "--p12-file",
      path.join(dir, "identity.p12"),
      "--p12-password-file",
      "/dev/stdin",
      app,
    ],
    { env: { PATH: "/usr/bin:/bin" }, stderr: "inherit" },
  );
  if ((yield* spawner.exitCode(password.pipe(ChildProcess.pipeTo(sign)))) !== 0) {
    return yield* new ForkMacSigningError({
      message: "Local Mac signing failed. Check identity.p12 and its login Keychain password.",
    });
  }
});

export const verifyForkMac = Effect.fn("verifyForkMac")(function* (app: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const expected = (yield* fs.readFileString(
    path.join(yield* signingDirectory, "requirement.txt"),
  )).trim();
  const actual = yield* spawner.string(
    ChildProcess.make("/usr/bin/codesign", ["--display", "-r-", app]),
  );
  const verify = ChildProcess.make("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    "-R",
    "=" + expected,
    app,
  ]);
  if (actual.trim() !== `designated => ${expected}` || (yield* spawner.exitCode(verify)) !== 0) {
    return yield* new ForkMacSigningError({
      message: "Packaged app failed verification against the local Mac signing identity.",
    });
  }
});

export default async function sign({ app }: SignOptions): Promise<void> {
  await Effect.runPromise(signForkMac(app).pipe(Effect.provide(NodeServices.layer)));
}
