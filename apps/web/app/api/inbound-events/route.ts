import { NextResponse, type NextRequest } from "next/server";
import {
  dashboardSurfaces,
  isDashboardSurface,
  isInboundEventStatus,
  parseDashboardLimit,
  recordInboundEventAndDispatchRecord,
  triggerDashboardRecord,
  type RecordInboundEventDaoInput
} from "../../../lib/dao/triggers";
import { WebAuthError } from "../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../lib/http-bounds";
import { scopeFromRequest } from "../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";
const INBOUND_EVENT_BODY_MAX_BYTES = 64 * 1024;

function objectBody(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const orphanedRaw = params.get("orphaned");
  const rawStatus = params.get("status");
  try {
    const result = await triggerDashboardRecord({
      workspaceId: params.get("workspaceId") ?? undefined,
      projectId: params.get("projectId") ?? undefined,
      actorId: params.get("actorId") ?? undefined,
      sourceProvider: params.get("sourceProvider") ?? undefined,
      sourceEvent: params.get("sourceEvent") ?? undefined,
      inboundStatus: isInboundEventStatus(rawStatus) ? rawStatus : undefined,
      orphaned: orphanedRaw === "true" ? true : orphanedRaw === "false" ? false : undefined,
      limit: parseDashboardLimit(params.get("limit"))
    });
    return NextResponse.json({ source: result.source, inboundEvents: result.inboundEvents, outcomeTrail: result.outcomeTrail }, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Unable to list inbound events." }, { status: 400 });
  }
}

function parseInboundInput(value: unknown, requestScope: ReturnType<typeof scopeFromRequest>): RecordInboundEventDaoInput | { error: string; status?: number } {
  const body = objectBody(value);
  if (!body) return { error: "Expected a JSON object." };
  const sourceProvider = typeof body.sourceProvider === "string" ? body.sourceProvider.trim() : "";
  const sourceEvent = typeof body.sourceEvent === "string" ? body.sourceEvent.trim() : "";
  if (!sourceProvider || !sourceEvent) return { error: "sourceProvider and sourceEvent are required." };
  if (body.surface !== undefined && !isDashboardSurface(body.surface)) {
    return { error: `surface must be one of: ${dashboardSurfaces.join(", ")}.` };
  }
  if (body.status !== undefined && !isInboundEventStatus(body.status)) {
    return { error: "status must be received, queued, dispatched, failed, or discarded." };
  }
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof body.actorId === "string" ? body.actorId : undefined,
    surface: typeof body.surface === "string" ? body.surface as RecordInboundEventDaoInput["surface"] : undefined,
    triggerId: typeof body.triggerId === "string" ? body.triggerId : undefined,
    sourceProvider,
    sourceEvent,
    externalEventId: typeof body.externalEventId === "string" ? body.externalEventId : undefined,
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    payload: body.payload,
    payloadRef: typeof body.payloadRef === "string" ? body.payloadRef : undefined,
    safePayload: objectBody(body.safePayload),
    status: body.status as RecordInboundEventDaoInput["status"],
    metadata: objectBody(body.metadata)
  };
}

export async function POST(request: NextRequest) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: INBOUND_EVENT_BODY_MAX_BYTES, emptyBody: undefined });
  if (parsed.error) return parsed.error;
  const input = parseInboundInput(parsed.body, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: input.status ?? 400 });
  try {
    // ADR adr-operations-layer-v1 §3.3: dispatch on record — a matching active trigger with a
    // target materializes a claimable triggered-run task; orphaned/target-less events stay
    // record-only (dispatched:false). Same auth/validation/response shape, plus the honest
    // dispatch outcome (dispatched + materialized task) in the body.
    const result = await recordInboundEventAndDispatchRecord(input);
    return NextResponse.json(result, { status: result.idempotent ? 200 : 201 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Unable to record inbound event." }, { status: 400 });
  }
}
