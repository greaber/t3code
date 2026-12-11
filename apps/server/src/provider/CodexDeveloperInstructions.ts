import type { AgentFeedbackMode } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import {
  buildMacosTccInstructions,
  buildRuntimeInstructions,
  splitUserAgentInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export function buildCodexUserInstructionsContext(
  instructions: string | undefined,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const chunks = splitUserAgentInstructions(instructions, CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
  return Object.fromEntries(
    chunks.map((chunk, index) => [
      `t3_code_user_instructions_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value: chunk },
    ]),
  );
}

/** Emitted when `t3_code_runtime` is absent so macOS TCC guidance still reaches Codex without T3 MCP. */
export function buildCodexPlatformContext(
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const macosTcc = buildMacosTccInstructions(platform);
  return macosTcc === "" ? {} : { t3_code_platform: { kind: "application", value: macosTcc } };
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}
