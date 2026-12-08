import { authenticateMcpRequest } from "../auth.js";
import {
  ingestHarnessRunReportOnStore,
  parseHarnessRunReport
} from "@serai/core";
import { refreshRunEventsForRead, type ListRunEventsInput } from "@serai/core/runs";
import type { AgentSurface, RiskLevel, SensitivityLevel } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  assertKnownHarnessReportScope,
  assertOptionalScopeMatch,
  authInputSchema,
  governedInvocationInputSchema,
  governedInvocationWithoutRunInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  resolveHarnessReportAuthBinding,
  riskSchema,
  runEventKindSchema,
  runStatusSchema,
  sensitivitySchema
} from "../server-context.js";

function governedRunIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed run mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** runs domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerRunsTools(): void {


registerTool(
  "hub_start_run",
  "Start a canonical governed run and write its first RunStarted event.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    title: z.string().optional(),
    task: z.string().optional(),
    safeSummary: z.record(z.unknown()).optional(),
    contextSnapshotId: z.string().optional(),
    contractHash: z.string().optional(),
    stateHash: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedRunIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.start_run", {
      surface: input.surface,
      sessionId: input.sessionId ?? "session_skeleton",
      title: input.title,
      task: input.task,
      idempotencyKey: input.idempotencyKey,
      safeSummary: input.safeSummary,
      contextSnapshotId: input.contextSnapshotId,
      contractHash: input.contractHash,
      stateHash: input.stateHash,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_append_run_event",
  "Append a safe, sequenced event to a canonical governed run timeline.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    runId: z.string(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.optional().default("mcp"),
    eventType: runEventKindSchema,
    status: runStatusSchema.optional(),
    title: z.string().optional(),
    safePayload: z.record(z.unknown()).optional(),
    payloadRef: z.string().optional(),
    risk: riskSchema.optional(),
    sensitivity: sensitivitySchema.optional(),
    toolName: z.string().optional(),
    receiptId: z.string().optional(),
    policyDecisionEventId: z.string().optional(),
    hookEventId: z.string().optional(),
    warRoomEventId: z.string().optional(),
    contextSnapshotId: z.string().optional(),
    contractHash: z.string().optional(),
    stateHash: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedRunIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.append_run_event", {
      runId: input.runId,
      surface: input.surface,
      sessionId: input.sessionId ?? "session_skeleton",
      eventType: input.eventType,
      status: input.status,
      title: input.title,
      safePayload: input.safePayload,
      payloadRef: input.payloadRef,
      risk: input.risk as RiskLevel | undefined,
      sensitivity: input.sensitivity as SensitivityLevel | undefined,
      toolName: input.toolName,
      receiptId: input.receiptId,
      approvalId: input.approvalId,
      policyDecisionEventId: input.policyDecisionEventId,
      hookEventId: input.hookEventId,
      warRoomEventId: input.warRoomEventId,
      contextSnapshotId: input.contextSnapshotId,
      contractHash: input.contractHash,
      stateHash: input.stateHash,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_list_run_events",
  "List canonical run events for a scoped run/session. With no cursor this returns the NEWEST `limit` events in scope, presented oldest-first; inside one run they are ordered by that run's own sequence, and across runs by occurredAt with (sequence, id) as tiebreaks. To page forward, take the LAST event of a page and pass its {occurredAt, sequence, id} back as `after` (the response's `nextCursor` is exactly that) — consecutive pages then neither skip nor repeat an event, even when timestamps tie. `sinceSequence` is the per-run cursor and is only meaningful together with `runId`.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    runId: z.string().optional(),
    actorId: z.string().optional(),
    // M3: run events are workspace/project-scoped, not actor-private. The caller's auth
    // actor is the authoritative SCOPE gate (auth.workspaceId), never an implicit timeline
    // filter — otherwise the MCP surface hides every other actor's events, diverging from
    // the CLI (which only narrows when `--actor` is passed). filterActorId is the explicit,
    // opt-in narrowing knob, and uses a distinct key so executeToolEntry's scope injection
    // (which overwrites `actorId` with the auth actor) cannot clobber it.
    filterActorId: z.string().optional(),
    surface: agentSurfaceSchema.optional(),
    sessionId: z.string().optional(),
    sinceSequence: z.number().int().nonnegative().optional(),
    // FW-F3: the CROSS-RUN forward cursor. All three fields are required because no pair of
    // them is total — bulk appends share an occurredAt and `sequence` restarts at 1 in every
    // run — so `id` is what keeps a page boundary inside a timestamp tie from dropping or
    // repeating the tied events.
    after: z
      .object({
        occurredAt: z.string(),
        sequence: z.number().int().nonnegative(),
        id: z.string()
      })
      .optional(),
    limit: z.number().int().positive().max(250).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const pageInput: ListRunEventsInput = {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      actorId: input.filterActorId,
      surface: input.surface as AgentSurface | undefined,
      sessionId: input.sessionId,
      sinceSequence: input.sinceSequence,
      after: input.after,
      limit: input.limit
    };
    await refreshRunEventsForRead(handlerContext.store, pageInput);
    const events = handlerContext.store.listRunEvents(pageInput);
    // Handed back so a caller pages forward without re-deriving the ordering triple itself.
    // Absent on an empty page: there is nothing new to resume from, and echoing the request's
    // own cursor would read as progress that did not happen.
    const last = events[events.length - 1];
    return jsonResponse({
      events,
      nextCursor: last ? { occurredAt: last.occurredAt, sequence: last.sequence, id: last.id } : undefined
    });
  }
);


registerTool(
  "hub_get_run_timeline",
  "Return a compact canonical run timeline with cursors and event counts.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    runId: z.string().optional(),
    actorId: z.string().optional(),
    // M3: see hub_list_run_events. Default to the full multi-actor timeline in scope;
    // narrow only when filterActorId is explicitly supplied.
    filterActorId: z.string().optional(),
    surface: agentSurfaceSchema.optional(),
    sessionId: z.string().optional(),
    sinceSequence: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(250).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse({
      timeline: handlerContext.store.getRunTimeline({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        runId: input.runId,
        actorId: input.filterActorId,
        surface: input.surface as AgentSurface | undefined,
        sessionId: input.sessionId,
        sinceSequence: input.sinceSequence,
        limit: input.limit
      })
    });
  }
);


registerTool(
  "hub_get_policy_timeline",
  "Return a joined policy timeline across hooks, run events, policy decisions, approvals, receipts, and harness reports.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    runId: z.string().optional(),
    actorId: z.string().optional(),
    // M3: see hub_list_run_events. The joined policy timeline spans every actor's hooks,
    // run events, policy decisions, approvals, and receipts in scope; narrow only when
    // filterActorId is explicitly supplied.
    filterActorId: z.string().optional(),
    surface: agentSurfaceSchema.optional(),
    sessionId: z.string().optional(),
    limit: z.number().int().positive().max(250).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse({
      timeline: handlerContext.store.getPolicyTimeline({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        runId: input.runId,
        actorId: input.filterActorId,
        surface: input.surface as AgentSurface | undefined,
        sessionId: input.sessionId,
        limit: input.limit
      })
    });
  }
);


registerTool(
  "hub_get_diagnostics_bundle",
  "Generate a scoped support-safe diagnostics bundle and record a diagnostics receipt.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    runId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.optional().default("mcp"),
    sessionId: z.string().optional().default("session_skeleton"),
    redactionPolicy: z.literal("support_safe").optional().default("support_safe"),
    limit: z.number().int().positive().max(250).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedRunIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.diagnostics", {
      projectId: input.projectId,
      runId: input.runId,
      actorId: auth.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      redactionPolicy: input.redactionPolicy,
      limit: input.limit
    });
  }
);


registerTool(
  "hub_finish_run",
  "Mark a canonical governed run as succeeded, failed, or cancelled and append the terminal event.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    runId: z.string(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.optional().default("mcp"),
    status: z.enum(["succeeded", "failed", "cancelled"]).default("succeeded"),
    summary: z.string().optional(),
    safeSummary: z.record(z.unknown()).optional(),
    receiptId: z.string().optional(),
    contextSnapshotId: z.string().optional(),
    contractHash: z.string().optional(),
    stateHash: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedRunIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.finish_run", {
      runId: input.runId,
      surface: input.surface,
      sessionId: input.sessionId ?? "session_skeleton",
      status: input.status,
      summary: input.summary,
      safeSummary: input.safeSummary,
      receiptId: input.receiptId,
      approvalId: input.approvalId,
      contextSnapshotId: input.contextSnapshotId,
      contractHash: input.contractHash,
      stateHash: input.stateHash,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_ingest_harness_run_report",
  "Ingest a harness-run-report.v1 object into the receipt ledger and War Room event stream.",
  {
    report: z.unknown(),
    idempotencyKey: z.string().optional(),
    riskLevel: riskSchema.optional(),
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    // P1.R5: skills loaded during the run, so the outcome tunes the loaded-skill weight.
    loadedSkillNames: z.array(z.string()).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const parsed = parseHarnessRunReport(input.report);
    if (!parsed.ok || !parsed.report) {
      throw new Error(`Invalid harness run report: ${parsed.errors.join("; ")}`);
    }
    const report = parsed.report;
    if (!report.projectId) {
      throw new Error("Invalid harness run report: projectId must be a non-empty string");
    }
    assertOptionalScopeMatch("workspaceId", input.workspaceId, report.workspaceId);
    assertOptionalScopeMatch("projectId", input.projectId, report.projectId);
    assertOptionalScopeMatch("actorId", input.actorId, report.actorId);
    authenticateMcpRequest({ ...input, workspaceId: report.workspaceId, actorId: report.actorId });
    assertKnownHarnessReportScope({
      workspaceId: report.workspaceId,
      projectId: report.projectId,
      actorId: report.actorId
    });
    const result = ingestHarnessRunReportOnStore(handlerContext.store, {
      report,
      idempotencyKey: input.idempotencyKey,
      riskLevel: input.riskLevel,
      expectedWorkspaceId: report.workspaceId,
      expectedProjectId: report.projectId,
      expectedActorId: report.actorId,
      loadedSkillNames: input.loadedSkillNames
    });
    return jsonResponse(result);
  },
  { authBinding: resolveHarnessReportAuthBinding }
);

}
