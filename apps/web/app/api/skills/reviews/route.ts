import { NextResponse, type NextRequest } from "next/server";
import { recordSkillForgeReview, type SkillForgeReviewInput } from "../../../../lib/dao/skills";
import { readBoundedJsonBody } from "../../../../lib/http-bounds";
import { authenticateWebRoute } from "@/lib/web-route-auth";
import { scopeFromRequest, type ActiveScopeInput } from "../../../../lib/request-scope";
import { clampSkillMutationResult, skillDashboardLimit } from "../../../../lib/skill-dashboard-bounds";
import { resolveWorkspaceProjectMutationScope } from "../../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => String(item)).filter(Boolean);
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asReviewInput(value: unknown, requestScope: ActiveScopeInput): SkillForgeReviewInput | { error: string; status: number } {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const scope = resolveWorkspaceProjectMutationScope(record, requestScope);
  if (scope.kind === "error") return { error: scope.error, status: scope.status };
  // A tool-call count is a whole, non-negative number, as hub_skill_forge_review's schema requires.
  const toolCallCount = numberValue(record.toolCallCount);
  if (toolCallCount !== undefined && (!Number.isInteger(toolCallCount) || toolCallCount < 0)) {
    return { error: "toolCallCount must be a non-negative integer.", status: 400 };
  }
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: typeof record.actorId === "string" ? record.actorId : undefined,
    sessionId: typeof record.sessionId === "string" ? record.sessionId : undefined,
    surface: record.surface === "codex" || record.surface === "web" || record.surface === "mcp" ? record.surface : "codex",
    task: typeof record.task === "string" ? record.task : undefined,
    loadedSkillNames: stringArray(record.loadedSkillNames),
    toolCallCount,
    sourceReceiptIds: stringArray(record.sourceReceiptIds),
    observations: stringArray(record.observations),
    workflowSummary: typeof record.workflowSummary === "string" ? record.workflowSummary : undefined,
    correction: typeof record.correction === "string" ? record.correction : undefined,
    errorRecovery: typeof record.errorRecovery === "string" ? record.errorRecovery : undefined,
    integrationPattern: typeof record.integrationPattern === "string" ? record.integrationPattern : undefined,
    repoConvention: typeof record.repoConvention === "string" ? record.repoConvention : undefined,
    explicitHumanRequest: typeof record.explicitHumanRequest === "boolean" ? record.explicitHumanRequest : undefined
  };
}

export async function POST(request: NextRequest) {
  const authError = await authenticateWebRoute({ envelope: "skill" });
  if (authError) return authError;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  const input = asReviewInput(parsed.body ?? {}, scopeFromRequest(request));
  if ("error" in input) return NextResponse.json({ kind: "error", message: input.error }, { status: input.status });
  const result = await recordSkillForgeReview(input);
  return NextResponse.json(
    clampSkillMutationResult(result, skillDashboardLimit(request)),
    { status: result.kind === "error" ? result.status ?? 503 : 201 }
  );
}
