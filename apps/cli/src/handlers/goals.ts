import {
  listGoalProfilesForScope,
  listReadableGoalResourceLinksForScope,
  type HubStore,
  type UUID
} from "@serai/core";
import { CliInputError } from "../cli-problem.js";
import {
  assertGoalStatus,
  parseCsv,
  parseOptionalListLimit,
  parseMaybeJson,
  parseNumericMap,
  parseSourceWeightOverrides
} from "../cli-validators.js";

export interface GoalsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  goalStatusProvided?: boolean;
}

const GOALS_NEGATIVE_LIMIT_ERROR = "goals --limit must be a non-negative integer.";

export function handleGoalsCommand(input: GoalsCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "goals") {
    if ((typeof flags.limit === "number" || typeof flags.limit === "string") && Number(flags.limit) < 0) {
      throw new CliInputError(GOALS_NEGATIVE_LIMIT_ERROR, "INVALID_TOOL_INPUT");
    }
    const limit = parseOptionalListLimit(flags.limit);
    const goals = listGoalProfilesForScope(runtimeStore.snapshot(), workspaceId, projectId)
      .filter((goal) => !input.goalStatusProvided || goal.status === String(flags.goalStatus))
      .slice(0, limit);
    return {
      goals,
      links: flags.resourceId
        ? listReadableGoalResourceLinksForScope(runtimeStore.snapshot(), {
          workspaceId,
          projectId,
          actorId,
          goalId: String(flags.resourceId)
        })
          .slice(0, limit)
        : undefined
    };
  }

  if (command === "goal") {
    return runtimeStore.createGoalProfile({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId: flags.global ? undefined : projectId,
      actorId,
      name: flags.name ? String(flags.name) : "Agent goal",
      description: flags.description ? String(flags.description) : flags.content ? String(flags.content) : "",
      anchors: parseCsv(flags.anchor) ?? [],
      sourceWeightOverrides: parseSourceWeightOverrides(flags.sourceWeights),
      toolBoosts: parseNumericMap(flags.toolBoosts),
      skillBoosts: parseNumericMap(flags.skillBoosts),
      status: assertGoalStatus(String(flags.goalStatus)),
      sourceReceiptIds: parseCsv(flags.sourceReceipt) ?? [],
      metadata: {
        generatedBy: "serai-cli"
      }
    });
  }

  if (command === "goal-update") {
    return runtimeStore.updateGoalProfile({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId: flags.global ? undefined : projectId,
      actorId,
      goalId: String(flags.goal ?? flags.resourceId ?? ""),
      name: flags.name ? String(flags.name) : undefined,
      description: flags.description !== undefined
        ? String(flags.description)
        : flags.content !== undefined ? String(flags.content) : undefined,
      anchors: parseCsv(flags.anchor),
      mergeAnchors: true,
      sourceWeightOverrides: parseSourceWeightOverrides(flags.sourceWeights),
      toolBoosts: parseNumericMap(flags.toolBoosts),
      skillBoosts: parseNumericMap(flags.skillBoosts),
      status: input.goalStatusProvided ? assertGoalStatus(String(flags.goalStatus)) : undefined,
      metadata: flags.input ? (parseMaybeJson(String(flags.input)) as Record<string, unknown>) : undefined
    });
  }

  if (command === "goal-link") {
    return runtimeStore.linkResourceToGoal({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId: flags.global ? undefined : projectId,
      actorId,
      goalId: String(flags.goal ?? ""),
      resourceKind: String(flags.resourceKind ?? "memory"),
      resourceId: String(flags.resourceId ?? ""),
      boost: Number(flags.boost),
      source: "agent",
      sourceReceiptIds: parseCsv(flags.sourceReceipt) ?? [],
      metadata: flags.input ? (parseMaybeJson(String(flags.input)) as Record<string, unknown>) : undefined
    });
  }

  if (command === "goal-unlink") {
    return runtimeStore.unlinkResourceFromGoal({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId: flags.global ? undefined : projectId,
      actorId,
      goalId: String(flags.goal ?? ""),
      resourceKind: String(flags.resourceKind ?? "memory"),
      resourceId: String(flags.resourceId ?? "")
    });
  }

  throw new Error(`Unsupported goals command: ${command}`);
}
