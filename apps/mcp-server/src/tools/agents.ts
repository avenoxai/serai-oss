import { authenticateMcpRequest } from "../auth.js";
import { toolInputError } from "../errors.js";
import { buildAgentConnectionContract, buildAgentDirectory, createFeatureCheckpoint, evaluateRunLiveness, recordAgentHeartbeatOnStore, resolveActorAccess } from "@serai/core";
import type { AgentSurface } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  jsonResponse,
  presenceStatusSchema,
  registerTool,
} from "../server-context.js";

/** agents domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerAgentsTools(): void {


registerTool(
  "hub_list_agents",
  "List scoped agent identities. First page: default limit 200, max 1000; total counts scoped agents. No cursor.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const agents = buildAgentDirectory(handlerContext.store.snapshot(), auth.workspaceId, input.projectId);
    return jsonResponse({ agents: agents.slice(0, input.limit ?? 200), total: agents.length });
  }
);


registerTool(
  "hub_identify_agent",
  "Return the canonical label, inherited permissions, and connection contract for an agent identity.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = auth.actorId ?? input.actorId;
    const actor = handlerContext.store.snapshot().actors.find((item) => item.workspaceId === auth.workspaceId && item.id === actorId);
    return jsonResponse({
      actor,
      actorAccess: resolveActorAccess(handlerContext.store.snapshot(), auth.workspaceId, actorId),
      contract: buildAgentConnectionContract({
        actor,
        surface: input.surface as AgentSurface
      })
    });
  }
);


registerTool(
  "hub_agent_heartbeat",
  "Record an agent presence heartbeat and return its connection contract plus a read-only pull-inbox (P3.R4): open handoffs targeting the actor, waiting_agent tasks assigned to it, and war-room events after sinceSequence (omit sinceSequence for no replay). The inbox is a view only — the agent decides whether to claim, load, or react.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    sessionId: z.string().optional().default("session_skeleton"),
    status: presenceStatusSchema.default("online"),
    sinceSequence: z.number().int().nonnegative().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = auth.actorId ?? input.actorId;
    const heartbeat = recordAgentHeartbeatOnStore({
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      surface: input.surface as AgentSurface,
      sessionId: input.sessionId,
      status: input.status,
      sinceSequence: input.sinceSequence,
      metadata: input.metadata
    });

    return jsonResponse(heartbeat);
  }
);


registerTool(
  "hub_evaluate_run_liveness",
  "P4.R6 dead-man liveness: evaluate whether a run with work still waiting on its agent has gone silent past the heartbeat interval. The host drives this on its own cadence and injects the clock; the pure evaluator only decides. When it returns checkpoint-and-escalate this tool MATERIALIZES the side effects, a feature checkpoint plus a non-terminal RunLivenessEscalated run event and an optional war-room event. It never self-triggers, never executes the agent's work, never flips an approval.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    runId: z.string(),
    sessionId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    intervalSeconds: z.number().int().positive().optional(),
    // Optional injected wall-clock (ISO). Omit to stamp at the host boundary.
    now: z.string().optional(),
    // Whether a stall also broadcasts to the per-project war room (needs a projectId).
    escalateToWarRoom: z.boolean().optional().default(true),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = auth.actorId ?? input.actorId;
    // Clock is read ONLY at the host boundary and injected into the pure evaluator.
    const nowMs = input.now === undefined ? Date.now() : Date.parse(input.now);
    // NaN compares false against the interval, which reads as "stalled" and escalates.
    if (Number.isNaN(nowMs)) {
      throw toolInputError("hub_evaluate_run_liveness now must be an ISO-8601 timestamp.");
    }
    const descriptor = evaluateRunLiveness({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      actorId,
      intervalSeconds: input.intervalSeconds ?? 60,
      nowMs
    });

    if (descriptor.action !== "checkpoint-and-escalate") {
      return jsonResponse({ descriptor, materialized: false });
    }

    const escalationIdempotencyKey = descriptor.escalationIdempotencyKey;
    const existingEscalation = escalationIdempotencyKey
      ? handlerContext.store.snapshot().runEvents.find(
          (event) =>
            event.runId === input.runId &&
            event.eventType === "RunLivenessEscalated" &&
            event.idempotencyKey === escalationIdempotencyKey
        )
      : undefined;
    if (existingEscalation) {
      return jsonResponse({ descriptor, materialized: false, idempotentReplay: true, event: existingEscalation });
    }

    const checkpoint = handlerContext.store.createFeatureCheckpoint({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      name: descriptor.suggestedCheckpointName ?? `liveness-stall-${input.runId}`,
      description: descriptor.reason
    });

    const safePayload = {
      checkpointId: checkpoint.checkpoint.id,
      stalledSince: descriptor.stalledSince,
      openTaskCount: descriptor.openTaskCount
    };

    const event = handlerContext.store.recordRunEvent({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      actorId,
      surface: input.surface as AgentSurface,
      sessionId: input.sessionId,
      eventType: "RunLivenessEscalated",
      // Non-terminal: the run is parked for human attention, not failed/cancelled.
      status: "blocked",
      title: "Agent liveness escalated",
      safePayload,
      idempotencyKey: escalationIdempotencyKey
    });

    // The war-room level table (classifyWarRoomExecutionLogLevel) classifies on the `status` key
    // of the safe payload; without it a run parked for a human rendered at `info`, indistinguishable
    // from routine chatter. Same non-terminal `blocked` vocabulary as the sibling run event above —
    // no new string — which the table maps to `warn`.
    const warRoomSafePayload = { ...safePayload, status: "blocked" };

    const warRoomEvent =
      input.escalateToWarRoom && input.projectId
        ? handlerContext.store.emitWarRoomEvent({
            workspaceId: auth.workspaceId,
            projectId: input.projectId,
            actorId,
            sessionId: input.sessionId,
            eventType: "agent_liveness_escalated",
            surface: input.surface as AgentSurface,
            title: "Agent liveness escalated",
            safePayload: warRoomSafePayload,
            idempotencyKey: escalationIdempotencyKey ? `${escalationIdempotencyKey}:war-room` : undefined
          })
        : undefined;

    return jsonResponse({ descriptor, materialized: true, checkpoint, event, warRoomEvent });
  }
);

}
