import { createGoalProfile, linkResourceToGoal, updateGoalProfile, unlinkResourceFromGoal } from "../goals.js";
import type { InMemoryHubStore } from "../store.js";
import { param, type DispatchOutcome, type GraphMutationHandler } from "./shared.js";

function goalProfileOutcome(
  store: InMemoryHubStore,
  result: ReturnType<typeof createGoalProfile>,
  verb: "Created" | "Updated"
): DispatchOutcome {
  const profile = store.appendGoalProfile(result.profile);
  const receipt = store.appendReceipt(result.receipt);
  return {
    receipt,
    applied: true,
    resourceKind: "goal-profile",
    resourceId: profile.id,
    resourceName: profile.name,
    snapshot: { ...profile },
    eventType: "workflow_state_changed",
    eventTitle: `${verb} goal ${profile.name}`
  };
}

function goalLinkOutcome(
  store: InMemoryHubStore,
  result: ReturnType<typeof linkResourceToGoal>,
  verb: "Linked" | "Unlinked"
): DispatchOutcome {
  const link = store.appendGoalResourceLink(result.link);
  const receipt = store.appendReceipt(result.receipt);
  return {
    receipt,
    applied: true,
    resourceKind: "goal-resource-link",
    resourceId: link.id,
    resourceName: `${link.resourceKind}:${link.resourceId}`,
    snapshot: { ...link },
    eventType: "workflow_state_changed",
    eventTitle: `${verb} ${link.resourceKind} ${verb === "Linked" ? "to" : "from"} goal`
  };
}

export const handleCreateGoal: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  const result = createGoalProfile({
    dataset: store.snapshot(),
    workspaceId,
    projectId,
    actorId,
    name: String(param(input, "name") ?? "Agent goal"),
    description: param<string>(input, "description"),
    anchors: param<string[]>(input, "anchors"),
    sourceWeightOverrides: param(input, "sourceWeightOverrides"),
    toolBoosts: param(input, "toolBoosts"),
    skillBoosts: param(input, "skillBoosts"),
    status: param(input, "status") ?? "active",
    sourceReceiptIds: param<string[]>(input, "sourceReceiptIds"),
    metadata: param(input, "metadata")
  });
  return goalProfileOutcome(store, result, "Created");
};

export const handleUpdateGoal: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  const result = updateGoalProfile({
    dataset: store.snapshot(),
    workspaceId,
    projectId,
    actorId,
    goalId: String(param(input, "goalId") ?? input.target?.id ?? ""),
    name: param<string>(input, "name"),
    description: param<string>(input, "description"),
    anchors: param<string[]>(input, "anchors"),
    mergeAnchors: param<boolean>(input, "mergeAnchors"),
    sourceWeightOverrides: param(input, "sourceWeightOverrides"),
    toolBoosts: param(input, "toolBoosts"),
    skillBoosts: param(input, "skillBoosts"),
    status: param(input, "status"),
    metadata: param(input, "metadata")
  });
  return goalProfileOutcome(store, result, "Updated");
};

export const handleLinkResourceToGoal: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  const result = linkResourceToGoal({
    dataset: store.snapshot(),
    workspaceId,
    projectId,
    actorId,
    goalId: String(param(input, "goalId") ?? input.target?.id ?? ""),
    resourceKind: String(param(input, "resourceKind") ?? "memory"),
    resourceId: String(param(input, "resourceId") ?? ""),
    boost: param<number>(input, "boost"),
    source: "agent",
    sourceReceiptIds: param<string[]>(input, "sourceReceiptIds"),
    metadata: param(input, "metadata")
  });
  return goalLinkOutcome(store, result, "Linked");
};

export const handleUnlinkResourceFromGoal: GraphMutationHandler = (store, input) => {
  const { workspaceId, projectId, actorId } = input;
  const result = unlinkResourceFromGoal({
    dataset: store.snapshot(),
    workspaceId,
    projectId,
    actorId,
    goalId: String(param(input, "goalId") ?? input.target?.id ?? ""),
    resourceKind: String(param(input, "resourceKind") ?? "memory"),
    resourceId: String(param(input, "resourceId") ?? "")
  });
  return goalLinkOutcome(store, result, "Unlinked");
};
