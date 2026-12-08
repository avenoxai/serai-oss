import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import type { WorkspaceMember } from "@serai/core";
import { boundedIntegerParam } from "@/lib/http-bounds";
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
  normalizeWorkspaceMemberRole,
  toWorkspaceMemberApiRow,
  trimmedScopeValue,
  type DbWorkspaceMemberApiRow
} from "@/lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function ownerMembersBackendError(label: string, error: unknown, message: string) {
  logServerError(label, error);
  return NextResponse.json({ error: message }, { status: 400 });
}

export async function GET(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const url = new URL(request.url);
    const listLimit = boundedIntegerParam(url.searchParams.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: url.searchParams.get("workspaceId") ?? undefined,
      projectId: url.searchParams.get("projectId") ?? null
    });

    if (auth.source === "demo") {
      const members = auth.store
        .snapshot()
        .members.filter((member) => member.workspaceId === scope.workspaceId)
        .slice(0, listLimit)
        .map(toWorkspaceMemberApiRow);
      return NextResponse.json({ data: { source: "demo", workspaceId: scope.workspaceId, members } });
    }

    const result = await auth.client
      .from("workspace_members")
      .select("id, workspace_id, user_id, invite_email, role, status, invited_by, created_at, updated_at, disabled_at")
      .eq("workspace_id", scope.workspaceId)
      .order("created_at", { ascending: true })
      .limit(listLimit);
    if (result.error) return ownerMembersBackendError("owner members list failed", result.error, "Could not list workspace members.");
    const members = ((result.data ?? []) as DbWorkspaceMemberApiRow[]).map(fromDbWorkspaceMemberApiRow);
    return NextResponse.json({ data: { source: "supabase", workspaceId: scope.workspaceId, members } });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as {
      workspaceId?: string;
      projectId?: string;
      userId?: string;
      inviteEmail?: string;
      role?: string;
    };
    // A present non-string scope is refused: read as absent it would resolve the owner's first workspace.
    const scopeError = bodyScopeTypeError(body);
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const userId = typeof body.userId === "string" ? body.userId.trim() || undefined : undefined;
    const inviteEmail = typeof body.inviteEmail === "string" ? body.inviteEmail.trim().toLowerCase() || undefined : undefined;
    if (!userId && !inviteEmail) {
      return NextResponse.json({ error: "userId or inviteEmail is required." }, { status: 400 });
    }
    const role = normalizeWorkspaceMemberRole(body.role);
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: trimmedScopeValue(body.workspaceId),
      projectId: trimmedScopeValue(body.projectId) ?? null
    });

    if (auth.source === "demo") {
      const now = new Date().toISOString();
      const member: WorkspaceMember = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        userId,
        inviteEmail,
        role,
        status: "invited",
        invitedBy: auth.ownerId,
        createdAt: now
      };
      auth.store.appendWorkspaceMember(member);
      const output = { member: toWorkspaceMemberApiRow(member) };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_invite_member",
        request: { workspaceId: scope.workspaceId, projectId: scope.projectId, userId, inviteEmail, role },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt }, { status: 201 });
    }

    const mutation = await auth.client.rpc("invite_workspace_member_with_receipt", {
      target_workspace_id: scope.workspaceId,
      target_project_id: scope.projectId ?? null,
      target_user_id: userId ?? null,
      target_invite_email: inviteEmail ?? null,
      target_role: role
    });
    if (mutation.error) {
      // 23505 = unique_violation: the same answer POST /api/members gives for a duplicate invite.
      if ((mutation.error as { code?: string | null }).code === "23505") {
        logServerError("owner member invite failed", mutation.error);
        return NextResponse.json({ error: "Workspace member already exists." }, { status: 409 });
      }
      return ownerMembersBackendError("owner member invite failed", mutation.error, "Could not invite workspace member.");
    }
    const rpc = firstRpcRow(mutation.data);
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_invite_member",
      request: { workspaceId: scope.workspaceId, projectId: scope.projectId, userId, inviteEmail, role },
      output: { member: rpc.member, domainReceipt: rpc.receipt }
    });
    return NextResponse.json(
      { data: { source: "supabase", member: rpc.member, domainReceipt: rpc.receipt }, receipt },
      { status: 201 }
    );
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
