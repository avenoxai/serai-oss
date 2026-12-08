import {
  listAgentHeartbeatsInDataset,
  upsertAgentHeartbeatInDataset,
  type ListAgentHeartbeatsInput
} from "../../agent-heartbeats.js";
import type { AgentHeartbeat } from "../../types.js";
import type { SupabaseStoreContext } from "../context.js";
import { deterministicUuid, isUuid, scopedRow, type DbRecord } from "../row-mappers.js";

export function mapAgentHeartbeatRow(row: DbRecord): AgentHeartbeat {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ...(row.project_id ? { projectId: String(row.project_id) } : {}),
    ownerId: String(row.owner_id),
    scope: String(row.scope) as AgentHeartbeat["scope"],
    actorId: String(row.actor_id),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    surface: String(row.surface) as AgentHeartbeat["surface"],
    status: String(row.status) as AgentHeartbeat["status"],
    connectionContract:
      row.connection_contract && typeof row.connection_contract === "object"
        ? row.connection_contract as Record<string, unknown>
        : {},
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : {},
    observedAt: String(row.observed_at)
  };
}

export function upsertAgentHeartbeat(ctx: SupabaseStoreContext, heartbeat: AgentHeartbeat): AgentHeartbeat {
  const saved = upsertAgentHeartbeatInDataset(ctx.dataset, heartbeat);
  ctx.enqueue(() => persistAgentHeartbeat(ctx, saved));
  return saved;
}

export function listAgentHeartbeats(
  ctx: SupabaseStoreContext,
  input: ListAgentHeartbeatsInput
): AgentHeartbeat[] {
  return listAgentHeartbeatsInDataset(ctx.dataset, input);
}

export async function persistAgentHeartbeat(ctx: SupabaseStoreContext, heartbeat: AgentHeartbeat): Promise<void> {
  const refs = await ctx.resolveActorRefs(heartbeat);
  const sessionId = await ctx.resolveSessionId(refs, refs.actorId, heartbeat.sessionId);
  await ctx.upsert(
    "agent_heartbeats",
    {
      id: isUuid(heartbeat.id)
        ? heartbeat.id
        : deterministicUuid(`agent-heartbeat:${refs.workspaceId}:${refs.actorId}:${heartbeat.surface}`),
      ...scopedRow(refs, heartbeat),
      actor_id: refs.actorId,
      session_id: sessionId ?? null,
      surface: heartbeat.surface,
      status: heartbeat.status,
      connection_contract: heartbeat.connectionContract,
      metadata: heartbeat.metadata,
      observed_at: heartbeat.observedAt
    },
    "workspace_id,actor_id,surface"
  );
}
