# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **Turn into project** from the thread menu to promote the folder into a real project in place, then **Initialize Git** if needed.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Needs you

On web, desktop and native Android, threads that want something from you gather in **Needs you** at the top of the list: threads with a suggested message first, then threads that ask you something or wait for an approval, longest wait first. They go back to their usual section once you deal with them. Settled, snoozed and archived threads stay out.

A suggestion is a message that a [script on the server](./outside-agents.md#suggest-a-message) thinks you may want to send, often a decision with a recommendation. Open the thread to read it above the message box. When two messages are long, the one that is not recommended is closed; open it to read and send it. **Send** sends it as written, **Edit** puts it in the message box first, and **Dismiss** removes it. If the agent is waiting for an answer or approval, give that first, then send. You can also ignore it and write something else. The suggestion goes away when you send any message there, or settle, snooze or archive the thread. Opening the thread or answering a question or approval keeps it.

**Send** and anything you type here go to the agent in the current thread. If a watcher provided a discussion thread, choose **Discuss with watcher** to open it. You can add your question to a draft quoting the suggestion. An existing draft stays intact. Nothing is sent until you send it.

After you send a message or dismiss a suggestion, you can still read the suggestion in the conversation. Expand **Suggested messages** to see the original choices. You can still discuss it with the watcher there.

A suggestion you send while offline waits like any other message. If it was replaced or removed by the time you reconnect, it isn't sent, and its text stays in the thread for you to copy.

When a thread no longer needs you, **Next** offers the one at the top of the list. A thread with a suggestion or an unanswered question doesn't settle on its own.

## What a thread's card tells you

On web, desktop and native Android, a card says what its thread wants from you and waits for, so you can often skip opening it:

- **For you**: a question, or something the agent can't go on without. Sending any message in the thread clears it. If you answered only part of it, the agent asks for the rest again.
- **Waiting for** what has to happen before the agent carries on by itself. If that takes longer than the agent expected, the card says **Overdue** and the thread returns to **Inbox**. An answer you haven't read stays in **Inbox** too.
- **Follow-up**: an optional next step the agent recommends, or something you can do any time, such as install an update. The agent takes it off once you accept it, turn it down or say you're not sure. Messages about something else leave it there.
- **Ready to settle**: everything you asked for is done, and the agent has nothing to add.

To take a **For you** or **Follow-up** line off the card, point at the card and click the ✕ in front of the line, or tap the ✕ on Android. Choose **Undo** to bring it back. Nothing is sent to the agent. It hears about it the next time it updates the card, so that it doesn't list the line again.

Agents record these themselves, so a card can be wrong or say nothing. Threads from before this feature fill in on their next turn. T3 Code adds the subagents, pull requests and background tasks it can see.

Notifications about a thread repeat these lines, except for what it still waits for on web and desktop. A thread that only waits stays quiet until the wait is overdue, and a question reaches you even while the thread's subagents still work.

**New** means something happened that you haven't read. A bold title means the same, or that the thread needs something from you. Each card also shows when something last happened in the thread and when you last opened it. On web and desktop, you can hide or move **Last opened** in **Settings → Appearance** with the other card items. The compact rows of **Boring sidebar (group by project)** don't show what a thread asks or waits for.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Inbox**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running, or waiting for something other than you, collapse into a **Working** section below **Inbox**, and return to the top of **Inbox** when they finish, fail, or need input. A waiting thread with follow-ups for you stays in **Inbox**.

The most recently returned threads appear first in **Inbox**. Turn off the Working section to reorder them manually.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web/desktop (per device) to group active threads into collapsible project folders. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section and sidebar drag-reordering are disabled (dragging a thread onto the composer still works).

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                                                                                                                                                                                  |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled** without stopping the agent, dismissing questions, or dropping background results, PR watches, or usage-limit resumes; stays searchable; any new message or wake reactivates it. Terminals stay open unless an action sets `stopOnSettle: true` (runs only while settled and idle). |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                                                                                                                                                                           |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived.                                                                                                                                                          |

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement**: Off by default, including on environments where you never changed these settings (earlier versions settled inactive threads after 7 days and threads whose PR merged or closed). Turn on inactivity or PR merge/close settlement in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**. Active work, pending questions/approvals, and waited-on background work prevent automatic settlement.
- **Per-thread override**: Open a thread's menu → **Auto-settle behavior → Never** to exempt a single thread.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Move to Inbox**, or **Wake** button to act on a contiguous range (`Esc` cancels).
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup and stop actions on settle**: Enable **Run in the thread's worktree when the thread settles** (`"runOnSettle": true` in `t3.json`, e.g. `cargo clean`) or **Stop this action when the thread settles** (`"stopOnSettle": true`) on a project action. Settle actions run only while the thread is settled and idle—if the agent is already starting a turn or still waiting on background work when the thread settles, they are skipped for that settlement.

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it. Linked PRs participate in auto-settlement.

On web and desktop, **#** marks a single PR number. When a thread has several PRs, the green count includes open PRs and drafts, and the purple count shows merges. A question mark marks PRs still waiting for status. Closed PRs appear in gray in the list and get a sidebar count when all are closed.

Hover over the badge for a short list, or click the counts for all **Linked items**. Open work comes first. Stacked PRs stay together in dependency order. Hover over a title or focus its link to preview the description.

## Review remaining work

When an agent ends its reply with a **Remaining work** or **Optional follow-ups** list, expand the summary above the web or desktop composer. Select the follow-ups you want and choose **Draft follow-up**. Review or edit the draft before sending it. Settling keeps the report in the conversation.

The summary reads the latest completed reply. Agents can use the Markdown headings `## Remaining work` and `## Optional follow-ups` with one bullet per item. A final line of `Ready to settle.` is the agent’s recommendation. It doesn’t change the thread’s status.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches; the palette shows the best few message matches). Sidebar search (web/desktop) and thread list search (mobile; `Cmd+K` on iPad with a keyboard) list every match, with **Search older messages** to load earlier history (up to 2,000 threads with matching messages).
- **Copy → Thread** (or **Copy thread** on mobile) copies a link that pastes into a composer as a chip with the thread title. Press `Cmd/Ctrl+Shift+C` to copy the current thread even when it has a linked PR. Use **Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**). Claude threads pick their own retry time when a gateway omits a reset time; see [Claude usage limits](./providers-claude.md#steering-usage-limits-and-tasks). Stopping, sending a new message, or archiving cancels a pending continuation; a settled thread still resumes and moves back to active work.
- **Subagents**: Follow delegated work from the conversation card or **Agents**. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only; message the parent thread instead. When such a subagent needs an approval or answer, the parent thread asks for it and approval notifications name and open the subagent; subagents don't notify when they finish—the parent notifies once it finishes with no delegated work left running.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show/hide rows.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting or archiving the parent thread deletes or archives its side chats.
