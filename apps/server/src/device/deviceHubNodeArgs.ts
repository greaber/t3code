// expo-device-hub detaches emulators without hiding their Windows console. Closing that
// console terminates the emulator; keep the workaround scoped to the hub process.
const WINDOWS_EMULATOR_PRELOAD = `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const spawn = childProcess.spawn;
childProcess.spawn = function(command, ...args) {
  if (typeof command === "string" && basename(command).toLowerCase() === "emulator.exe") {
    const index = Array.isArray(args[0]) ? 1 : 0;
    args[index] = { ...args[index], detached: false, windowsHide: true };
  }
  return Reflect.apply(spawn, this, [command, ...args]);
};
syncBuiltinESMExports();
`;

// A detached emulator and the adb server started by discovery outlive the hub,
// but systemd still ends everything in t3code.service on restart. Only move those
// launches. The hub, streams and commands on a device stay with the server.
export const deviceScopeArgs = ["--user", "--scope", "--quiet", "--collect", "--"] as const;

const linuxDevicePreload = (systemdRun: string) => `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { promisify } from "node:util";
const run = ${JSON.stringify(systemdRun)};
const scope = ${JSON.stringify(deviceScopeArgs)};
const scoped = (launch, match) => function(command, args, ...rest) {
  if (typeof command === "string" && Array.isArray(args) && match(basename(command), args, rest[0]))
    return launch.call(this, run, [...scope, command, ...args], ...rest);
  return launch.apply(this, arguments);
};
const discover = (name, args) => name === "adb" && args[0] === "devices";
childProcess.spawn = scoped(childProcess.spawn, (name, args, options) =>
  (name === "emulator" && options?.detached) || discover(name, args));
const execFile = childProcess.execFile;
childProcess.execFile = scoped(execFile, discover);
childProcess.execFile[promisify.custom] = scoped(promisify(execFile), discover);
syncBuiltinESMExports();
`;

export function deviceHubNodeArgs(
  entryPath: string,
  platform: NodeJS.Platform,
  systemdRun?: string | null,
): string[] {
  const preload =
    platform === "win32"
      ? WINDOWS_EMULATOR_PRELOAD
      : platform === "linux" && systemdRun
        ? linuxDevicePreload(systemdRun)
        : undefined;
  return preload
    ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, entryPath]
    : [entryPath];
}
