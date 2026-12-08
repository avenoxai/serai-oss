import { hashClaimCode, isValidClaimCodeShape } from "@serai/core";
import { NextResponse } from "next/server";
import { claimRpcErrorMessage } from "@/lib/agent-claim-error";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { bodyScopeTypeError } from "@/lib/workspace-api-services";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { workspaceId?: string; projectId?: string; claimCode?: string };
    const claimCode = typeof body.claimCode === "string" ? body.claimCode.trim() : "";
    if (!claimCode || !isValidClaimCodeShape(claimCode)) {
      return NextResponse.json({ error: "Enter a valid claim code (e.g. SERAI-AB23-CD45-EF67)." }, { status: 400 });
    }
    const scopeError = bodyScopeTypeError(body);
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const scope = await resolveOwnerApiScope(auth, { workspaceId: body.workspaceId?.trim() || undefined, projectId: null });
    const claimCodeHash = hashClaimCode(claimCode);
    // Dogfood F3: optional explicit project; claim_agent validates that it belongs
    // to the target workspace. Omitted → workspace default (previous behavior).
    const targetProjectId = body.projectId?.trim() || undefined;

    if (auth.source === "demo") {
      const result = await auth.store.claimAgent({
        claimCodeHash,
        targetWorkspaceId: scope.workspaceId,
        targetProjectId,
        callerId: auth.ownerId
      });
      const output = { claimed: true, agentId: result.agentId, targetWorkspaceId: result.targetWorkspaceId, rehomed: result.rehomed };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_claim_agent",
        request: { workspaceId: scope.workspaceId, claimCodePreview: claimCode.slice(-4) },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt });
    }

    const mutation = await auth.client.rpc("claim_agent", {
      p_claim_code_hash: claimCodeHash,
      p_target_workspace_id: scope.workspaceId,
      p_caller_id: null,
      p_target_project_id: targetProjectId ?? null
    });
    if (mutation.error) {
      return NextResponse.json({ error: claimRpcErrorMessage(mutation.error) }, { status: 400 });
    }
    const row = (Array.isArray(mutation.data) ? mutation.data[0] : mutation.data) as
      | { agent_id?: string; target_workspace_id?: string; rehomed_counts?: Record<string, number>; rehomed?: Record<string, number> }
      | undefined;
    const output = {
      claimed: true,
      agentId: row?.agent_id,
      targetWorkspaceId: row?.target_workspace_id ?? scope.workspaceId,
      rehomed: row?.rehomed_counts ?? row?.rehomed ?? {}
    };
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_claim_agent",
      request: { workspaceId: scope.workspaceId, claimCodePreview: claimCode.slice(-4) },
      output
    });
    return NextResponse.json({ data: { source: "supabase", ...output }, receipt });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
