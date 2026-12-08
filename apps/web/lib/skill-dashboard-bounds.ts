import { excludeBenchSkills } from "@serai/core";
import type {
  SkillDashboardData,
  SkillDashboardResult,
  SkillMutationResult
} from "./dao/skills";
import { SKILL_DASHBOARD_ROW_LIMIT } from "./dao/skills";
import { boundedIntegerParam } from "./http-bounds";
import { logServerError } from "./server-log";

export function skillDashboardLimit(request: Request): number {
  const params = new URL(request.url).searchParams;
  return boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: SKILL_DASHBOARD_ROW_LIMIT });
}

export function clampSkillDashboardData(data: SkillDashboardData, limit: number): SkillDashboardData {
  return {
    ...data,
    // SKR-5 defence in depth. `buildSkillDashboardFromRecords` is the choke point that quarantines
    // the `bench-*` golden-corpus fixtures, but this clamp is the LAST seam every /api/skills* and
    // /api/dashboards/skills response passes through, so the fixture rows cannot reach an operator's
    // dashboard even if a future DAO caller assembles SkillDashboardData some other way. Applied
    // BEFORE the slice so bench rows never consume the row budget a real skill needed.
    skills: excludeBenchSkills(data.skills).slice(0, limit),
    forgeClusters: data.forgeClusters.slice(0, limit),
    skillImprovements: data.skillImprovements.slice(0, limit),
    skillImprovementInbox: (data.skillImprovementInbox ?? data.skillImprovements).slice(0, limit),
    curationActions: data.curationActions.slice(0, limit)
  };
}

// Stable, user-facing message for a backend/database failure. The raw PostgREST/Postgres detail
// (table/column names, RLS denials, SQLSTATE codes) is logged server-side and never returned to
// the browser. The /api/dashboards/* routes already sanitize via the envelope; the /api/skills*
// routes funnel every result through the clamp helpers below, so this is their sanitization seam.
export const SKILL_BACKEND_ERROR_MESSAGE = "The skill service is temporarily unavailable. Please try again.";

// Mirror of app/api/dashboards/_lib/envelope.ts `looksLikeBackendError`. Kept local because that
// module pulls in next/server + request-context, which the clamp helpers must not import.
// NOTE(orchestrator): duplicated heuristic — DRY into a shared web util later.
function looksLikeSkillBackendError(message: string): boolean {
  return /\b(postgrest|sqlstate|permission denied|row-level security|relation|table|function|schema|column)\b/i.test(message) ||
    /\bpublic\.[a-z_]+\b/i.test(message) ||
    /\b42P01\b|\b42501\b|\b42703\b/.test(message);
}

// Only an explicitly intentional 4xx origin can exempt a message from the text fallback.
// An HTTP status alone says nothing about whether backend detail is safe to expose.
function sanitizeSkillErrorMessage(
  message: string,
  status: number | undefined,
  errorOrigin: "backend" | "intentional" | undefined,
  context: string
): string {
  // Backend origins and 503s always redact. Producers may mark bounded, hub-authored 4xx refusals
  // intentional; every other error keeps the conservative fallback at every status.
  const isIntentionalRefusal = errorOrigin === "intentional" && status !== undefined && status >= 400 && status < 500;
  const isBackendFailure = errorOrigin === "backend" || status === 503 ||
    (!isIntentionalRefusal && looksLikeSkillBackendError(message));
  if (isBackendFailure) {
    logServerError(`[skills.${context}] backend failure`, message, { status });
    return SKILL_BACKEND_ERROR_MESSAGE;
  }
  return message;
}

export function clampSkillDashboardResult(result: SkillDashboardResult, limit: number): SkillDashboardResult {
  if (result.kind === "error") {
    return {
      ...result,
      message: sanitizeSkillErrorMessage(result.message, result.status, result.errorOrigin, "dashboard")
    };
  }
  return { ...result, data: clampSkillDashboardData(result.data, limit) };
}

export function clampSkillMutationResult<T>(result: SkillMutationResult<T>, limit: number): SkillMutationResult<T> {
  if (result.kind === "error") {
    return {
      ...result,
      message: sanitizeSkillErrorMessage(result.message, result.status, result.errorOrigin, "mutation")
    };
  }
  return { ...result, dashboard: clampSkillDashboardData(result.dashboard, limit) };
}
