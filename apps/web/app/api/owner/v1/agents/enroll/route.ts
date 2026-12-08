import {
  generateAgentToken,
  generateClaimCode,
  hashClaimCode,
  hashSecret,
  previewClaimCode,
  previewToken,
  type AgentConnectionMode,
  type AgentRuntimeFamily,
  type AgentSurface
} from "@serai/core";
import { NextResponse } from "next/server";
import { buildAgentClaimUrl } from "@/lib/agent-claim-url";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { logServerError } from "@/lib/server-log";
import { bodyScopeTypeError } from "@/lib/workspace-api-services";

export const dynamic = "force-dynamic";

const ALLOWED_SURFACES = new Set<AgentSurface>([
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
]);

const ALLOWED_RUNTIME_FAMILIES = new Set<AgentRuntimeFamily>([
  "coding-agent",
  "desktop-agent",
  "automation-runtime",
  "ide-agent",
  "generic-agent"
]);

const ALLOWED_CONNECTION_MODES = new Set<AgentConnectionMode>(["cli", "mcp", "skill", "webhook", "hybrid"]);

function titleCase(surface: string): string {
  return surface
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as {
      workspaceId?: string;
      surface?: string;
      label?: string;
      displayName?: string;
      runtimeFamily?: string;
      connectionMode?: string;
      metadata?: Record<string, unknown>;
    };
    const surface: AgentSurface = ALLOWED_SURFACES.has(body.surface as AgentSurface)
      ? (body.surface as AgentSurface)
      : "cli";
    const label = (typeof body.label === "string" ? body.label.trim() : "") || titleCase(surface);
    const displayName = (typeof body.displayName === "string" ? body.displayName.trim() : "") || label;
    const runtimeFamily = ALLOWED_RUNTIME_FAMILIES.has(body.runtimeFamily as AgentRuntimeFamily)
      ? (body.runtimeFamily as AgentRuntimeFamily)
      : "generic-agent";
    const connectionMode = ALLOWED_CONNECTION_MODES.has(body.connectionMode as AgentConnectionMode)
      ? (body.connectionMode as AgentConnectionMode)
      : "cli";
    const token = generateAgentToken();
    const claimCode = generateClaimCode();
    const tokenPreview = previewToken(token);
    const claimCodePreview = previewClaimCode(claimCode);
    const origin = new URL(request.url).origin;
    const claimUrl = buildAgentClaimUrl(process.env.NEXT_PUBLIC_APP_URL ?? origin, claimCode);
    const scopeError = bodyScopeTypeError({ workspaceId: body.workspaceId });
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const scope = await resolveOwnerApiScope(auth, { workspaceId: body.workspaceId?.trim() || undefined, projectId: null });
    const metadata = {
      ...(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
      ownerApiKeyId: auth.key.id,
      enrolledBy: auth.ownerId
    };

    if (auth.source === "demo") {
      const result = await auth.store.enrollAgent({
        surface,
        label,
        displayName,
        runtimeFamily,
        connectionMode,
        tokenHash: hashSecret(token),
        tokenPreview,
        claimCodeHash: hashClaimCode(claimCode),
        claimCodePreview,
        metadata
      });
      const output = {
        agentId: result.agentId,
        enrollmentId: result.enrollment.id,
        provisionalWorkspaceId: result.provisionalWorkspaceId,
        provisionalProjectId: result.provisionalProjectId,
        tokenPreview,
        claimCodePreview,
        claimExpiresAt: result.claimExpiresAt
      };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_enroll_agent",
        request: { surface, label, displayName, runtimeFamily, connectionMode, workspaceId: scope.workspaceId },
        output
      });
      return NextResponse.json(
        { data: { source: "demo", ...output, agentToken: token, claimCode, claimUrl }, receipt },
        { status: 201 }
      );
    }

    const result = await auth.serviceClient.rpc("enroll_agent", {
      p_surface: surface,
      p_label: label,
      p_display_name: displayName,
      p_runtime_family: runtimeFamily,
      p_connection_mode: connectionMode,
      p_token_hash: hashSecret(token),
      p_token_preview: tokenPreview,
      p_claim_code_hash: hashClaimCode(claimCode),
      p_claim_code_preview: claimCodePreview,
      p_claim_ttl_minutes: 1440,
      p_metadata: metadata
    });
    if (result.error) {
      logServerError("Owner agent enrollment RPC failed", result.error);
      return NextResponse.json({ error: "Could not enroll agent." }, { status: 400 });
    }
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!row) return NextResponse.json({ error: "Could not enroll agent." }, { status: 400 });
    const output = {
      agentId: String(row.agent_id),
      enrollmentId: String(row.enrollment_id),
      provisionalWorkspaceId: String(row.provisional_workspace_id),
      provisionalProjectId: String(row.provisional_project_id),
      tokenPreview,
      claimCodePreview,
      claimExpiresAt: String(row.claim_expires_at)
    };
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_enroll_agent",
      request: { surface, label, displayName, runtimeFamily, connectionMode, workspaceId: scope.workspaceId },
      output
    });
    return NextResponse.json(
      { data: { source: "supabase", ...output, agentToken: token, claimCode, claimUrl }, receipt },
      { status: 201 }
    );
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
