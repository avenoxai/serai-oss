import { NextResponse } from "next/server";
import type { DashboardEnvelope } from "@/lib/query/types";
import { authorizeWebViewer, WebAuthError } from "@/lib/actor-auth";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromRequest, type ActiveScopeInput } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import { logServerError } from "@/lib/server-log";
import { webFailureJson } from "@/lib/failure-response";

export type DashboardScope = {
  workspaceId: string;
  projectId?: string;
};

type ResultLike<T> =
  | { kind: "ok"; data: T }
  | { kind: "demo"; data: T; reason?: string }
  | { kind: "error"; message: string; status?: number; errorOrigin?: "backend" | "intentional" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isResultLike<T>(value: unknown): value is ResultLike<T> {
  return isRecord(value) && typeof value.kind === "string";
}

function statusFromMessage(message: string): number {
  const lower = message.toLowerCase();
  if (lower.includes("auth") || lower.includes("sign in")) return 401;
  if (lower.includes("forbidden") || lower.includes("access denied")) return 403;
  return 400;
}

function looksLikeBackendError(message: string): boolean {
  return /\b(postgrest|sqlstate|permission denied|row-level security|relation|table|function|schema|column)\b/i.test(message) ||
    /\bpublic\.[a-z_]+\b/i.test(message) ||
    /\b42P01\b|\b42501\b|\b42703\b/.test(message);
}

function dashboardErrorResponse(
  message: string,
  status: number | undefined,
  errorOrigin: "backend" | "intentional" | undefined
): { message: string; status: number } {
  // DAO-classified faults and 503s can contain internal detail without SQL vocabulary.
  // Keep the text fallback for unclassified errors and the existing dashboard error envelope.
  if (errorOrigin === "backend" || status === 503 || looksLikeBackendError(message)) {
    logServerError("[dashboardResultJson] unsafe backend error", message);
    return { message: "Failed to load dashboard.", status: 500 };
  }
  return { message, status: statusFromMessage(message) };
}

function normalizedScope(input: ActiveScopeInput): DashboardScope {
  return {
    workspaceId: input.workspaceId ?? "",
    projectId: input.projectId
  };
}

function resolvedScopeFromData(data: unknown, fallback: DashboardScope): DashboardScope {
  if (!isRecord(data)) return fallback;
  const scoped = isRecord(data.scope) ? data.scope : data;
  return {
    workspaceId: typeof scoped.workspaceId === "string" ? scoped.workspaceId : fallback.workspaceId,
    projectId: typeof scoped.projectId === "string" ? scoped.projectId : fallback.projectId
  };
}

export function dashboardScopeFromRequest(request: Request): DashboardScope {
  return normalizedScope(scopeFromRequest(request));
}

export function queryFlag(value: string | null, defaultValue = true): boolean {
  if (value === null) return defaultValue;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

export function optionalParam(value: string | null): string | undefined {
  return value && value.trim() ? value : undefined;
}

export function optionalProjectParam(value: string | null): string | null | undefined {
  if (value === null) return undefined;
  return value.trim() ? value : null;
}

function safeDashboardJsonValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return "[Circular]";
  ancestors.add(value);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
      return safeDashboardJsonValue((value as { toJSON: () => unknown }).toJSON(), ancestors);
    }
    if (Array.isArray(value)) {
      return value.map((item) => safeDashboardJsonValue(item, ancestors));
    }
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      normalized[key] = safeDashboardJsonValue(entry, ancestors);
    }
    return normalized;
  } finally {
    ancestors.delete(value);
  }
}

function safeDashboardJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(safeDashboardJsonValue(value, new WeakSet<object>()));
  }
}

export function dashboardJson<T>(data: T, requestedScope: DashboardScope) {
  const serializeStart = performance.now();
  const metaScope = resolvedScopeFromData(data, requestedScope);
  const body: DashboardEnvelope<T> = {
    data,
    meta: {
      generatedAt: new Date().toISOString(),
      workspaceId: metaScope.workspaceId,
      projectId: metaScope.projectId ?? null
    }
  };
  // The budget measures the data payload (the body before this annotation is
  // added). Adding the budget block necessarily changes the serialized length, so
  // the count can't self-describe without an extra pass — and the old code's
  // recompute against the post-annotation string was immediately re-serialized a
  // third time anyway, so it was dead work. Size the payload once, then serialize
  // the final body once and emit that exact string (two serializations, not three).
  const draft = safeDashboardJsonStringify(body);
  body.meta.responseBudget = {
    encodedBytes: new TextEncoder().encode(draft).length,
    decodedBytes: draft.length,
    tokenEstimate: Math.ceil(draft.length / 4),
    serializeMs: performance.now() - serializeStart
  };
  const finalBody = safeDashboardJsonStringify(body);
  return new NextResponse(finalBody, {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

export function dashboardResultJson<T>(result: ResultLike<T>, requestedScope: DashboardScope) {
  if (result.kind === "error") {
    const error = dashboardErrorResponse(result.message, result.status, result.errorOrigin);
    return webFailureJson(error.message, error.status, {
      ...(result.errorOrigin === "backend" || result.status === 503 || looksLikeBackendError(result.message)
        ? { code: "STORE_HYDRATION_FAILED" as const } : {})
    });
  }
  return dashboardJson(result.data, requestedScope);
}

export async function dashboardRoute<T>(
  request: Request,
  load: (scope: DashboardScope, params: URLSearchParams) => Promise<T | ResultLike<T>>
) {
  const params = new URL(request.url).searchParams;
  const requestedScope = dashboardScopeFromRequest(request);
  try {
    const db = await getRequestDbClient();
    const resolvedScope = await requireWebScope(db, requestedScope);
    // TIDY-0923-GPF-W1-C9: the scope that is authorized is the scope that is loaded and reported.
    // The raw request scope is only an input to resolution; a reference the resolver mapped
    // elsewhere (a slug, a default, a fallback) must never reach a loader unauthorized.
    const scope: DashboardScope = { workspaceId: resolvedScope.workspaceId, projectId: resolvedScope.projectId };
    const authStore = await loadRuntimeStoreSnapshot(
      { workspaceId: scope.workspaceId, projectId: scope.projectId },
      { sections: ["kernel"] }
    );
    await authorizeWebViewer(db, authStore.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
    const result = await load(scope, params);
    if (isResultLike<T>(result)) return dashboardResultJson(result, scope);
    return dashboardJson(result, scope);
  } catch (error) {
    if (error instanceof WebAuthError) {
      // WebAuthError messages are curated/sanitized at the source (scope-resolver no longer
      // emits raw backend strings into the scope error), so they are safe to surface.
      return webFailureJson(error.message, error.status, { cause: error });
    }
    // An unexpected throw (not the gated auth path) must not echo a raw backend message.
    logServerError("[dashboardRoute] unexpected failure", error);
    return webFailureJson("Failed to load dashboard.", 500, { cause: error });
  }
}
