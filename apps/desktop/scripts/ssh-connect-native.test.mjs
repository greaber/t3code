import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

// oxlint-disable-next-line t3code/no-global-process-runtime -- This tests the real host compiler and POSIX OpenSSH.
it.skipIf(NodeOS.platform() === "win32")(
  "the bundled helper passes a connected socket to OpenSSH before the version exchange",
  async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-ssh-test-"));
    let banner = "";
    const server = NodeNet.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        banner += chunk;
        if (banner.includes("\n")) socket.end();
      });
    });
    try {
      const source = NodeURL.fileURLToPath(
        new URL("../../../native/ssh-connect/main.c", import.meta.url),
      );
      NodeChildProcess.execFileSync(
        "cc",
        ["-std=c11", "-Wall", "-Wextra", "-Werror", source, "-o", "T3 Code (Beta)"],
        { cwd: directory },
      );
      server.listen(0, "127.0.0.1");
      await NodeEvents.once(server, "listening");
      const { port } = server.address();
      const ssh = NodeChildProcess.spawn(
        "/usr/bin/ssh",
        [
          "-F",
          "none",
          "-o",
          "BatchMode=yes",
          "-o",
          "ProxyUseFdpass=yes",
          "-o",
          `ProxyCommand="./T3 Code (Beta)" 127.0.0.1 ${port} inet none`,
          "-N",
          "-n",
          "--",
          "test.invalid",
        ],
        { cwd: directory, env: { SHELL: "/bin/sh" }, timeout: 3000, stdio: "ignore" },
      );
      // The fixture closes the connection as soon as the real client identifies itself.
      const [code] = await NodeEvents.once(ssh, "close");
      expect(code).toBe(255);
      expect(banner).toMatch(/^SSH-2\.0-OpenSSH_/u);
    } finally {
      server.close();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  },
);
