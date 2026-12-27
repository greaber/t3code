// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- SSH probes run before loading the CLI runtime.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

export const probe = (port: number, probeTimeoutMs: number) =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
    const finish = (result: "ready" | "refused" | "not-ready") => {
      clearTimeout(timer);
      resolve(result);
    };
    const request = NodeHttp.get({ hostname: "127.0.0.1", port, path: "/" }, (response) => {
      response.once("end", () => {
        const status = response.statusCode ?? 0;
        finish(status >= 200 && status < 300 ? "ready" : "not-ready");
      });
      response.once("close", () => finish("not-ready"));
      response.resume();
    });
    const timer = setTimeout(() => {
      request.destroy();
      finish("not-ready");
    }, probeTimeoutMs);
    request.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ECONNREFUSED" ? "refused" : "not-ready"),
    );
  });

export async function runWaitReady(port: number, timeoutMs: number, probeTimeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  let refusedOnly = true;
  for (let remaining = timeoutMs; remaining > 0; remaining = deadline - performance.now()) {
    const result = await probe(port, Math.min(probeTimeoutMs, remaining));
    if (result === "ready") return;
    refusedOnly &&= result === "refused";
    const retryDelay = Math.min(100, deadline - performance.now());
    if (retryDelay <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, retryDelay));
  }
  // The launcher reads 2 as "nothing listens on this port".
  process.exitCode = refusedOnly ? 2 : 1;
}

export function runRuntimePort(runtimeFile: string) {
  try {
    const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8")) as {
      pid?: unknown;
      port?: unknown;
      origin?: unknown;
    };
    const pid = Number(runtime.pid);
    const port = Number(runtime.port);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
      process.exitCode = 1;
      return;
    }
    const origin = new URL(String(runtime.origin ?? ""));
    if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)) {
      process.exitCode = 1;
      return;
    }
    process.kill(pid, 0);
    process.stdout.write(`${pid} ${port}`);
  } catch {
    process.exitCode = 1;
  }
}

// Only the forms emitted by the SSH launcher skip CLI parsing. Leave flags and errors to Effect.
export function parseSshReuseArgs(args: ReadonlyArray<string>) {
  const [command, first, second, third] = args;
  if (command === "runtime-port" && args.length === 2 && first && !first.startsWith("-")) {
    return () => runRuntimePort(first);
  }
  if (
    command === "wait-ready" &&
    args.length === 4 &&
    args.slice(1).every((arg) => /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg))) &&
    Number(first) <= 65535
  ) {
    return () => runWaitReady(Number(first), Number(second), Number(third));
  }
  return undefined;
}
