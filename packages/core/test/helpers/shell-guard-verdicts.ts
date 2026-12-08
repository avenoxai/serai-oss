import * as fixtures from "../../src/fixtures.js";
import * as fleet from "../../src/fleet-lanes.js";
import * as harness from "../../src/harness-enforcement.js";
import * as inspectors from "../../src/tool-inspectors.js";
import type { HookEvaluationInput } from "../../src/types.js";

export const currentGuardModules = { fixtures, fleet, harness, inspectors };
export type GuardModules = typeof currentGuardModules;

/** Commands are input data only. Fresh datasets keep receipts and lane identities isolated. */
export function shellGuardVerdicts(command: string, modules: GuardModules = currentGuardModules) {
  const input: HookEvaluationInput = {
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    surface: "codex", eventName: "PreToolUse", cwd: "/repo",
    toolName: "exec_command", toolInput: { cmd: command }
  };
  const classify = (laneRole?: "librarian" | "executor") => {
    const dataset = modules.fixtures.createDemoDataset();
    const taskId = "task_shell_differential";
    if (laneRole) {
      const now = "2026-03-01T00:00:00.000Z";
      dataset.workflowTasks.push({
        id: taskId, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
        kind: "delegation", status: "running", title: "shell differential fixture",
        laneClaims: laneRole === "executor" ? ["docs/**"] : [],
        actorId: "agent_codex", assignedActorId: "agent_codex", assignedSurface: "codex",
        safeInput: {}, metadata: modules.fleet.resolveFleetLanePolicy({ laneRole }).metadata,
        sourceReceiptIds: [], createdAt: now, updatedAt: now
      });
    }
    const result = modules.harness.classifyHarnessPreTool(dataset, {
      ...input, ...(laneRole ? { taskId } : {})
    }, { ...modules.harness.defaultHarnessEnforcementConfig, mode: laneRole ? "advisory" : "binding" });
    return { permission: result.permission, category: result.category };
  };
  const config = modules.harness.classifyShellHarnessConfigWrite(input.toolName!, input.toolInput, {
    ...modules.harness.defaultHarnessEnforcementConfig, mode: "binding"
  }, { cwd: "/repo" });
  const post = modules.harness.classifyPostToolUseBypass(modules.fixtures.createDemoDataset(), {
    ...input, eventName: "PostToolUse"
  });
  const inspection = modules.inspectors.inspectToolInvocation({
    dataset: modules.fixtures.createDemoDataset(), workspaceId: "ws_demo", projectId: "proj_serai",
    actorId: "agent_codex", surface: "codex", toolName: "exec_command", toolInput: input.toolInput,
    inputHash: "shell-differential", options: { cwd: "/repo" }, now: "2026-03-01T00:00:00.000Z"
  });
  return {
    binding: classify(), readOnly: classify("librarian"), docs: classify("executor"),
    config: config?.category ?? null, post: post?.bypassKind ?? null,
    inspection: inspection.results.map(({ inspector, signal }) => ({ inspector, signal }))
  };
}

export function compactShellGuardVerdicts(command: string, modules: GuardModules = currentGuardModules) {
  const verdicts = shellGuardVerdicts(command, modules);
  const decision = ({ permission, category }: typeof verdicts.binding) => `${permission}/${category}`;
  return {
    binding: decision(verdicts.binding), readOnly: decision(verdicts.readOnly), docs: decision(verdicts.docs),
    config: verdicts.config, post: verdicts.post,
    inspection: verdicts.inspection.map(({ inspector, signal }) => `${inspector}/${signal}`)
  };
}
