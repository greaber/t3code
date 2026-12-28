import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import {
  onlyProxyChanged,
  socketCommand,
  socketFailureMessage,
  socketProxy,
} from "./sshConnect.ts";

const helper = "/Applications/T3 Code (Beta).app/Contents/Resources/t3-ssh-connect";
const direct = `hostname 192.0.2.1
port 2222
addressfamily any
ipqos ef cs0
controlmaster true
connectionattempts 1
tcpkeepalive yes
canonicalizehostname false
checkhostip no
nohostauthenticationforlocalhost no
nohostauthenticationforproxycommand no
hostbasedauthentication no
verifyhostkeydns false
permitlocalcommand no
proxyusefdpass no
sendenv LANG
sendenv LC_*
`;

describe("SSH socket handoff", () => {
  it("shows the network failure without obscuring unrelated SSH diagnostics", () => {
    const timeout = "connect to host 192.0.2.1 port 22: Connection timed out";
    const diagnostic = "mm_receive_fd: recvmsg: expected received 1 got 0";
    assert.equal(socketFailureMessage(`${timeout}\n${diagnostic}\r\n`), timeout);
    assert.equal(socketFailureMessage(diagnostic), diagnostic);
    const refusal = "REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.";
    assert.equal(socketFailureMessage(refusal), refusal);
  });

  it("uses the effective address, port and address family", () => {
    assert.equal(socketCommand(direct, helper), `"${helper}" 192.0.2.1 2222 any ef`);
    assert.equal(
      socketCommand(direct.replace("192.0.2.1", "2001:db8::1").replace("any", "inet6"), helper),
      `"${helper}" 2001:db8::1 2222 inet6 ef`,
    );
  });

  it("preserves custom routing, host checks, and shell settings", () => {
    for (const option of [
      "proxyjump login",
      "proxycommand proxy %h %p",
      "knownhostscommand /usr/local/bin/lookup-host %H",
      "bindaddress 192.0.2.2",
      "bindinterface en0",
      "addressfamily unknown",
      "ipqos cs4 cs1",
      "connectionattempts 2",
      "tcpkeepalive no",
      "checkhostip yes",
      "canonicalizehostname true",
      "nohostauthenticationforlocalhost yes",
      "nohostauthenticationforproxycommand yes",
      "gssapitrustdns yes",
      "hostbasedauthentication yes",
      "verifyhostkeydns ask",
      "permitlocalcommand yes",
      "sendenv SHELL",
      "sendenv SH*",
      "identityfile ${SHELL}/key",
    ]) {
      assert.isUndefined(socketCommand(`${option}\n${direct}`, helper), option);
    }
    assert.isUndefined(socketCommand("", helper));
  });

  it("declines values with shell syntax, expansions or malformed ports", () => {
    for (const value of ["%h", "abc;exit", "a b", "$HOME", "$(id)", "a'", 'a"', "a`", "-v"]) {
      assert.isUndefined(socketCommand(direct.replace("192.0.2.1", value), helper));
    }
    for (const value of ["%h", "x;y", "$HOME", "a\n", "a'", 'a"', "a`"]) {
      assert.isUndefined(socketCommand(direct, helper + "/" + value), value);
    }
    for (const port of ["0", "65536", "22 %p", "22;"]) {
      assert.isUndefined(socketCommand(direct.replace("2222", port), helper));
    }
  });

  it("accepts only the two intended changes after the second configuration check", () => {
    const command = `"${helper}" 192.0.2.1 2222 any ef`;
    const after =
      direct.replace("proxyusefdpass no", "proxyusefdpass yes") + `proxycommand ${command}\n`;
    assert.isTrue(onlyProxyChanged(direct, after, command));
    assert.isFalse(onlyProxyChanged(direct, after.replace("2222", "22"), command));
    assert.isFalse(
      onlyProxyChanged(direct, after.replace("proxyusefdpass yes", "proxyusefdpass no"), command),
    );
    assert.isFalse(onlyProxyChanged(direct, after + "identityfile another\n", command));
    assert.isFalse(onlyProxyChanged(direct, after, "other"));
  });

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps ordinary SSH when the user's shell selects an included host policy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const config = directory + "/config";
        yield* fs.makeDirectory(directory + "/bin");
        yield* fs.writeFileString(directory + "/bin/bash.conf", "StrictHostKeyChecking yes\n");
        yield* fs.writeFileString(
          config,
          `Include "${directory}\${SHELL}.conf"\nHost test-alias\n  HostName 127.0.0.1\n  CheckHostIP no\n  IPQoS none\n`,
        );
        const args = ["-F", config, "-o", "ControlMaster=yes", "-n", "-N", "--", "test-alias"];
        assert.isUndefined(yield* socketProxy("/usr/bin/ssh", args, { SHELL: "/bin/bash" }));
        const marker = directory + "/ran";
        yield* fs.writeFileString(
          directory + "/bin/bash.conf",
          `Match exec "touch ${marker}"\n  ProxyJump custom\n`,
        );
        assert.isUndefined(yield* socketProxy("/usr/bin/ssh", args, { SHELL: "/bin/bash" }));
        assert.isFalse(yield* fs.exists(marker));
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "checks real OpenSSH config without running Match exec or connecting to a host",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* fs.makeTempFileScoped();
        const marker = config + ".ran";
        const args = [
          "-F",
          config,
          "-o",
          "ControlMaster=yes",
          "-o",
          "ConnectTimeout=10",
          "-n",
          "-N",
          "--",
          "test-alias",
        ];
        yield* fs.writeFileString(
          config,
          "Host test-alias\n  HostName 127.0.0.1\n  Port 2222\n  CheckHostIP no\n  IPQoS none\n",
        );
        assert.deepEqual(yield* socketProxy("/usr/bin/ssh", args, {}), {
          env: { SHELL: "/bin/sh" },
          args: [
            "-o",
            "ProxyUseFdpass=yes",
            "-o",
            'ProxyCommand="/usr/bin/ssh" 127.0.0.1 2222 any none',
            ...args,
          ],
        });
        assert.isUndefined(
          yield* socketProxy("/usr/bin/ssh", ["-o", "KnownHostsCommand=/usr/bin/true", ...args], {
            SHELL: "/bin/bash",
          }),
        );
        yield* fs.writeFileString(config, `Match exec "touch ${marker}"\n  ProxyJump custom\n`);
        assert.isUndefined(yield* socketProxy("/usr/bin/ssh", args, {}));
        assert.isFalse(yield* fs.exists(marker));
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provide(NodeServices.layer),
      ),
  );
});
