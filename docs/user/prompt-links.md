# Prompt links

A prompt link opens T3 Code with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** on GitHub projects).
- **From a sent message**: Click **Copy prompt link**.
- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`):

```text
https://app.t3.codes/new?prompt=Rate%20my%20swearing
https://app.t3.codes/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
https://app.t3.codes/new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | GitHub repository (`owner/name` or URL).                          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | GitHub pull request (`owner/name/123` or URL).                    |

## How links open

Opening a link on `app.t3.codes` asks whether to use the desktop/mobile app, the current browser, or the download page (**Remember my choice** skips this next time).

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`https://app.t3.codes/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

T3 Code strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Suggest a message to another thread

An agent's reply can include a message for you to send to another thread. It shows as a card with that thread's title, the full message, and **Edit** and **Send** buttons, so you can answer several threads from one overview. Click the title to open the thread.

Write the message in a fenced code block:

````text
```t3-message id="1" to="t3-thread://v2/<environment>/<thread>" label="Ask for a rollback plan"
Before you run the migration on staging, write down how to roll it back.
```
````

| Part    | Description                                                                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `id`    | A name for this suggestion that no other one in the same reply uses. Required. Up to 40 letters, digits, hyphens and underscores. |
| `to`    | The thread to send to, as `t3-thread://v2/<environment>/<thread>`. Required. It must be on the same machine as the reply.         |
| `label` | A short heading for the card. Optional. It cannot contain double quotes or backticks.                                             |
| Message | Plain text, up to 8,000 characters. If it contains a code fence, use a longer fence around it.                                    |

- The block must stand on its own in the reply. Inside a quote or a list it stays a code block, as does a block without an `id`.
- Nothing is sent until you press **Send**, and each suggestion sends once, even from two devices or from a fork of the thread. If another device sent it first, the card shows what that device sent.
- If the thread is working, your message joins its current turn when the agent allows that and otherwise waits in the thread's queue. The card says when it is still waiting.
- If your connection drops while you send, the card checks whether the message arrived once you are back online, and keeps your edit.
- If the message cannot be sent, the card says why and you can still copy the text. Reasons include a thread that is archived or on another machine, text that starts with a slash, and text with a `t3-citation:` or `t3-context:` link.
- T3 Code strips invisible characters from the message and warns you if it had any.
- Cards appear in agent replies on desktop, web, and the native Android app. Other clients show the code block.

## Share a thread

**Copy thread** copies a link (`https://app.t3.codes/threads/<environment>/<thread>`) that opens in T3 Code on desktop, web, or mobile and pastes into any composer as a thread chip. Only someone connected to the machine running that thread can view it.
