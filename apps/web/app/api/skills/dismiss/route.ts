import { NextResponse, type NextRequest } from "next/server";
import { isSkillSignalKind, recordSkillRecommendationDismissal, type SkillRecommendationDismissInput } from "../../../../lib/dao/skills";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { scopeFromRequest, type ActiveScopeInput } from "../../../../lib/request-scope";
import { clampSkillMutationResult, skillDashboardLimit } from "../../../../lib/skill-dashboard-bounds";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";

function asDismissInput(value: unknown, requestScope: ActiveScopeInput): SkillRecommendationDismissInput | { error: string; status?: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "Expected a JSON object." };
  }
  const record = value as Record<string, unknown>;
  const recommendationId = typeof record.recommendationId === "string" ? record.recommendationId.trim() : "";
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";
  if (!recommendationId || !reason) return { error: "recommendationId and reason are required." };
  // The raw body values go to the resolver, which refuses a present non-string scope with a 400.
  const scope = resolveWorkspaceProjectMutationScope(record, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof record.actorId === "string" ? record.actorId : undefined,
    recommendationId,
    reason,
    // Honor an explicit signal kind when the caller supplies a valid one; otherwise the DAO derives
    // the dominant signal from the matched cluster (never silently tunes "tool-sequence").
    signalKind: isSkillSignalKind(record.signalKind) ? record.signalKind : undefined
  };
}

export async function POST(request: NextRequest) {
  const authError = await authenticateWebRoute({ envelope: "skill" });
  if (authError) return authError;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const input = asDismissInput(parsed.body ?? {}, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ kind: "error", message: input.error }, { status: input.status ?? 400 });
  const result = await recordSkillRecommendationDismissal(input);
  return NextResponse.json(
    clampSkillMutationResult(result, skillDashboardLimit(request)),
    { status: result.kind === "error" ? result.status ?? 503 : 201 }
  );
}
