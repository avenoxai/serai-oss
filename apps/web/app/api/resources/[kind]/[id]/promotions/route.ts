import { NextResponse, type NextRequest } from "next/server";
import { isAudience, isShareableKind, promoteResourceRecord } from "../../../../../../lib/dao/sharing";
import { WebAuthError } from "../../../../../../lib/actor-auth";
import { scopeFromRequest } from "../../../../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../../../../lib/workspace-api-services";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function domainErrorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : undefined;
  if (code === "23505" || /duplicate key value violates unique constraint/i.test(message)) {
    return NextResponse.json({ error: "Resource conflict." }, { status: 409 });
  }
  if (
    message === "Project not found." ||
    message === "Workspace not found." ||
    /^Unknown share target /.test(message) ||
    /^Share target .+/.test(message)
  ) {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  return undefined;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  const { kind, id } = await params;
  if (!isShareableKind(kind)) {
    return NextResponse.json({ error: `Unsupported resource kind: ${kind}` }, { status: 400 });
  }
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as Record<string, unknown>;
  if (!isAudience(body.toAudience)) {
    return NextResponse.json({ error: "toAudience must be one of seat-private, seat-crew, project-shared, workspace-shared." }, { status: 400 });
  }
  const scope = resolveWorkspaceProjectMutationScope(body, scopeFromRequest(request));
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  try {
    const result = await promoteResourceRecord({
      resourceKind: kind,
      resourceId: id,
      toAudience: body.toAudience,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: typeof body.actorId === "string" ? body.actorId : undefined,
      crewId: typeof body.crewId === "string" ? body.crewId : undefined,
      reason: typeof body.reason === "string" ? body.reason : undefined,
      approvalId: typeof body.approvalId === "string" ? body.approvalId : undefined
    });
    const status =
      result.promotion.policyDecision === "block" ? 403 : result.promotion.policyDecision === "needs_approval" ? 202 : 201;
    return NextResponse.json(result, { status });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const domain = domainErrorResponse(error);
    if (domain) return domain;
    logServerError("[resource_promotions] failed", error);
    return NextResponse.json({ error: "Unable to promote resource." }, { status: 500 });
  }
}
