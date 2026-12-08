import { NextResponse } from "next/server";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { isUuid } from "@/lib/scope-refs";
import { logServerError } from "@/lib/server-log";
import { bodyScopeTypeError } from "@/lib/workspace-api-services";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request, context: { params: Promise<{ enrollmentId: string }> }) {
  try {
    const { enrollmentId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { workspaceId?: string; reason?: string };
    const scopeError = bodyScopeTypeError({ workspaceId: body.workspaceId });
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    let workspaceId = body.workspaceId?.trim() || undefined;
    const reason = typeof body.reason === "string" ? body.reason.trim() || undefined : undefined;

    if (auth.source === "demo") {
      const enrollment = auth.store.snapshot().agentEnrollments.find((item) => item.id === enrollmentId);
      if (!enrollment) return NextResponse.json({ error: "Agent enrollment not found." }, { status: 404 });
      // T1-19: a claimed enrollment's revoke is scoped by its claimed workspace — the
      // caller's workspaceId cannot re-home the receipt to another workspace.
      if (enrollment.claimedWorkspaceId) {
        if (workspaceId && workspaceId !== enrollment.claimedWorkspaceId) {
          return NextResponse.json(
            { error: `Enrollment ${enrollmentId} is claimed by workspace ${enrollment.claimedWorkspaceId}; the supplied workspaceId does not match.` },
            { status: 409 }
          );
        }
        workspaceId = enrollment.claimedWorkspaceId;
      }
      if (!workspaceId) return NextResponse.json({ error: "workspaceId is required for unclaimed enrollment revocation." }, { status: 400 });
      const scope = await resolveOwnerApiScope(auth, { workspaceId, projectId: null });
      if (!enrollment.claimedWorkspaceId && enrollment.metadata?.enrolledBy !== auth.ownerId) {
        return NextResponse.json({ error: "Only the enrolling owner can revoke a pending enrollment." }, { status: 403 });
      }
      const revoked = await auth.store.revokeAgentEnrollment({
        enrollmentId,
        tokenHash: enrollment.claimedWorkspaceId ? undefined : enrollment.tokenHash,
        callerId: auth.ownerId
      });
      const output = {
        enrollment: {
          id: revoked.id,
          agentId: revoked.agentId,
          status: revoked.status,
          tokenPreview: revoked.tokenPreview,
          claimedWorkspaceId: revoked.claimedWorkspaceId,
          revokedAt: revoked.revokedAt
        }
      };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_revoke_agent",
        request: { workspaceId: scope.workspaceId, enrollmentId, reason },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt });
    }

    // agent_enrollments.id is a uuid column: a non-uuid id cannot match an enrollment, and the lookup
    // would fail with a type error that surfaces as the generic backend 400.
    if (!isUuid(enrollmentId)) return NextResponse.json({ error: "Agent enrollment not found." }, { status: 404 });

    const lookup = await auth.serviceClient
      .from("agent_enrollments")
      .select("claimed_workspace_id, status, metadata")
      .eq("id", enrollmentId)
      .maybeSingle();
    if (lookup.error) {
      logServerError("Owner agent revoke enrollment lookup failed", lookup.error);
      return NextResponse.json({ error: "Could not load agent enrollment." }, { status: 400 });
    }
    if (!lookup.data) return NextResponse.json({ error: "Agent enrollment not found." }, { status: 404 });
    const enrollmentRow = lookup.data as { claimed_workspace_id?: string | null; status: string; metadata?: Record<string, unknown> | null };
    // T1-19: for claimed enrollments the mutation revokes by claimed_workspace_id, so the
    // receipt scope MUST be that workspace — a caller-supplied workspaceId could otherwise
    // revoke workspace A while the audit receipt lands under workspace B.
    if (enrollmentRow.claimed_workspace_id) {
      if (workspaceId && workspaceId !== enrollmentRow.claimed_workspace_id) {
        return NextResponse.json(
          { error: `Enrollment ${enrollmentId} is claimed by workspace ${enrollmentRow.claimed_workspace_id}; the supplied workspaceId does not match.` },
          { status: 409 }
        );
      }
      workspaceId = enrollmentRow.claimed_workspace_id;
    }
    if (!workspaceId) return NextResponse.json({ error: "workspaceId is required for unclaimed enrollment revocation." }, { status: 400 });
    const scope = await resolveOwnerApiScope(auth, { workspaceId, projectId: null });
    if (enrollmentRow.claimed_workspace_id) {
      const mutation = await auth.client.rpc("revoke_agent_enrollment", {
        p_enrollment_id: enrollmentId,
        p_caller_id: null
      });
      if (mutation.error) {
        logServerError("Owner agent revoke RPC failed", mutation.error);
        return NextResponse.json({ error: "Could not revoke agent enrollment." }, { status: 400 });
      }
    } else {
      // The revoke_agent_enrollment RPC derives its authorization from claimed_workspace_id and
      // hard-rejects unclaimed enrollments, which left pending enrollments unrevokable from the
      // owner API. A pending enrollment's only durable human linkage is the enrolling owner
      // (metadata.enrolledBy, stamped by the enroll route), so authorize against that and revoke
      // through revoke_pending_agent_enrollment — it conditions on status = 'pending' (a
      // concurrent claim wins the race and falls back to 409), clears the claim-code material,
      // and tears down the provisional pen exactly like the token revoke path. The RPC also
      // returns the revoked row: the RLS readback below only exposes claimed rows, so a pending
      // revoke must not depend on it.
      if (enrollmentRow.metadata?.enrolledBy !== auth.ownerId) {
        return NextResponse.json({ error: "Only the enrolling owner can revoke a pending enrollment." }, { status: 403 });
      }
      const mutation = await auth.serviceClient.rpc("revoke_pending_agent_enrollment", {
        p_enrollment_id: enrollmentId,
        p_owner_id: auth.ownerId
      });
      if (mutation.error) {
        logServerError("Owner pending agent revoke RPC failed", mutation.error);
        return NextResponse.json({ error: "Could not revoke agent enrollment." }, { status: 400 });
      }
      const revokedRow = (Array.isArray(mutation.data) ? mutation.data[0] : mutation.data) as
        | Record<string, unknown>
        | undefined;
      if (!revokedRow) {
        return NextResponse.json({ error: "Enrollment is no longer pending; re-run revocation against its claimed workspace." }, { status: 409 });
      }
      const output = { enrollment: revokedRow };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_revoke_agent",
        request: { workspaceId: scope.workspaceId, enrollmentId, reason },
        output
      });
      return NextResponse.json({ data: { source: "supabase", ...output }, receipt });
    }
    const result = await auth.client
      .from("agent_enrollments")
      .select("id, agent_id, status, token_preview, claimed_workspace_id, revoked_at")
      .eq("id", enrollmentId)
      .maybeSingle();
    if (result.error) {
      logServerError("Owner revoked agent readback failed", result.error);
      return NextResponse.json({ error: "Could not load revoked agent enrollment." }, { status: 400 });
    }
    const output = { enrollment: result.data };
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_revoke_agent",
      request: { workspaceId: scope.workspaceId, enrollmentId, reason },
      output
    });
    return NextResponse.json({ data: { source: "supabase", ...output }, receipt });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
