import { NextResponse } from "next/server";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import {
  bodyScopeTypeError,
  firstRpcRow,
  fromDbWorkspaceMemberApiRow,
  toWorkspaceMemberApiRow,
  trimmedScopeValue,
  type DbWorkspaceMemberApiRow
} from "@/lib/workspace-api-services";
import { isUuid } from "@/lib/scope-refs";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

type GrantableMemberRole = "admin" | "editor" | "operator" | "viewer";

function isGrantableMemberRole(value: unknown): value is GrantableMemberRole {
  return value === "admin" || value === "editor" || value === "operator" || value === "viewer";
}

function ownerMemberBackendError(label: string, error: unknown, message: string) {
  logServerError(label, error);
  return NextResponse.json({ error: message }, { status: 400 });
}

// workspace_members.id is a uuid column. A non-uuid id cannot match a member, and handing it to the query
// or the RPC would fail with a type error that surfaces as the generic backend 400.
function memberNotFound() {
  return NextResponse.json({ error: "Workspace member not found." }, { status: 404 });
}

export async function GET(request: Request, context: { params: Promise<{ memberId: string }> }) {
  try {
    const { memberId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const url = new URL(request.url);
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: url.searchParams.get("workspaceId") ?? undefined,
      projectId: url.searchParams.get("projectId") ?? null
    });

    if (auth.source === "demo") {
      const member = auth.store.snapshot().members.find((item) => item.id === memberId && item.workspaceId === scope.workspaceId);
      if (!member) return NextResponse.json({ error: "Workspace member not found." }, { status: 404 });
      return NextResponse.json({ data: { source: "demo", member: toWorkspaceMemberApiRow(member) } });
    }

    if (!isUuid(memberId)) return memberNotFound();
    const result = await auth.client
      .from("workspace_members")
      .select("id, workspace_id, user_id, invite_email, role, status, invited_by, created_at, updated_at, disabled_at")
      .eq("id", memberId)
      .eq("workspace_id", scope.workspaceId)
      .maybeSingle();
    if (result.error) return ownerMemberBackendError("owner member load failed", result.error, "Could not load workspace member.");
    if (!result.data) return NextResponse.json({ error: "Workspace member not found." }, { status: 404 });
    return NextResponse.json({
      data: { source: "supabase", member: fromDbWorkspaceMemberApiRow(result.data as DbWorkspaceMemberApiRow) }
    });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ memberId: string }> }) {
  try {
    const { memberId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { workspaceId?: string; projectId?: string; role?: unknown };
    // A present non-string scope is refused: read as absent it would resolve the owner's first workspace.
    const scopeError = bodyScopeTypeError(body);
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    // The role is the only thing this endpoint changes, so a missing or unrecognised one is refused
    // here. Normalising it would default to "viewer" and silently demote the member.
    if (!isGrantableMemberRole(body.role)) {
      return NextResponse.json({ error: "role must be one of admin, editor, operator, or viewer." }, { status: 400 });
    }
    const role = body.role;
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: trimmedScopeValue(body.workspaceId),
      projectId: trimmedScopeValue(body.projectId) ?? null
    });

    if (auth.source === "demo") {
      const existing = auth.store.snapshot().members.find((item) => item.id === memberId && item.workspaceId === scope.workspaceId);
      if (!existing) return NextResponse.json({ error: "Workspace member not found." }, { status: 404 });
      if (existing.role === "owner") return NextResponse.json({ error: "Workspace ownership is controlled by workspaces.ownerId." }, { status: 400 });
      const member = auth.store.updateWorkspaceMember({ ...existing, role, updatedAt: new Date().toISOString() });
      const output = { member: toWorkspaceMemberApiRow(member) };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_change_member_role",
        request: { workspaceId: scope.workspaceId, projectId: scope.projectId, memberId, role },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt });
    }

    if (!isUuid(memberId)) return memberNotFound();

    const mutation = await auth.client.rpc("change_workspace_member_role_with_receipt", {
      target_workspace_id: scope.workspaceId,
      target_project_id: scope.projectId ?? null,
      target_member_id: memberId,
      target_role: role
    });
    if (mutation.error) {
      return ownerMemberBackendError("owner member role update failed", mutation.error, "Could not update workspace member.");
    }
    const rpc = firstRpcRow(mutation.data);
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_change_member_role",
      request: { workspaceId: scope.workspaceId, projectId: scope.projectId, memberId, role },
      output: { member: rpc.member, domainReceipt: rpc.receipt }
    });
    return NextResponse.json({ data: { source: "supabase", member: rpc.member, domainReceipt: rpc.receipt }, receipt });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ memberId: string }> }) {
  try {
    const { memberId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { workspaceId?: string; projectId?: string; reason?: string };
    // A present non-string scope is refused: read as absent it would resolve the owner's first workspace.
    const scopeError = bodyScopeTypeError(body);
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const reason = typeof body.reason === "string" ? body.reason.trim() || undefined : undefined;
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: trimmedScopeValue(body.workspaceId),
      projectId: trimmedScopeValue(body.projectId) ?? null
    });

    if (auth.source === "demo") {
      const existing = auth.store.snapshot().members.find((item) => item.id === memberId && item.workspaceId === scope.workspaceId);
      if (!existing) return NextResponse.json({ error: "Workspace member not found." }, { status: 404 });
      if (existing.role === "owner") return NextResponse.json({ error: "Workspace ownership cannot be disabled through this route." }, { status: 400 });
      const now = new Date().toISOString();
      const member = auth.store.updateWorkspaceMember({ ...existing, status: "disabled", disabledAt: now, updatedAt: now });
      const output = { member: toWorkspaceMemberApiRow(member) };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_disable_member",
        request: { workspaceId: scope.workspaceId, projectId: scope.projectId, memberId, reason },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt });
    }

    if (!isUuid(memberId)) return memberNotFound();

    const mutation = await auth.client.rpc("disable_workspace_member_with_receipt", {
      target_workspace_id: scope.workspaceId,
      target_project_id: scope.projectId ?? null,
      target_member_id: memberId,
      target_reason: reason ?? null
    });
    if (mutation.error) {
      return ownerMemberBackendError("owner member disable failed", mutation.error, "Could not disable workspace member.");
    }
    const rpc = firstRpcRow(mutation.data);
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_disable_member",
      request: { workspaceId: scope.workspaceId, projectId: scope.projectId, memberId, reason },
      output: { member: rpc.member, domainReceipt: rpc.receipt }
    });
    return NextResponse.json({ data: { source: "supabase", member: rpc.member, domainReceipt: rpc.receipt }, receipt });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
