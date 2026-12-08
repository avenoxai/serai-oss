import { NextResponse, type NextRequest } from "next/server";
import {
  isAgentEventSurface,
  isInboundEventStatus,
  recordInboundEventRecord,
  type RecordInboundEventDaoInput
} from "../../../lib/dao/triggers";
import { WebAuthError } from "../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../lib/http-bounds";
import { scopeFromRequest } from "../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";
const AGENT_EVENT_BODY_MAX_BYTES = 64 * 1024;

const actorBySurface: Record<string, string> = {
  hermes: "agent_hermes",
  openclaw: "agent_openclaw",
  web: "agent_codex"
};

function objectBody(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseAgentEventInput(value: unknown, requestScope: ReturnType<typeof scopeFromRequest>): RecordInboundEventDaoInput | { error: string; status?: number } {
  const body = objectBody(value);
  if (!body) return { error: "Expected a JSON object." };
  const surface = body.surface ?? "web";
  if (!isAgentEventSurface(surface)) return { error: "surface must be hermes, openclaw, or web." };
  const sourceProvider = typeof body.sourceProvider === "string" && body.sourceProvider.trim()
    ? body.sourceProvider.trim()
    : surface === "web"
      ? "webhook"
      : surface;
  const sourceEvent = typeof body.sourceEvent === "string" ? body.sourceEvent.trim() : "";
  if (!sourceEvent) return { error: "sourceEvent is required." };
  if (body.status !== undefined && !isInboundEventStatus(body.status)) {
    return { error: "status must be received, queued, dispatched, failed, or discarded." };
  }
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };

  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof body.actorId === "string" ? body.actorId : actorBySurface[surface],
    surface,
    triggerId: typeof body.triggerId === "string" ? body.triggerId : undefined,
    sourceProvider,
    sourceEvent,
    externalEventId: typeof body.externalEventId === "string" ? body.externalEventId : undefined,
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    payload: body.payload,
    payloadRef: typeof body.payloadRef === "string" ? body.payloadRef : undefined,
    safePayload: objectBody(body.safePayload),
    status: body.status as RecordInboundEventDaoInput["status"],
    metadata: {
      source: "agent-events-api",
      runtimeSurface: surface,
      ...objectBody(body.metadata)
    }
  };
}

export async function POST(request: NextRequest) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: AGENT_EVENT_BODY_MAX_BYTES, emptyBody: undefined });
  if (parsed.error) return parsed.error;
  const input = parseAgentEventInput(parsed.body, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: input.status ?? 400 });
  try {
    const result = await recordInboundEventRecord(input);
    return NextResponse.json(result, { status: result.idempotent ? 200 : 201 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Unable to record agent event." }, { status: 400 });
  }
}
