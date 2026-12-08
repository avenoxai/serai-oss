import type { OwnerElevationTier } from "@serai/core";
import { NextResponse } from "next/server";
import { WebAuthError } from "../../../lib/actor-auth";
import {
  getOwnerElevationDashboard,
  grantOwnerElevationRecord,
  OWNER_ELEVATION_TIERS,
  revokeOwnerElevationRecord
} from "../../../lib/dao/owner-elevation";
import { scopeFromRequest } from "../../../lib/request-scope";
import { readBoundedJsonBody } from "../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { resolveWorkspaceProjectMutationScope } from "../../../lib/workspace-api-services";

function isTier(value: unknown): value is OwnerElevationTier {
  return typeof value === "string" && (OWNER_ELEVATION_TIERS as readonly string[]).includes(value);
}

// The reason lands in the audit receipt. The body is untrusted JSON, so a present non-string
// reason is refused here instead of reaching `.trim()` and surfacing a runtime error message.
function isOptionalReason(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

const MAX_OWNER_ELEVATION_BODY_BYTES = 8 * 1024;

// Map the typed failures the DAO can throw onto HTTP. WebAuthError carries 401/403; the core
// owner-elevation chokepoint and store guard throw plain Errors → 400 (a bad request, e.g. a
// non-owner grantedBy or an unknown grant), never a 500.
function errorResponse(error: unknown): NextResponse {
  if (error instanceof WebAuthError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  const message = error instanceof Error ? error.message : "Owner-elevation request failed.";
  return NextResponse.json({ error: message }, { status: 400 });
}

export async function GET(request: Request) {
  const scope = scopeFromRequest(request);
  try {
    const dashboard = await getOwnerElevationDashboard(scope);
    return NextResponse.json({ data: dashboard });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  const parsed = await readBoundedJsonBody(request, { maxBytes: MAX_OWNER_ELEVATION_BODY_BYTES });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    workspaceId?: string;
    projectId?: string;
    targetActorId?: string;
    tier?: string;
    reason?: string;
  };
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  const targetActorId = typeof body.targetActorId === "string" ? body.targetActorId.trim() : undefined;
  if (!targetActorId) {
    return NextResponse.json({ error: "targetActorId is required." }, { status: 400 });
  }
  if (!isTier(body.tier)) {
    return NextResponse.json({ error: "tier must be one of build, admin, or root." }, { status: 400 });
  }
  if (!isOptionalReason(body.reason)) {
    return NextResponse.json({ error: "reason must be a string." }, { status: 400 });
  }
  try {
    const { dashboard, receipt } = await grantOwnerElevationRecord({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      targetActorId,
      tier: body.tier,
      reason: body.reason?.trim() || undefined
    });
    return NextResponse.json({ data: dashboard, receipt });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  const parsed = await readBoundedJsonBody(request, { maxBytes: MAX_OWNER_ELEVATION_BODY_BYTES });
  if (parsed.error) return parsed.error;
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    workspaceId?: string;
    projectId?: string;
    grantId?: string;
    reason?: string;
  };
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  const grantId = typeof body.grantId === "string" ? body.grantId.trim() : undefined;
  if (!grantId) {
    return NextResponse.json({ error: "grantId is required." }, { status: 400 });
  }
  if (!isOptionalReason(body.reason)) {
    return NextResponse.json({ error: "reason must be a string." }, { status: 400 });
  }
  try {
    const { dashboard, receipt } = await revokeOwnerElevationRecord({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      grantId,
      reason: body.reason?.trim() || undefined
    });
    return NextResponse.json({ data: dashboard, receipt });
  } catch (error) {
    return errorResponse(error);
  }
}
