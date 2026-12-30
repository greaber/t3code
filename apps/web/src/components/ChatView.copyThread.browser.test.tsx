import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// The palette reads the shell subscription, which keeps the first test's threads for the file.
it("copies the thread from chat and the palette when a PR is linked", async () => {
  const thread = threadWithHistory("copy-thread", 1);
  const url = "https://github.com/greaber/t3code/pull/42";
  using _environment = installFakeEnvironment([
    {
      ...thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "greaber/t3code",
          number: 42,
          url,
          source: "manual",
          linkedAt: "2026-01-01T00:00:00.000Z",
          snapshot: null,
          stack: null,
        },
      ],
    },
  ]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const copied: string[] = [];
  using _text = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
    copied.push(text);
  });
  using _items = vi.spyOn(navigator.clipboard, "write").mockImplementation(async ([item]) => {
    copied.push(await (await item!.getType("text/plain")).text());
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const shortcut = "{ControlOrMeta>}{Shift>}c{/Shift}{/ControlOrMeta}";
  const link = expect.stringContaining(`/threads/${ENVIRONMENT_ID}/${thread.id}`);
  await userEvent.keyboard(shortcut);
  await vi.waitFor(() => expect(copied).toEqual([link]));
  await act(() => openCommandPalette({ query: ">copy" }));
  await expect.element(page.getByRole("option", { name: /^Copy thread/ })).toBeVisible();
  await userEvent.keyboard(shortcut);
  await vi.waitFor(() => expect(copied).toEqual([link, link]));
  await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();
  await act(() => openCommandPalette({ query: ">copy" }));
  await page.getByRole("option", { name: /^Copy PR link/ }).click();
  await vi.waitFor(() => expect(copied).toEqual([link, link, url]));
});
