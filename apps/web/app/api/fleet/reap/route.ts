import { NextResponse, type NextRequest } from "next/server";
import { WebAuthError } from "../../../../lib/actor-auth";
import { reapFleetRunsRecord } from "../../../../lib/dao/fleet";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { scopeFromRequest } from "../../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

// Staleness window bounds, mirrored from the fleet DAO's clamp. The route rejects out-of-band
// values outright rather than silently clamping so a malformed client sees a clear 400.
const MIN_OLDER_THAN_HOURS = 1;
const MAX_OLDER_THAN_HOURS = 720;

export async function POST(request: NextRequest) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 16_384 });
  if (parsed.error) return parsed.error;
  const payload = (parsed.body ?? {}) as Record<string, unknown>;

  // olderThanHours is optional, but when present it must be a finite positive number within
  // sane bounds — a negative/zero/NaN/oversized window is a client error, not a value to clamp.
  let olderThanHours: number | undefined;
  if (payload.olderThanHours !== undefined && payload.olderThanHours !== null) {
    const value = payload.olderThanHours;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < MIN_OLDER_THAN_HOURS ||
      value > MAX_OLDER_THAN_HOURS
    ) {
      return NextResponse.json({ error: "invalid_olderThanHours" }, { status: 400 });
    }
    olderThanHours = value;
  }

  // The abandon lane needs a bounded staleness window; the core reaper requires it, so reject
  // early with a precise error instead of surfacing the generic downstream failure.
  const abandonStalled = payload.abandonStalled === true;
  if (abandonStalled && olderThanHours === undefined) {
    return NextResponse.json({ error: "abandonStalled_requires_olderThanHours" }, { status: 400 });
  }

  const scope = resolveWorkspaceProjectMutationScope(payload, scopeFromRequest(request));
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  try {
    const result = await reapFleetRunsRecord({
      // Default to dry-run: only an explicit dryRun:false applies the reap.
      dryRun: payload.dryRun !== false,
      olderThanHours,
      abandonStalled,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: typeof payload.actorId === "string" ? payload.actorId : undefined
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("Failed to reap fleet runs", error);
    return NextResponse.json({ error: "Unable to reap fleet runs." }, { status: 400 });
  }
}
