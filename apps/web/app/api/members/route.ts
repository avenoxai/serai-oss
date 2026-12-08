import { randomUUID } from "node:crypto";
import { createReceipt, demoDataset, resolveSeatTemplate, seatRoleRank, seatTemplateKeySlug, sha256, systemSeatTemplates } from "@serai/core";
import type { SeatRole } from "@serai/core";
import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError, withWebMutationAuth } from "../../../lib/actor-auth";
import { getMembersDashboard, type MembersDashboard } from "../../../lib/dao/dashboard";
import { getDbClient, type DbClient } from "../../../lib/db";
import { boundedIntegerParam, readBoundedJsonBody } from "../../../lib/http-bounds";
import { getRequestDbClient } from "../../../lib/request-context";
import { scopeFromRequest } from "../../../lib/request-scope";
import { loadRuntimeStoreSnapshot } from "../../../lib/runtime-store";
import { requireWebScope, resolveWebScope } from "../../../lib/scope-resolver";
import {
  firstRpcRow,
  isGrantableWorkspaceMemberRole,
  normalizeWorkspaceMemberRole,
  resolveWorkspaceProjectMutationScope,
  trimmedScopeValue
} from "../../../lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

type BackendError = {
  code?: string | null;
  message?: string;
};

function backendErrorResponse(
  label: string,
  error: BackendError,
  clientMessage: string,
  options: { status?: number; duplicateMessage?: string } = {}
) {
  logServerError(label, error);
  if (error.code === "23505" && options.duplicateMessage) {
    return NextResponse.json({ error: options.duplicateMessage }, { status: 409 });
  }
  return NextResponse.json({ error: clientMessage }, { status: options.status ?? 400 });
}

function memberDashboardErrorResponse(message: string, status?: number) {
  if (status === 401 || status === 403) {
    return NextResponse.json({ error: message }, { status });
  }
  logServerError("Members dashboard load failed", message);
  return NextResponse.json({ error: "Could not load members." }, { status: 503 });
}

function demoReceipt(input: {
  workspaceId: string;
  projectId?: string;
  toolName: string;
  output: unknown;
  request: Record<string, unknown>;
}) {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: "agent_codex",
    toolName: input.toolName,
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(input.output),
    input: input.request
  });
}

async function resolveLiveMemberMutationScope(
  db: Extract<DbClient, { kind: "supabase" }>,
  input: { workspaceId: string; projectId?: string }
): Promise<
  | { kind: "ok"; workspaceId: string; projectId?: string }
  | { kind: "error"; response: NextResponse }
> {
  let resolved: Awaited<ReturnType<typeof resolveWebScope>>;
  try {
    resolved = await resolveWebScope(db, {
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null
    });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return {
        kind: "error",
        response: NextResponse.json({ error: error.message }, { status: error.status })
      };
    }
    throw error;
  }
  if ("error" in resolved) {
    return {
      kind: "error",
      response: NextResponse.json(
        { error: resolved.error },
        { status: resolved.error === "Authentication required." ? 401 : 400 }
      )
    };
  }
  return { kind: "ok", workspaceId: resolved.workspaceId, projectId: resolved.projectId };
}

async function memberMutationAuthError(input: {
  workspaceId: string;
  projectId?: string;
}): Promise<NextResponse | undefined> {
  try {
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, {
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null
    });
    const authStore = await loadRuntimeStoreSnapshot(scope, { sections: ["kernel"] });
    await withWebMutationAuth(db, authStore.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
    return undefined;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}

function memberResponseForRole(member: MembersDashboard["members"][number], role: SeatRole | undefined) {
  if (role !== "viewer") return member;
  return {
    id: member.id,
    role: member.role,
    status: member.status,
    seatTemplateKey: member.seatTemplateKey,
    seatTemplateLabel: member.seatTemplateLabel,
    createdAt: member.createdAt
  };
}

export async function GET(request: Request) {
  const requestedScope = scopeFromRequest(request);
  let viewerRole: SeatRole | undefined;
  try {
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, requestedScope);
    const authStore = await loadRuntimeStoreSnapshot(scope, { sections: ["kernel"] });
    const auth = await authorizeWebViewer(db, authStore.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
    viewerRole = auth.viewer.role;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
  const params = new URL(request.url).searchParams;
  const limit = boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
  const result = await getMembersDashboard(requestedScope);
  if (result.kind === "error") {
    return memberDashboardErrorResponse(result.message, result.status);
  }
  return NextResponse.json({
    data: {
      ...result.data,
      members: result.data.members.slice(0, limit).map((member) => memberResponseForRole(member, viewerRole))
    }
  });
}

export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    workspaceId?: string;
    projectId?: string;
    userId?: string;
    inviteEmail?: string;
    role?: string;
    seatTemplateKey?: string;
  };
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const { workspaceId, projectId } = scope;
  const userId = trimmedScopeValue(body.userId);
  const inviteEmail = trimmedScopeValue(body.inviteEmail)?.toLowerCase();
  const seatTemplateKey = trimmedScopeValue(body.seatTemplateKey);
  const explicitRole = typeof body.role === "string" ? normalizeWorkspaceMemberRole(body.role) : undefined;
  if (!workspaceId || (!userId && !inviteEmail)) {
    return NextResponse.json({ error: "workspaceId and userId or inviteEmail are required." }, { status: 400 });
  }
  // The position caps the invited role, so a present seatTemplateKey that is not a string is refused
  // rather than read as "no position" (which would drop the cap). Absent or null means none.
  const rawSeatTemplateKey: unknown = body.seatTemplateKey;
  if (rawSeatTemplateKey !== undefined && rawSeatTemplateKey !== null && typeof rawSeatTemplateKey !== "string") {
    return NextResponse.json({ error: "Seat template key must be a string." }, { status: 400 });
  }

  const db = await getDbClient();
  if (db.kind === "demo") {
    const authError = await memberMutationAuthError({ workspaceId, projectId });
    if (authError) return authError;
    const result = await getMembersDashboard({ workspaceId, projectId });
    if (result.kind === "error") {
      return memberDashboardErrorResponse(result.message, result.status);
    }
    // A chosen position sets the starting role (unless the caller passed an explicit
    // role).
    const position = seatTemplateKey ? resolveSeatTemplate(demoDataset, workspaceId, seatTemplateKey) : undefined;
    // A selected position is a ceiling, not just a starting value: mirror core's
    // onboarding clamp (seat-templates.ts onboardSeatFromTemplateOnStore, which throws
    // when the applied role outranks the position base). An explicit role may pick a
    // LOWER role than the position, but must never escalate above its base role.
    let demoRole = normalizeWorkspaceMemberRole(explicitRole ?? position?.baseRole);
    if (position && seatRoleRank[demoRole as SeatRole] > seatRoleRank[position.baseRole]) {
      demoRole = normalizeWorkspaceMemberRole(position.baseRole);
    }
    const now = new Date().toISOString();
    return NextResponse.json({
      data: {
        ...result.data,
        members: [
          {
            id: randomUUID(),
            userId,
            inviteEmail,
            role: demoRole,
            status: "invited",
            seatTemplateKey: position?.key ?? seatTemplateKey,
            seatTemplateLabel: position?.label,
            createdAt: now
          },
          ...result.data.members
        ]
      },
      receipt: demoReceipt({
        workspaceId,
        projectId,
        toolName: "hub_invite_member",
        output: { userId, inviteEmail, role: demoRole, seatTemplateKey },
        request: { workspaceId, projectId, userId, inviteEmail, role: demoRole, seatTemplateKey }
      })
    });
  }

  const liveScope = await resolveLiveMemberMutationScope(db, { workspaceId, projectId });
  if (liveScope.kind === "error") return liveScope.response;
  const authError = await memberMutationAuthError(liveScope);
  if (authError) return authError;

  // Template keys are stored slugified (createSeatTemplate), so read the typed key the same way.
  const lookupKey = seatTemplateKey ? seatTemplateKeySlug(seatTemplateKey) || seatTemplateKey : undefined;
  const livePositionRow = lookupKey
    ? await db.client
      .from("seat_templates")
      .select("id, key, label, base_role, status")
      .eq("workspace_id", liveScope.workspaceId)
      .eq("key", lookupKey)
      .eq("status", "active")
      .limit(1)
      .maybeSingle()
    : undefined;
  if (livePositionRow?.error) {
    return backendErrorResponse("Seat template lookup failed", livePositionRow.error, "Could not resolve seat template.", {
      status: 503
    });
  }
  const livePosition = livePositionRow?.data
    ? {
      key: String(livePositionRow.data.key),
      label: String(livePositionRow.data.label),
      baseRole: normalizeWorkspaceMemberRole(livePositionRow.data.base_role)
    }
    : lookupKey
      ? systemSeatTemplates(liveScope.workspaceId, new Date().toISOString()).find((template) => template.key === lookupKey)
      : undefined;
  // A selected position is a ceiling, not just a starting value: mirror core's
  // onboarding clamp (seat-templates.ts onboardSeatFromTemplateOnStore, which throws
  // when the applied role outranks the position base). An explicit role may pick a
  // LOWER role than the position, but must never escalate above its base role.
  let liveRole = normalizeWorkspaceMemberRole(explicitRole ?? livePosition?.baseRole);
  if (livePosition && seatRoleRank[liveRole as SeatRole] > seatRoleRank[livePosition.baseRole]) {
    liveRole = normalizeWorkspaceMemberRole(livePosition.baseRole);
  }
  const mutation = await db.client.rpc("invite_workspace_member_with_receipt", {
    target_workspace_id: liveScope.workspaceId,
    target_project_id: liveScope.projectId ?? null,
    target_user_id: userId ?? null,
    target_invite_email: inviteEmail ?? null,
    target_role: liveRole,
    target_seat_template_key: livePosition?.key ?? seatTemplateKey ?? null
  });
  if (mutation.error) {
    return backendErrorResponse("Member invite RPC failed", mutation.error, "Could not invite member.", {
      duplicateMessage: "Workspace member already exists."
    });
  }

  const result = await getMembersDashboard({
    workspaceId: liveScope.workspaceId,
    projectId: liveScope.projectId ?? null
  });
  if (result.kind === "error") {
    return memberDashboardErrorResponse(result.message, result.status);
  }
  return NextResponse.json({ data: result.data, receipt: firstRpcRow(mutation.data).receipt });
}

export async function PATCH(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    workspaceId?: string;
    projectId?: string;
    memberId?: string;
    role?: unknown;
  };
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const { workspaceId, projectId } = scope;
  const memberId = trimmedScopeValue(body.memberId);
  if (!workspaceId || !memberId) {
    return NextResponse.json({ error: "workspaceId and memberId are required." }, { status: 400 });
  }
  // The role is the only thing this endpoint changes, so a missing or unrecognised one is refused
  // here, before any backend work. Normalising it would default to "viewer" and silently demote the
  // member. Same rule and wording as the owner API's member PATCH.
  if (!isGrantableWorkspaceMemberRole(body.role)) {
    return NextResponse.json({ error: "role must be one of admin, editor, operator, or viewer." }, { status: 400 });
  }
  const role = body.role;

  const db = await getDbClient();
  if (db.kind === "demo") {
    const authError = await memberMutationAuthError({ workspaceId, projectId });
    if (authError) return authError;
    const result = await getMembersDashboard({ workspaceId, projectId });
    if (result.kind === "error") {
      return memberDashboardErrorResponse(result.message, result.status);
    }
    const members = result.data.members.map((member) =>
      member.id === memberId && member.role !== "owner" ? { ...member, role } : member
    );
    return NextResponse.json({
      data: { ...result.data, members },
      receipt: demoReceipt({
        workspaceId,
        projectId,
        toolName: "hub_change_member_role",
        output: { memberId, role },
        request: { workspaceId, projectId, memberId, role }
      })
    });
  }

  const liveScope = await resolveLiveMemberMutationScope(db, { workspaceId, projectId });
  if (liveScope.kind === "error") return liveScope.response;
  const authError = await memberMutationAuthError(liveScope);
  if (authError) return authError;

  const mutation = await db.client.rpc("change_workspace_member_role_with_receipt", {
    target_workspace_id: liveScope.workspaceId,
    target_project_id: liveScope.projectId ?? null,
    target_member_id: memberId,
    target_role: role
  });
  if (mutation.error) {
    return backendErrorResponse("Member role update RPC failed", mutation.error, "Could not update member.");
  }

  const result = await getMembersDashboard({
    workspaceId: liveScope.workspaceId,
    projectId: liveScope.projectId ?? null
  });
  if (result.kind === "error") {
    return memberDashboardErrorResponse(result.message, result.status);
  }
  return NextResponse.json({ data: result.data, receipt: firstRpcRow(mutation.data).receipt });
}

export async function DELETE(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    workspaceId?: string;
    projectId?: string;
    memberId?: string;
    reason?: string;
  };
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const { workspaceId, projectId } = scope;
  const memberId = trimmedScopeValue(body.memberId);
  const reason = trimmedScopeValue(body.reason);
  if (!workspaceId || !memberId) {
    return NextResponse.json({ error: "workspaceId and memberId are required." }, { status: 400 });
  }

  const db = await getDbClient();
  if (db.kind === "demo") {
    const authError = await memberMutationAuthError({ workspaceId, projectId });
    if (authError) return authError;
    const result = await getMembersDashboard({ workspaceId, projectId });
    if (result.kind === "error") {
      return memberDashboardErrorResponse(result.message, result.status);
    }
    const members = result.data.members.map((member) =>
      member.id === memberId && member.role !== "owner" ? { ...member, status: "disabled" } : member
    );
    return NextResponse.json({
      data: { ...result.data, members },
      receipt: demoReceipt({
        workspaceId,
        projectId,
        toolName: "hub_disable_member",
        output: { memberId, status: "disabled" },
        request: { workspaceId, projectId, memberId, reason }
      })
    });
  }

  const liveScope = await resolveLiveMemberMutationScope(db, { workspaceId, projectId });
  if (liveScope.kind === "error") return liveScope.response;
  const authError = await memberMutationAuthError(liveScope);
  if (authError) return authError;

  const mutation = await db.client.rpc("disable_workspace_member_with_receipt", {
    target_workspace_id: liveScope.workspaceId,
    target_project_id: liveScope.projectId ?? null,
    target_member_id: memberId,
    target_reason: reason ?? null
  });
  if (mutation.error) {
    return backendErrorResponse("Member disable RPC failed", mutation.error, "Could not disable member.");
  }

  const result = await getMembersDashboard({
    workspaceId: liveScope.workspaceId,
    projectId: liveScope.projectId ?? null
  });
  if (result.kind === "error") {
    return memberDashboardErrorResponse(result.message, result.status);
  }
  return NextResponse.json({ data: result.data, receipt: firstRpcRow(mutation.data).receipt });
}
