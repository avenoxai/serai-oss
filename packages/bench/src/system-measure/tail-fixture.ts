import { type HookEvaluationInput } from "@serai/core";
import { MICRO_TASK_SET } from "../micro/tasks.js";

export const TAIL_SCENARIOS = ["context.boot", "hooks.PreToolUse"] as const;
export type TailScenario = typeof TAIL_SCENARIOS[number];
export const TAIL_CONTEXT_INPUT = { ...MICRO_TASK_SET[0]!.input, maxFrameTokens: 4000 };
export const TAIL_HOOK_INPUT: HookEvaluationInput = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
  sessionId: "system_measure_cold_hook", eventName: "PreToolUse", task: "Read the Serai architecture",
  toolName: "hub_get_context", toolInput: {}, noSkillReason: "Offline fixture"
};

export interface TailWorkerResult {
  version: "serai.cold-tail-worker.v1";
  scenario: TailScenario;
  pid: number;
  outcome: "completed" | "operation-error";
  operationMs: number | null;
  outputBytes: number | null;
  functionalOk: boolean;
  cpuUserMs: number;
  cpuSystemMs: number;
  maxRssBytes: number;
}
