import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ThreadWorkReport } from "./ThreadWorkReport";

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useAssistantMessageText: () =>
    "## Remaining work\n- Wait for CI.\n\n## Optional follow-ups\n- Document the change.\n- Benchmark large files.",
}));

it("drafts only the selected items from the expanded report", async () => {
  const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("tested"));
  const edit = vi.fn();
  await using screen = await render(
    <ThreadWorkReport threadRef={threadRef} itemId="answer" onEdit={edit} />,
  );
  await userEvent.click(screen.getByText("Remaining work (1)"));
  const draft = screen.getByRole("button", { name: "Draft follow-up" });
  await expect.element(draft).toBeDisabled();
  await userEvent.click(screen.getByText("Benchmark large files."));
  await expect
    .element(screen.getByRole("checkbox", { name: "Benchmark large files." }))
    .toBeChecked();
  expect(edit).not.toHaveBeenCalled();
  await userEvent.click(draft);
  expect(edit).toHaveBeenCalledExactlyOnceWith(
    "Please work on the following items.\n- Benchmark large files.",
  );
});
