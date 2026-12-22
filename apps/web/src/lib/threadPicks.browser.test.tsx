import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import type { AppRouter } from "../router";

const mocks = vi.hoisted(() => ({ pickThread: vi.fn() }));

vi.mock(import("@t3tools/client-runtime/state/thread-visits"), async (original) => ({
  ...(await original()),
  pickThread: mocks.pickThread,
}));

import { isPageRestored, startThreadPicks } from "./threadPicks";

/** Starts the way main.tsx does: services first, then a load, then the first render. */
async function startOn(path: string, hash = "") {
  mocks.pickThread.mockReset();
  const root = createRootRoute();
  const thread = createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" });
  const router = createRouter({
    routeTree: root.addChildren([thread]),
    history: createMemoryHistory({ initialEntries: [path + hash] }),
  });
  const stop = startThreadPicks(router as unknown as AppRouter);
  await router.load();
  const screen = await render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
    { router: false },
  );
  await vi.waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe(path));
  return {
    goTo: (href: string) => act(() => router.navigate({ to: href })),
    [Symbol.asyncDispose]: async () => {
      stop();
      await screen[Symbol.asyncDispose]();
    },
  };
}

it("does not take the page's own startup for a choice", async () => {
  // regression: a reload onto a thread marked unread cleared the mark
  await using _app = await startOn("/env/thread-a");

  expect(mocks.pickThread).not.toHaveBeenCalled();
  expect(isPageRestored()).toBe(true);
});

it.each(["", "#quote"])("reports only a navigation to the thread open at '%s'", async (hash) => {
  await using app = await startOn("/env/thread-a", hash);

  await app.goTo("/env/thread-a");
  expect(mocks.pickThread.mock.calls).toEqual([[{ environmentId: "env", threadId: "thread-a" }]]);
  expect(isPageRestored()).toBe(false);

  await app.goTo("/env/thread-b");
  expect(mocks.pickThread).toHaveBeenCalledTimes(1);
});

it.each(["pointerdown", "keydown"])(
  "counts a %s as the user taking over the page",
  async (type) => {
    await using _app = await startOn("/env/thread-a");

    document.body.dispatchEvent(new Event(type, { bubbles: true }));

    expect(isPageRestored()).toBe(false);
  },
);
