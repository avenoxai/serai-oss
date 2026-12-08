import { NextResponse, type NextRequest } from "next/server";
import { WebAuthError } from "../../../../../../lib/actor-auth";
import { decideSkillImprovement, type SkillImprovementDecisionInput } from "../../../../../../lib/dao/skills";
import { readBoundedJsonBody } from "../../../../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { scopeFromRequest, type ActiveScopeInput } from "../../../../../../lib/request-scope";
import { clampSkillMutationResult, skillDashboardLimit } from "../../../../../../lib/skill-dashboard-bounds";
import { resolveWorkspaceProjectMutationScope } from "../../../../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";

function asDecisionInput(
  improvementId: string,
  value: unknown,
  requestScope: ActiveScopeInput
): SkillImprovementDecisionInput | { error: string; status?: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "Expected a JSON object." };
  }
  const record = value as Record<string, unknown>;
  const resolution = record.resolution === "resolved" || record.resolution === "dismissed" ? record.resolution : undefined;
  if (!resolution) return { error: "resolution must be resolved or dismissed." };
  const reason = typeof record.reason === "string" ? record.reason.trim() : undefined;
  if (resolution === "dismissed" && !reason) return { error: "Dismissal requires a reason." };
  // The raw body values go to the resolver, which refuses a present non-string scope with a 400.
  const scope = resolveWorkspaceProjectMutationScope(record, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof record.actorId === "string" ? record.actorId : undefined,
    improvementId,
    resolution,
    reason
  };
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const authError = await authenticateWebRoute({ envelope: "skill" });
  if (authError) return authError;
  const { id } = await params;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const input = asDecisionInput(id, parsed.body ?? {}, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ kind: "error", message: input.error }, { status: input.status ?? 400 });
  try {
    const result = await decideSkillImprovement(input);
    return NextResponse.json(
      clampSkillMutationResult(result, skillDashboardLimit(request)),
      { status: result.kind === "error" ? result.status ?? 503 : 201 }
    );
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ kind: "error", message: error.message }, { status: error.status });
    }
    const result = clampSkillMutationResult(
      {
        kind: "error",
        message: error instanceof Error ? error.message : "Skill improvement decision failed.",
        status: 503
      },
      skillDashboardLimit(request)
    );
    return NextResponse.json(
      result,
      { status: 503 }
    );
  }
}
