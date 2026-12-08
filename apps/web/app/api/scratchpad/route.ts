import { isIsoInstant } from "@serai/core";
import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError } from "@/lib/actor-auth";
import {
  buildScratchpadDashboard,
  isDashboardSurface,
  isScratchpadFace,
  isScratchpadKind,
  isScratchpadListStatus,
  isScratchpadSeverity,
  type ScratchpadDashboardInput
} from "@/lib/dao/scratchpad";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromRequest } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import { dashboardJson } from "../dashboards/_lib/envelope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function optional(value: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function commaList(params: URLSearchParams, key: string): string[] | undefined {
  const values = params.getAll(key)
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function optionalMinimum(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function optionalDate(value: string | null): Date | string | undefined {
  const normalized = optional(value);
  if (!normalized) return undefined;
  // The scratchpad filter takes a strict, zoned instant. Keep accepting every value Date.parse
  // reads, but hand the filter an instant (not a host-timezone-dependent string).
  if (isIsoInstant(normalized)) return normalized;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed) : undefined;
}

function optionalBoolean(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

// Module-private on purpose: a Next Route Handler may only export the HTTP verb
// handlers and the route config. Exporting a helper here fails the generated
// route-type constraint at build time.
function scratchpadFiltersFromParams(params: URLSearchParams): ScratchpadDashboardInput {
  const rawSurface = params.get("surface");
  const rawFace = params.get("face");
  const rawKind = params.get("kind");
  const rawStatus = params.get("status");
  const rawSeverity = params.get("severity");
  return {
    actorId: optional(params.get("actorId")),
    surface: isDashboardSurface(rawSurface) ? rawSurface : undefined,
    face: isScratchpadFace(rawFace) ? rawFace : undefined,
    kind: isScratchpadKind(rawKind) ? rawKind : undefined,
    status: isScratchpadListStatus(rawStatus) ? rawStatus : undefined,
    labels: commaList(params, "labels"),
    severity: isScratchpadSeverity(rawSeverity) ? rawSeverity : undefined,
    minOccurrenceCount: optionalMinimum(params.get("minOccurrenceCount")),
    updatedSince: optionalDate(params.get("updatedSince")),
    canonicalOnly: optionalBoolean(params.get("canonicalOnly"))
  };
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, scopeFromRequest(request));
    const store = await loadRuntimeStoreSnapshot(scope, { sections: ["execution"] });
    const dataset = store.snapshot();

    // SECURITY INVARIANT: the runtime store may be service-role backed and therefore bypasses
    // RLS. Every store-backed route must authorize the signed-in viewer before projecting data.
    await authorizeWebViewer(db, dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId: optional(params.get("actorId"))
    });

    const dashboard = buildScratchpadDashboard(dataset, {
      ...scratchpadFiltersFromParams(params),
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }, db.kind === "supabase" ? "supabase" : "demo");
    return dashboardJson(dashboard, scope);
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[scratchpad route] failed to load scratchpad", error);
    return NextResponse.json({ error: "Failed to load scratchpad." }, { status: 500 });
  }
}
