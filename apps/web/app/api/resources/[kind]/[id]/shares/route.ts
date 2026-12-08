import { NextResponse, type NextRequest } from "next/server";
import {
  grantResourceShareRecord,
  isShareableKind,
  isSharePermission,
  revokeResourceShareRecord
} from "../../../../../../lib/dao/sharing";
import { WebAuthError } from "../../../../../../lib/actor-auth";
import { scopeFromRequest } from "../../../../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../../../../lib/workspace-api-services";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function domainErrorResponse(error: unknown, fallbackStatus: 400 | 404 = 400) {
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
    return NextResponse.json({ error: message }, { status: fallbackStatus });
  }
  if (/^Unknown resource share grant:/.test(message)) {
    return NextResponse.json({ error: message }, { status: 404 });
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
  if (typeof body.granteeWorkspaceId !== "string" || !body.granteeWorkspaceId) {
    return NextResponse.json({ error: "granteeWorkspaceId is required." }, { status: 400 });
  }
  if (body.permission !== undefined && !isSharePermission(body.permission)) {
    return NextResponse.json({ error: "permission must be one of read, use, write, raw-io." }, { status: 400 });
  }
  if (body.ttlMinutes !== undefined && (
    typeof body.ttlMinutes !== "number" ||
    !Number.isFinite(body.ttlMinutes * 60 * 1000) ||
    body.ttlMinutes <= 0
  )) {
    return NextResponse.json({ error: "ttlMinutes must be a positive, finite number of minutes." }, { status: 400 });
  }
  const scope = resolveWorkspaceProjectMutationScope(body, scopeFromRequest(request));
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  try {
    const result = await grantResourceShareRecord({
      resourceKind: kind,
      resourceId: id,
      granteeWorkspaceId: body.granteeWorkspaceId,
      granteeOwnerId: typeof body.granteeOwnerId === "string" ? body.granteeOwnerId : undefined,
      permission: isSharePermission(body.permission) ? body.permission : undefined,
      ttlMinutes: typeof body.ttlMinutes === "number" ? body.ttlMinutes : undefined,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: typeof body.actorId === "string" ? body.actorId : undefined
    });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const domain = domainErrorResponse(error);
    if (domain) return domain;
    logServerError("[resource_shares_grant] failed", error);
    return NextResponse.json({ error: "Unable to grant resource share." }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  await params;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as Record<string, unknown>;
  const grantId = typeof body.grantId === "string" ? body.grantId : new URL(request.url).searchParams.get("grantId") ?? undefined;
  if (!grantId) {
    return NextResponse.json({ error: "grantId is required." }, { status: 400 });
  }
  // DELETE reads only the body workspaceId; projectId is not part of its scope.
  const scope = resolveWorkspaceProjectMutationScope(
    { workspaceId: body.workspaceId },
    { workspaceId: scopeFromRequest(request).workspaceId }
  );
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  try {
    const result = await revokeResourceShareRecord({
      grantId,
      workspaceId: scope.workspaceId,
      actorId: typeof body.actorId === "string" ? body.actorId : undefined,
      reason: typeof body.reason === "string" ? body.reason : undefined
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const domain = domainErrorResponse(error, 404);
    if (domain) return domain;
    logServerError("[resource_shares_revoke] failed", error);
    return NextResponse.json({ error: "Unable to revoke resource share." }, { status: 500 });
  }
}
