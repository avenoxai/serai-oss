import { JoinInvitationError, type SeatRole } from "@serai/core";
import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError } from "../../../lib/actor-auth";
import { getDbClient } from "../../../lib/db";
import { readBoundedJsonBody } from "../../../lib/http-bounds";
import { flushRuntimeStore, loadRuntimeStore } from "../../../lib/runtime-store";
import { requireWebScope } from "../../../lib/scope-resolver";
import { bodyScopeTypeError } from "../../../lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

const INVITATION_BODY_MAX_BYTES = 16 * 1024;
const INVITATION_ROLES = new Set<SeatRole>(["owner", "admin", "editor", "operator", "viewer"]);
const INVITATION_STATUSES = new Set(["pending", "claimed", "expired", "revoked"]);

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function invitationErrorResponse(error: unknown): NextResponse {
  if (error instanceof WebAuthError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof JoinInvitationError) {
    const status = error.code === "invitation_forbidden" ? 403
      : error.code === "invitation_not_found" ? 404
        : error.code === "invitation_claimed" ? 409
          : 400;
    return NextResponse.json({ error: error.message, code: error.code }, { status });
  }
  logServerError("[join_invitations] failed", error);
  return NextResponse.json({ error: "Join invitation operation failed." }, { status: 500 });
}

/**
 * WEB-1b: the caller's own canonical scope for a caller-named workspace/project, resolved through
 * the session wall and the RLS-bound resolver BEFORE any service-role hydration. A workspace the
 * caller cannot see answers 403 "Workspace not found." exactly like a nonexistent one. An omitted
 * project stays omitted (null), so a workspace-level invitation is never pinned to a default project.
 */
async function invitationScope(
  db: Awaited<ReturnType<typeof getDbClient>>,
  workspaceId: string,
  projectId: string | undefined
): Promise<{ workspaceId: string; projectId: string | undefined }> {
  const scope = await requireWebScope(db, { workspaceId, projectId: projectId ?? null });
  return { workspaceId: scope.workspaceId, projectId: scope.projectId };
}

function requireOwnerOrAdmin(role: SeatRole | undefined): void {
  if (role !== "owner" && role !== "admin") {
    throw new WebAuthError(403, "Join invitations require an owner or admin role.");
  }
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const workspaceId = optionalString(params.get("workspaceId"));
  const projectId = optionalString(params.get("projectId"));
  const status = optionalString(params.get("status"));
  if (!workspaceId) {
    return NextResponse.json({ error: "workspaceId is required.", code: "workspace_required" }, { status: 400 });
  }
  if (status && !INVITATION_STATUSES.has(status)) {
    return NextResponse.json({ error: "status must be pending, claimed, expired, or revoked." }, { status: 400 });
  }

  try {
    const db = await getDbClient();
    // WEB-1b: the runtime store may use the service-role key, so resolve the caller's OWN scope
    // (session wall + RLS-bound lookup) before hydrating, and hydrate only that canonical scope.
    // authorizeWebViewer below still enforces the owner/admin role.
    const scope = await invitationScope(db, workspaceId, projectId);
    const store = await loadRuntimeStore(scope, { sections: ["workspace"] });
    const auth = await authorizeWebViewer(db, store.snapshot(), {
      ...scope,
      requestedActorId: "agent_codex"
    });
    requireOwnerOrAdmin(auth.viewer.role);
    const invitations = await store.listJoinInvitations({
      ...scope,
      actorId: auth.actorId,
      status: status as "pending" | "claimed" | "expired" | "revoked" | undefined
    });
    return NextResponse.json({ data: { invitations } });
  } catch (error) {
    return invitationErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: INVITATION_BODY_MAX_BYTES });
  if (parsed.error) return parsed.error;
  const body = parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)
    ? parsed.body as Record<string, unknown>
    : {};
  const workspaceId = optionalString(body.workspaceId);
  const projectId = optionalString(body.projectId);
  const roleValue = optionalString(body.seatRole) ?? "viewer";
  if (!workspaceId) {
    return NextResponse.json({ error: "workspaceId is required.", code: "workspace_required" }, { status: 400 });
  }
  // A non-string projectId is refused, not read as absent: absent mints a workspace-level invitation.
  const scopeError = bodyScopeTypeError(body);
  if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
  if (!INVITATION_ROLES.has(roleValue as SeatRole)) {
    return NextResponse.json({ error: "seatRole must be owner, admin, editor, operator, or viewer." }, { status: 400 });
  }
  if (body.ttlMinutes !== undefined && (!Number.isFinite(body.ttlMinutes) || Number(body.ttlMinutes) < 1)) {
    return NextResponse.json({ error: "ttlMinutes must be a positive number." }, { status: 400 });
  }

  try {
    const db = await getDbClient();
    const scope = await invitationScope(db, workspaceId, projectId);
    const store = await loadRuntimeStore(scope, { sections: ["workspace"] });
    const auth = await authorizeWebViewer(db, store.snapshot(), {
      ...scope,
      requestedActorId: "agent_codex",
      requireWrite: true
    });
    requireOwnerOrAdmin(auth.viewer.role);
    if (roleValue === "owner" && auth.viewer.role !== "owner") {
      throw new WebAuthError(403, "Only a workspace owner can mint an owner invitation.");
    }
    const invitation = await store.mintJoinInvitation({
      ...scope,
      seatRole: roleValue as SeatRole,
      positionId: optionalString(body.positionId),
      surface: optionalString(body.surface),
      inviteEmail: optionalString(body.inviteEmail),
      ttlMinutes: body.ttlMinutes === undefined ? undefined : Math.trunc(Number(body.ttlMinutes)),
      actorId: auth.actorId
    });
    await flushRuntimeStore(store);
    return NextResponse.json({ data: { invitation } }, { status: 201 });
  } catch (error) {
    return invitationErrorResponse(error);
  }
}
