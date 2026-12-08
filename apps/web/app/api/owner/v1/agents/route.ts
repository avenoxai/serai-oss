import { NextResponse } from "next/server";
import { boundedIntegerParam } from "@/lib/http-bounds";
import {
  ownerApiErrorResponse,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function publicEnrollment(enrollment: {
  id: string;
  agentId: string;
  status: string;
  tokenPreview: string;
  claimExpiresAt?: string;
  claimedBy?: string;
  claimedWorkspaceId?: string;
  createdAt?: string;
  claimedAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
}) {
  return {
    id: enrollment.id,
    agentId: enrollment.agentId,
    status: enrollment.status,
    tokenPreview: enrollment.tokenPreview,
    claimExpiresAt: enrollment.claimExpiresAt,
    claimedBy: enrollment.claimedBy,
    claimedWorkspaceId: enrollment.claimedWorkspaceId,
    createdAt: enrollment.createdAt,
    claimedAt: enrollment.claimedAt,
    lastUsedAt: enrollment.lastUsedAt,
    revokedAt: enrollment.revokedAt
  };
}

export async function GET(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const url = new URL(request.url);
    const listLimit = boundedIntegerParam(url.searchParams.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: url.searchParams.get("workspaceId") ?? undefined,
      projectId: null
    });

    if (auth.source === "demo") {
      const enrollments = (await auth.store.listAgentEnrollments({ workspaceId: scope.workspaceId }))
        .filter((item) => item.status !== "revoked")
        .slice(0, listLimit)
        .map((item) => publicEnrollment({
          id: item.id,
          agentId: item.agentId,
          status: item.status,
          tokenPreview: item.tokenPreview,
          claimExpiresAt: item.claimExpiresAt,
          claimedBy: item.claimedBy,
          claimedWorkspaceId: item.claimedWorkspaceId,
          createdAt: item.createdAt,
          claimedAt: item.claimedAt,
          lastUsedAt: item.lastUsedAt,
          revokedAt: item.revokedAt
        }));
      return NextResponse.json({ data: { source: "demo", workspaceId: scope.workspaceId, agents: enrollments } });
    }

    const result = await auth.client
      .from("agent_enrollments")
      .select("id, agent_id, status, token_preview, claim_expires_at, claimed_by, claimed_workspace_id, created_at, claimed_at, last_used_at, revoked_at")
      .eq("claimed_workspace_id", scope.workspaceId)
      .neq("status", "revoked")
      .order("claimed_at", { ascending: false })
      .limit(listLimit);
    if (result.error) {
      logServerError("Owner agent list query failed", result.error);
      return NextResponse.json({ error: "Could not list agents." }, { status: 400 });
    }
    const agents = ((result.data ?? []) as Array<Record<string, unknown>>).map((row) =>
      publicEnrollment({
        id: String(row.id),
        agentId: String(row.agent_id),
        status: String(row.status),
        tokenPreview: String(row.token_preview),
        claimExpiresAt: row.claim_expires_at ? String(row.claim_expires_at) : undefined,
        claimedBy: row.claimed_by ? String(row.claimed_by) : undefined,
        claimedWorkspaceId: row.claimed_workspace_id ? String(row.claimed_workspace_id) : undefined,
        createdAt: row.created_at ? String(row.created_at) : undefined,
        claimedAt: row.claimed_at ? String(row.claimed_at) : undefined,
        lastUsedAt: row.last_used_at ? String(row.last_used_at) : undefined,
        revokedAt: row.revoked_at ? String(row.revoked_at) : undefined
      })
    );
    return NextResponse.json({ data: { source: "supabase", workspaceId: scope.workspaceId, agents } });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
