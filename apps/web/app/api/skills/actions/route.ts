import { NextResponse, type NextRequest } from "next/server";
import { recordSkillCandidateAction, type SkillCandidateActionInput } from "../../../../lib/dao/skills";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { scopeFromRequest, type ActiveScopeInput } from "../../../../lib/request-scope";
import { clampSkillMutationResult, skillDashboardLimit } from "../../../../lib/skill-dashboard-bounds";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";

const actions = new Set(["edit", "approve", "archive", "restore"]);

function asActionInput(value: unknown, requestScope: ActiveScopeInput): SkillCandidateActionInput | { error: string; status?: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "Expected a JSON object." };
  }
  const record = value as Record<string, unknown>;
  const skillId = typeof record.skillId === "string" ? record.skillId.trim() : "";
  const action = typeof record.action === "string" && actions.has(record.action) ? record.action as SkillCandidateActionInput["action"] : undefined;
  if (!skillId || !action) return { error: "skillId and action are required." };
  const scope = resolveWorkspaceProjectMutationScope(record, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof record.actorId === "string" ? record.actorId : undefined,
    skillId,
    action,
    name: typeof record.name === "string" ? record.name : undefined,
    description: typeof record.description === "string" ? record.description : undefined,
    triggerReason: typeof record.triggerReason === "string" ? record.triggerReason : undefined,
    draftContent: typeof record.draftContent === "string" ? record.draftContent : undefined
  };
}

export async function POST(request: NextRequest) {
  const authError = await authenticateWebRoute({ envelope: "skill" });
  if (authError) return authError;
  // Bound and guard the body: a bare request.json() rejects on empty/malformed input (uncaught →
  // HTTP 500 instead of a clean 400) and buffers without a size cap. Mirror the other write routes.
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const input = asActionInput(parsed.body ?? {}, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ kind: "error", message: input.error }, { status: input.status ?? 400 });
  const result = await recordSkillCandidateAction(input);
  return NextResponse.json(
    clampSkillMutationResult(result, skillDashboardLimit(request)),
    { status: result.kind === "error" ? result.status ?? 503 : 201 }
  );
}
