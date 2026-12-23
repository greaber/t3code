import { render, fakeTimers } from "../../../test/render";
import {
  AuthFilesystemWriteScope,
  type AuthSessionState,
  EnvironmentId,
  ProjectWriteFileError,
} from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const { runAtomCommand, sessionState, disk } = vi.hoisted(() => ({
  runAtomCommand: vi.fn(),
  sessionState: { writable: true },
  disk: { text: "read" },
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: runAtomCommand as never,
}));
// The real session atom boots the connection runtime, whose endless discovery poll
// would keep vi.runAllTimersAsync from ever draining once its timers are faked.
const sessionAtom = await vi.hoisted(async () => {
  const { Atom, AsyncResult: Result } = await import("effect/reactivity");
  return Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(Result.initial());
});
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSession: { ...actual.environmentSession, sessionStateAtom: () => sessionAtom },
    readEnvironmentScope: () => sessionState.writable,
  };
});
// The same goes for a real file read, so this one answers at once.
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const { AsyncResult: Result, Atom } = await import("effect/reactivity");
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      readFile: Atom.family(() =>
        Atom.make(() => Result.success({ contents: disk.text, truncated: false })),
      ) as never,
    },
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  changeFileSaveSession,
  dropFileDraft,
  saveOverChangedFile,
  useFileSaveSession,
} from "./fileSaveSessions";
import { getUnsavedProjectFile, setProjectFileQueryData } from "./projectFilesQueryState";

const target = {
  environmentId: EnvironmentId.make("file-save-sessions-browser"),
  cwd: "/workspace",
  relativePath: "README.md",
};
const onPendingChange = vi.fn();

/** What an editor showing `shown` does when the person's typing makes it `contents`. */
function edit(contents: string, shown: string) {
  setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, contents, shown);
  changeFileSaveSession(target, contents);
}
const draft = () => getUnsavedProjectFile(target.environmentId, target.cwd, target.relativePath);

// The editor and rendered-markdown surfaces are different component types, so
// switching between them unmounts one session holder and mounts another.
function EditorSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>editor</div>;
}
function MarkdownSurface() {
  useFileSaveSession({ ...target }, onPendingChange);
  return <div>markdown</div>;
}

describe("file save sessions in React", () => {
  it("writes a pending draft once when the file switches surfaces under StrictMode", async () => {
    let finishWrite = () => {};
    runAtomCommand.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve(AsyncResult.success(undefined));
        }),
    );
    await using screen = await render(
      <StrictMode>
        <EditorSurface />
      </StrictMode>,
      { router: false }, // no routes involved; the surfaces are bare effect hosts
    );
    using _timers = fakeTimers();
    edit("draft", "read");

    await screen.rerender(
      <StrictMode>
        <MarkdownSurface />
      </StrictMode>,
    );
    finishWrite();
    await vi.runAllTimersAsync();

    expect(runAtomCommand.mock.calls.map(([, , request]) => request)).toEqual([
      {
        environmentId: target.environmentId,
        input: {
          cwd: "/workspace",
          relativePath: "README.md",
          contents: "draft",
          ifRevisions: [fileContentRevision("read")],
        },
      },
    ]);
    expect(onPendingChange).toHaveBeenLastCalledWith("README.md", false);
  });

  it("retries a disconnected edit with its original revision when the same grant returns", async () => {
    const session: AuthSessionState = {
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      permissions: [AuthFilesystemWriteScope],
    };
    const writable = AsyncResult.success(session);
    appAtomRegistry.set(sessionAtom, writable);
    runAtomCommand
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")))
      .mockResolvedValue(AsyncResult.success(undefined));
    // The surface only mounts the file save hook.
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();

    appAtomRegistry.set(sessionAtom, AsyncResult.waiting(writable));
    edit("my draft", "read");
    await vi.runAllTimersAsync();
    expect(runAtomCommand).toHaveBeenCalledOnce();
    expect(draft()?.data.contents).toBe("my draft");

    appAtomRegistry.set(sessionAtom, AsyncResult.success(session));
    await vi.runAllTimersAsync();
    expect(runAtomCommand).toHaveBeenCalledTimes(2);
    expect(runAtomCommand.mock.calls[1]?.[2].input).toMatchObject({
      contents: "my draft",
      ifRevisions: [fileContentRevision("read")],
    });
    expect(draft()).toBeNull();
    expect(onPendingChange).toHaveBeenLastCalledWith("README.md", false);
  });

  it("never writes over a change from outside until the person chooses", async () => {
    disk.text = "read";
    runAtomCommand.mockReset().mockImplementation(async (_registry, _command, { input }) => {
      if (input.ifRevisions && !input.ifRevisions.includes(fileContentRevision(disk.text))) {
        const failure = "changed_on_disk";
        return AsyncResult.failure(
          Cause.fail(new ProjectWriteFileError({ cwd: "/", relativePath: "f", failure })),
        );
      }
      disk.text = input.contents;
      return AsyncResult.success(undefined);
    });
    await using _screen = await render(<EditorSurface />, { router: false });
    using _timers = fakeTimers();
    edit("read, mine", "read");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("read, mine");

    disk.text = "from an agent";
    edit("read, mine, more", "read, mine");
    await vi.runAllTimersAsync();
    edit("read, mine, more, still", "read, mine, more");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent");
    expect(draft()?.data.contents).toBe("read, mine, more, still");

    // A grant can disappear between rendering the action and clicking it.
    sessionState.writable = false;
    try {
      saveOverChangedFile(target, onPendingChange);
      expect(draft()?.replaces).not.toBeNull();
      expect(draft()?.changedOnDisk).toBe(true);
    } finally {
      sessionState.writable = true;
    }

    // The decision covers one save. If that one fails, the next must not remove a later change.
    runAtomCommand.mockResolvedValueOnce(AsyncResult.failure(Cause.fail("host is not connected")));
    saveOverChangedFile(target, onPendingChange);
    await vi.runAllTimersAsync();
    disk.text = "from an agent, later";
    edit("mine, still", "read, mine, more, still");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent, later");

    // It writes at once, and the question stays until the answer.
    saveOverChangedFile(target, onPendingChange);
    expect(disk.text).toBe("mine, still");
    expect(draft()?.changedOnDisk).toBe(true);
    await vi.runAllTimersAsync();
    expect(draft()).toBeNull();

    disk.text = "from an agent again";
    edit("mine again", "mine, still");
    await vi.runAllTimersAsync();
    dropFileDraft(target);
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("from an agent again");
    expect(draft()).toBeNull();

    // A save can arrive while its answer is lost. The next one is not a conflict with itself.
    runAtomCommand.mockImplementationOnce(async (_registry, _command, { input }) => {
      disk.text = input.contents;
      return AsyncResult.failure(Cause.interrupt());
    });
    edit("arrived", "from an agent again");
    await vi.runAllTimersAsync();
    const beforeRetry = draft()?.replaces;
    const calls = runAtomCommand.mock.calls.length;
    runAtomCommand.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    edit("arrived", "arrived");
    await vi.runAllTimersAsync();
    expect(runAtomCommand).toHaveBeenCalledTimes(calls + 1);
    expect(draft()?.replaces).toEqual(beforeRetry);
    edit("arrived, more", "arrived");
    await vi.runAllTimersAsync();
    expect(disk.text).toBe("arrived, more");
  });
});
