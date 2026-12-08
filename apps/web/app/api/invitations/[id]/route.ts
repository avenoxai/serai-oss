import { JoinInvitationError, type SeatRole } from "@serai/core";
import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError } from "../../../../lib/actor-auth";
import { getDbClient } from "../../../../lib/db";
import { flushRuntimeStore, loadRuntimeStore } from "../../../../lib/runtime-store";
import { isUuid } from "../../../../lib/scope-refs";
import { requireWebScope } from "../../../../lib/scope-resolver";
import { logServerError } from "@/lib/server-log";

function requireOwnerOrAdmin(role: SeatRole | undefined): void {
  if (role !== "owner" && role !== "admin") {
    throw new WebAuthError(403, "Join invitations require an owner or admin role.");
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const search = new URL(request.url).searchParams;
  const workspaceId = search.get("workspaceId")?.trim();
  const projectId = search.get("projectId")?.trim() || undefined;
  if (!workspaceId) {
    return NextResponse.json({ error: "workspaceId is required.", code: "workspace_required" }, { status: 400 });
  }

  try {
    const db = await getDbClient();
    // WEB-1b: resolve the caller's OWN scope (session wall + RLS-bound lookup) before the
    // service-role store touches tenant state, and hydrate only that canonical scope.
    const resolved = await requireWebScope(db, { workspaceId, projectId: projectId ?? null });
    const scope = { workspaceId: resolved.workspaceId, projectId: resolved.projectId };
    const store = await loadRuntimeStore(scope, { sections: ["workspace"] });
    const auth = await authorizeWebViewer(db, store.snapshot(), {
      ...scope,
      requestedActorId: "agent_codex",
      requireWrite: true
    });
    requireOwnerOrAdmin(auth.viewer.role);
    // join_invitations.id is a uuid (minted with randomUUID): a non-uuid id cannot match an invitation,
    // and the revoke RPC would fail with a type error that surfaces as the generic 500. The check sits
    // after the owner/admin wall so a caller without it still gets 403 for any id.
    if (!isUuid(id)) throw new JoinInvitationError("invitation_not_found");
    const invitation = await store.revokeJoinInvitation({
      invitationId: id,
      workspaceId: scope.workspaceId,
      actorId: auth.actorId
    });
    await flushRuntimeStore(store);
    return NextResponse.json({ data: { invitation } });
  } catch (error) {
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
    logServerError("[join_invitation_revoke] failed", error);
    return NextResponse.json({ error: "Could not revoke this join invitation." }, { status: 500 });
  }
}
