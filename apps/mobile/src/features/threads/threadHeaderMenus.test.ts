import { describe, expect, it, vi } from "vite-plus/test";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { buildThreadHeaderMenus } from "./threadHeaderMenus";

const GIT_MENU: AppBarMenu = {
  title: "Git",
  icon: "arrow.triangle.branch",
  items: [{ id: "git-status", title: "Status", onPress: vi.fn() }],
};

const TERMINAL_MENU: AppBarMenu = {
  title: "Terminal",
  icon: "terminal",
  items: [{ id: "terminal-new", title: "Open new terminal", onPress: vi.fn() }],
};

describe("buildThreadHeaderMenus", () => {
  it("adds Copy thread and Copy thread ID in the overflow menu alongside top-level Terminal", () => {
    const onCopyThread = vi.fn();
    const onCopyThreadId = vi.fn();
    const menus = buildThreadHeaderMenus({
      gitMenu: GIT_MENU,
      terminalMenu: TERMINAL_MENU,
      showTerminalButton: true,
      threadActions: { onCopyThread, onCopyThreadId },
    });

    expect(menus.map((menu) => menu.title)).toEqual(["Git", "Terminal", "Thread actions"]);
    const more = menus[2]!;
    expect(more.items.map((item) => item.id)).toEqual(["copy-thread", "copy-thread-id"]);
  });

  it("moves Terminal into the overflow menu when hidden from the thread header", () => {
    const menus = buildThreadHeaderMenus({
      gitMenu: GIT_MENU,
      terminalMenu: TERMINAL_MENU,
      showTerminalButton: false,
      threadActions: { onCopyThread: vi.fn(), onCopyThreadId: vi.fn() },
    });

    expect(menus.map((menu) => menu.title)).toEqual(["Git", "Thread actions"]);
    const more = menus[1]!;
    expect(more.items.map((item) => item.id)).toEqual([
      "copy-thread",
      "copy-thread-id",
      "terminal",
    ]);
    const terminalSubmenu = more.items[2];
    expect(terminalSubmenu && "items" in terminalSubmenu ? terminalSubmenu.items : []).toEqual(
      TERMINAL_MENU.items,
    );
  });

  it("omits the overflow menu for draft threads when Terminal is shown directly", () => {
    const menus = buildThreadHeaderMenus({
      gitMenu: GIT_MENU,
      terminalMenu: null,
      showTerminalButton: true,
    });

    expect(menus.map((menu) => menu.title)).toEqual(["Git"]);
  });
});
