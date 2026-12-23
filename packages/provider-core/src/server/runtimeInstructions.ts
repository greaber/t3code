import type { AgentFeedbackMode } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { ProviderAdapterV2RuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn only if still waiting. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch, unless you still wait for a workflow run you started by hand, which wakes you even after a merge. Prefer pull_request_*, ci_logs and ci_rerun. pull_request_create links here; pass projectId and head for another local project. Use a forge CLI where unsupported, never to bypass permissions or approvals.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

/** Included automatically on macOS so agents avoid triggering TCC permission popups. */
export const MACOS_TCC_INSTRUCTIONS =
  "On macOS, never search or list the home directory broadly (`find ~`, `grep -r ~`, `du ~`) or touch protected folders (`~/Desktop`, `~/Documents`, `~/Downloads`, `~/Pictures`, `~/Music`, `~/Movies`) unless the user explicitly asks about files there: each one triggers a macOS permission popup. Look in targeted locations (`command -v`, package manager listings, `~/.local`, `~/.config`, `~/repos`) instead.";

export function buildMacosTccInstructions(
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string {
  return platform === "darwin" ? MACOS_TCC_INSTRUCTIONS : "";
}

const USER_INSTRUCTIONS_CLOSING_TAG = /<\/user_instructions>/gi;

function sanitizeUserAgentInstructions(instructions: string): string {
  return instructions.trim().replaceAll(USER_INSTRUCTIONS_CLOSING_TAG, "‹/user_instructions›");
}

export function buildUserAgentInstructions(instructions: string | undefined): string {
  const sanitized = instructions ? sanitizeUserAgentInstructions(instructions) : "";
  return sanitized.length === 0 ? "" : `<user_instructions>\n${sanitized}\n</user_instructions>`;
}

/** Splits user instructions into wrapped blocks each strictly within `maxBytes` UTF-8 bytes. */
export function splitUserAgentInstructions(
  instructions: string | undefined,
  maxBytes: number,
): ReadonlyArray<string> {
  const sanitized = instructions ? sanitizeUserAgentInstructions(instructions) : "";
  if (sanitized.length === 0) return [];
  const single = `<user_instructions>\n${sanitized}\n</user_instructions>`;
  if (byteLength(single) <= maxBytes) return [single];

  // Reserve room for `<user_instructions part="999/999">\n...\n</user_instructions>`.
  const maxBodyBytes = Math.max(64, maxBytes - 60);
  const bodyChunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;

  const pushPiece = (piece: string, separator: string) => {
    const pieceBytes = byteLength(piece);
    const sepBytes = current.length === 0 ? 0 : byteLength(separator);
    if (current.length > 0 && currentBytes + sepBytes + pieceBytes <= maxBodyBytes) {
      current += separator + piece;
      currentBytes += sepBytes + pieceBytes;
      return;
    }
    if (current.length > 0) {
      bodyChunks.push(current);
      current = "";
      currentBytes = 0;
    }
    if (pieceBytes <= maxBodyBytes) {
      current = piece;
      currentBytes = pieceBytes;
      return;
    }
    // Single line exceeds budget: split cleanly on Unicode codepoint boundaries.
    for (const char of piece) {
      const charBytes = byteLength(char);
      if (current.length > 0 && currentBytes + charBytes > maxBodyBytes) {
        bodyChunks.push(current);
        current = char;
        currentBytes = charBytes;
      } else {
        current += char;
        currentBytes += charBytes;
      }
    }
  };

  for (const line of sanitized.split("\n")) {
    pushPiece(line, "\n");
  }
  if (current.length > 0) bodyChunks.push(current);

  return bodyChunks.map(
    (chunk, index) =>
      `<user_instructions part="${index + 1}/${bodyChunks.length}">\n${chunk}\n</user_instructions>`,
  );
}

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly agentInstructions?: string | undefined;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace"> | undefined;
  /** Defaults to `HostProcess.Platform.defaultValue()`; explicit in tests. */
  readonly platform?: NodeJS.Platform | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const macosTcc = buildMacosTccInstructions(runtime.platform);
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.${macosTcc ? ` ${macosTcc}` : ""}</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const userInstructions = buildUserAgentInstructions(runtime.agentInstructions);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  return [
    linked + feedback,
    ...(workspace === "" ? [] : [workspace]),
    ...(userInstructions === "" ? [] : [userInstructions]),
  ].join("\n\n");
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterV2RuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
