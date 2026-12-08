import { NextResponse, type NextRequest } from "next/server";
import { recordSkillCurationRun, type SkillCurationInput } from "../../../../lib/dao/skills";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { scopeFromRequest, type ActiveScopeInput } from "../../../../lib/request-scope";
import { clampSkillMutationResult, skillDashboardLimit } from "../../../../lib/skill-dashboard-bounds";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asCurationInput(value: unknown, requestScope: ActiveScopeInput): SkillCurationInput | { error: string; status: number } {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  // The raw body values go to the resolver, which refuses a present non-string scope with a 400.
  const scope = resolveWorkspaceProjectMutationScope(record, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  const staleAfterDays = numberValue(record.staleAfterDays);
  const archiveAfterDays = numberValue(record.archiveAfterDays);
  // The curation planner refuses a window of zero or fewer days; answer that as a bad request here
  // rather than letting the planner's throw surface as a 500.
  if ((staleAfterDays !== undefined && staleAfterDays <= 0) || (archiveAfterDays !== undefined && archiveAfterDays <= 0)) {
    return { error: "staleAfterDays and archiveAfterDays must be positive numbers of days.", status: 400 };
  }
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof record.actorId === "string" ? record.actorId : undefined,
    staleAfterDays,
    archiveAfterDays
  };
}

export async function POST(request: NextRequest) {
  const authError = await authenticateWebRoute({ envelope: "skill" });
  if (authError) return authError;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const input = asCurationInput(parsed.body ?? {}, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ kind: "error", message: input.error }, { status: input.status });
  const result = await recordSkillCurationRun(input);
  return NextResponse.json(
    clampSkillMutationResult(result, skillDashboardLimit(request)),
    { status: result.kind === "error" ? result.status ?? 503 : 201 }
  );
}
