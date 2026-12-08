import { NextResponse, type NextRequest } from "next/server";
import {
  emitWarRoomEventRecord,
  isWarRoomEventType,
  isWorkflowLiveKind,
  isWorkflowLiveStatus
} from "../../../../lib/dao/war-room";
import { WebAuthError } from "../../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { scopeFromRequest } from "../../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";
const WAR_ROOM_EVENT_BODY_MAX_BYTES = 64 * 1024;

function domainErrorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : undefined;
  if (code === "23505" || /duplicate key value violates unique constraint/i.test(message)) {
    return NextResponse.json({ error: "Resource conflict." }, { status: 409 });
  }
  if (message === "Project not found." || message === "Workspace not found.") {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  return undefined;
}

export async function POST(request: NextRequest) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  const parsed = await readBoundedJsonBody(request, { maxBytes: WAR_ROOM_EVENT_BODY_MAX_BYTES });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as Record<string, unknown>;
  if (!isWarRoomEventType(body.eventType)) {
    return NextResponse.json({ error: "eventType must be a valid war room event type." }, { status: 400 });
  }
  if (typeof body.title !== "string" || !body.title) {
    return NextResponse.json({ error: "title is required." }, { status: 400 });
  }
  const scope = resolveWorkspaceProjectMutationScope(body, scopeFromRequest(request));
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  const liveItemRaw = body.liveItem as Record<string, unknown> | undefined;
  const liveItem =
    liveItemRaw && isWorkflowLiveKind(liveItemRaw.kind) && isWorkflowLiveStatus(liveItemRaw.status)
      ? {
          id: typeof liveItemRaw.id === "string" ? liveItemRaw.id : undefined,
          kind: liveItemRaw.kind,
          status: liveItemRaw.status,
          title: typeof liveItemRaw.title === "string" ? liveItemRaw.title : undefined
        }
      : undefined;
  try {
    const result = await emitWarRoomEventRecord({
      eventType: body.eventType,
      title: body.title,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: typeof body.actorId === "string" ? body.actorId : undefined,
      sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      safePayload: typeof body.safePayload === "object" && body.safePayload ? (body.safePayload as Record<string, unknown>) : undefined,
      receiptId: typeof body.receiptId === "string" ? body.receiptId : undefined,
      payloadRef: typeof body.payloadRef === "string" ? body.payloadRef : undefined,
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
      liveItem
    });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const domain = domainErrorResponse(error);
    if (domain) return domain;
    logServerError("[war_room_events] failed", error);
    return NextResponse.json({ error: "Unable to emit war room event." }, { status: 500 });
  }
}
