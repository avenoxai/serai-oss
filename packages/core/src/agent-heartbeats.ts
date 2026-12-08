import type { AgentHeartbeat, AgentSurface, HubDataset, UUID } from "./types.js";

export interface ListAgentHeartbeatsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
}

export function agentHeartbeatKey(
  heartbeat: Pick<AgentHeartbeat, "workspaceId" | "actorId" | "surface">
): string {
  return `${heartbeat.workspaceId}:${heartbeat.actorId}:${heartbeat.surface}`;
}

/** Replace the latest observation for the bounded workspace+actor+surface key. */
export function upsertAgentHeartbeatInDataset(dataset: HubDataset, heartbeat: AgentHeartbeat): AgentHeartbeat {
  dataset.agentHeartbeats ??= [];
  const key = agentHeartbeatKey(heartbeat);
  const index = dataset.agentHeartbeats.findIndex((item) => agentHeartbeatKey(item) === key);
  if (index >= 0) dataset.agentHeartbeats[index] = heartbeat;
  else dataset.agentHeartbeats.push(heartbeat);
  return heartbeat;
}

export function listAgentHeartbeatsInDataset(
  dataset: HubDataset,
  input: ListAgentHeartbeatsInput
): AgentHeartbeat[] {
  return (dataset.agentHeartbeats ?? []).filter(
    (heartbeat) =>
      heartbeat.workspaceId === input.workspaceId &&
      (!input.projectId || heartbeat.projectId === input.projectId) &&
      (!input.actorId || heartbeat.actorId === input.actorId) &&
      (!input.surface || heartbeat.surface === input.surface)
  );
}
