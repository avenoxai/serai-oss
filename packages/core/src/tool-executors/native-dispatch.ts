import { buildAgentFirstContract } from "../agent-first.js";
import { workspaceJevScorerEnabled } from "../modes.js";
import { buildContextBundle } from "../context.js";
import { resolveMemoryProviderContext } from "../mem0.js";
import { resolveSoulContext } from "../soul.js";
import type { ToolExecutionInput } from "../tool-executors.js";
import { numberField, recordInput, stringField } from "./field-parsers.js";
import { nativeContextInput } from "./native-context.js";
import { handleContentRecords } from "./native-handlers/content-records.js";
import { handleGit } from "./native-handlers/git.js";
import { handleHandoffs } from "./native-handlers/handoffs.js";
import { handleIdentityConfig } from "./native-handlers/identity-config.js";
import { handleMemory } from "./native-handlers/memory.js";
import { handleOperationsDatasets } from "./native-handlers/operations-datasets.js";
import { handleSkills } from "./native-handlers/skills.js";
import { handleSharingRuns } from "./native-handlers/sharing-runs.js";
import { handleWorkflowDelegation } from "./native-handlers/workflow-delegation.js";

async function executeNativeMutation(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown> {
  const gitResult = await handleGit(input, toolInput);
  if (gitResult !== undefined) return gitResult;
  const skillResult = await handleSkills(input, toolInput);
  if (skillResult !== undefined) return skillResult;
  const sharingRunResult = await handleSharingRuns(input, toolInput);
  if (sharingRunResult !== undefined) return sharingRunResult;
  const workflowDelegationResult = await handleWorkflowDelegation(input, toolInput);
  if (workflowDelegationResult !== undefined) return workflowDelegationResult;
  const handoffsResult = await handleHandoffs(input, toolInput);
  if (handoffsResult !== undefined) return handoffsResult;
  const identityConfigResult = await handleIdentityConfig(input, toolInput);
  if (identityConfigResult !== undefined) return identityConfigResult;
  const memoryResult = await handleMemory(input, toolInput);
  if (memoryResult !== undefined) return memoryResult;
  const contentRecordsResult = await handleContentRecords(input, toolInput);
  if (contentRecordsResult !== undefined) return contentRecordsResult;
  const operationsDatasetsResult = await handleOperationsDatasets(input, toolInput);
  if (operationsDatasetsResult !== undefined) return operationsDatasetsResult;
  return undefined;
}

export async function executeNative(input: ToolExecutionInput): Promise<unknown> {
  const toolInput = recordInput(input.toolInput);
  switch (input.tool.name) {
    case "hub.get_context":
      return buildContextBundle(input.dataset, nativeContextInput(input));
    case "hub.get_agent_first_contract":
      return buildAgentFirstContract({
        surface: input.surface,
        actorId: input.actorId,
        projectId: input.projectId,
        typedScorerEnabled: workspaceJevScorerEnabled(input.dataset, input.workspaceId)
      });
    case "hub.get_memory_provider":
      return resolveMemoryProviderContext(input.dataset, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        limit: numberField(toolInput, "limit")
      });
    case "hub.plan_memory_offload":
      return resolveMemoryProviderContext(input.dataset, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        limit: numberField(toolInput, "limit")
      }).offloadPlan;
    case "hub.get_soul_context":
      return resolveSoulContext(input.dataset, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        surface: input.surface,
        lifecycle: stringField(toolInput, "lifecycle") as Parameters<typeof resolveSoulContext>[1]["lifecycle"] | undefined,
        limit: numberField(toolInput, "limit")
      });
    default:
      return executeNativeMutation(input, toolInput);
  }
}
