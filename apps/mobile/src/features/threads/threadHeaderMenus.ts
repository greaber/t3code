import { msg } from "gt-react-native";

import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { m, type MessageResolver } from "../../i18n/messages";

export interface ThreadHeaderActions {
  readonly onCopyThread: () => void;
  readonly onCopyThreadId: () => void;
}

export function buildThreadHeaderMenus(
  input: {
    readonly gitMenu: AppBarMenu | null;
    readonly terminalMenu: AppBarMenu | null;
    readonly showTerminalButton: boolean;
    readonly threadActions?: ThreadHeaderActions;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<AppBarMenu> {
  const moreItems: AppBarMenuItem[] = [];
  if (input.threadActions) {
    moreItems.push(
      {
        id: "copy-thread",
        title: resolve(msg("Copy thread")),
        icon: "text.bubble",
        onPress: input.threadActions.onCopyThread,
      },
      {
        id: "copy-thread-id",
        title: resolve(msg("Copy thread ID")),
        icon: "doc.on.doc",
        onPress: input.threadActions.onCopyThreadId,
      },
    );
  }
  if (!input.showTerminalButton && input.terminalMenu !== null) {
    moreItems.push({
      id: "terminal",
      title: input.terminalMenu.title,
      icon: "terminal",
      items: input.terminalMenu.items,
    });
  }
  const moreMenu: AppBarMenu | null =
    moreItems.length > 0
      ? {
          title: resolve(msg("Thread actions")),
          icon: "ellipsis",
          items: moreItems,
        }
      : null;

  return [
    input.gitMenu,
    ...(input.showTerminalButton ? [input.terminalMenu] : []),
    moreMenu,
  ].filter((menu): menu is AppBarMenu => menu !== null);
}
