import {
  hasSupabaseRuntimeEnv,
  type RiskLevel,
  type ResourceAudience,
  type SeatRole
} from "@serai/core";
import { NextResponse } from "next/server";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { authorizeWebViewer, WebAuthError } from "../../../lib/actor-auth";
import { buildPositionsView, getPositionsDashboard } from "../../../lib/dao/dashboard";
import { getDbClient } from "../../../lib/db";
import { boundedIntegerParam } from "../../../lib/http-bounds";
import { scopeFromRequest } from "../../../lib/request-scope";
import { flushRuntimeStore, loadRuntimeStore } from "../../../lib/runtime-store";
import { requireWebScope, type ScopeInput } from "../../../lib/scope-resolver";
import { logServerError } from "../../../lib/server-log";
import { resolveWorkspaceProjectMutationScope } from "../../../lib/workspace-api-services";

const DEMO_ACTOR = "agent_codex"; // workspace owner → admin-capable in the demo dataset
const VALID_BASE_ROLES = ["admin", "editor", "operator", "viewer"] as const;
const STRING_FIELDS = [
  "workspaceId",
  "projectId",
  "key",
  "label",
  "description",
  "baseRole",
  "riskCeiling",
  "defaultAudience",
  "status"
] as const;

type StringField = (typeof STRING_FIELDS)[number];
type PositionStringFields = Partial<Record<StringField, string>>;

type CapabilitiesInput = Partial<{
  canRegisterMcp: boolean;
  canEnableConnectors: boolean;
  canAddSkills: boolean;
  canApproveRequests: boolean;
  canManageMembers: boolean;
  canShareWorkspaceWide: boolean;
}>;

function invalidBaseRole(baseRole: string | undefined): boolean {
  return baseRole !== undefined && !(VALID_BASE_ROLES as readonly string[]).includes(baseRole);
}

function liveRuntimeConfigured(): boolean {
  return hasSupabaseRuntimeEnv() || Boolean(process.env.SERAI_STORE_PATH);
}

async function readPositionBody(
  request: Request
): Promise<{ body: Record<string, unknown> } | { error: NextResponse }> {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return { error: parsed.error };
  const value = parsed.body;
  return { body: value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {} };
}

function parseStringFields(body: Record<string, unknown>): PositionStringFields | { error: NextResponse } {
  const fields: PositionStringFields = {};
  for (const key of STRING_FIELDS) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      return { error: NextResponse.json({ error: `${key} must be a string.` }, { status: 400 }) };
    }
    if (key === "description") {
      fields.description = value;
      continue;
    }
    const trimmed = value.trim();
    if (trimmed) fields[key] = trimmed;
  }
  return fields;
}

function objectField<T extends object>(value: unknown): T | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as T) : undefined;
}

// The mutation catch answers a thrown message as the 400 body. A runtime-store load or flush
// failure is backend text, so it is logged and replaced by fixed text here; auth answers and the
// refusals the core store throws itself (validation, duplicate key, unknown key) keep their message.
async function storeStep<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebAuthError) throw error;
    logServerError(label, error);
    throw new Error("Could not save the position.");
  }
}

async function loadPositionsStore(db: Awaited<ReturnType<typeof getDbClient>>, input: ScopeInput) {
  const scope = await requireWebScope(db, input);
  if (db.kind === "supabase" && !liveRuntimeConfigured()) {
    throw new Error("Seat template mutations require a durable runtime store.");
  }
  // Seat templates live in the workspace facet (+ always-included kernel for auth/members);
  // create/update only append receipts — no resource-version parent lookups — so the version
  // ledger and the other facets can be skipped safely.
  const store = await storeStep("[positions.mutate] store load failed", () =>
    loadRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId }, { sections: ["workspace"] })
  );
  return { scope, store };
}

function mutationErrorResponse(error: unknown, fallback: string): NextResponse {
  if (error instanceof WebAuthError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return NextResponse.json({ error: error instanceof Error ? error.message : fallback }, { status: 400 });
}

export async function GET(request: Request) {
  const scope = scopeFromRequest(request);
  const params = new URL(request.url).searchParams;
  const limit = boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
  let result: Awaited<ReturnType<typeof getPositionsDashboard>>;
  try {
    result = await getPositionsDashboard(scope);
  } catch (error) {
    // The DAO's viewer wall throws WebAuthError for a user with no seat in the resolved workspace;
    // answer it with its own 401/403 like every sibling read route instead of an unhandled throw.
    if (error instanceof WebAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
  if (result.kind === "error") {
    // The DAO carries the auth gate's 401/403; only an unclassified failure is a 503.
    return NextResponse.json({ error: result.message }, { status: result.status ?? 503 });
  }
  return NextResponse.json({
    data: {
      ...result.data,
      positions: result.data.positions.slice(0, limit),
      memberPolicies: result.data.memberPolicies.slice(0, limit)
    }
  });
}

export async function POST(request: Request) {
  const parsed = await readPositionBody(request);
  if ("error" in parsed) return parsed.error;
  const { body } = parsed;
  const strings = parseStringFields(body);
  if ("error" in strings) return strings.error;
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(strings, requestScope);
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const label = strings.label;
  const baseRole = strings.baseRole;
  if (!label || !baseRole) {
    return NextResponse.json({ error: "label and baseRole are required." }, { status: 400 });
  }
  if (invalidBaseRole(baseRole)) {
    return NextResponse.json({ error: `Invalid baseRole. Expected one of: ${VALID_BASE_ROLES.join(", ")}.` }, { status: 400 });
  }

  const db = await getDbClient();

  try {
    const { scope: resolvedScope, store } = await loadPositionsStore(db, { workspaceId: scope.workspaceId, projectId: scope.projectId ?? null });
    const { workspaceId } = resolvedScope;
    const { actorId } = await authorizeWebViewer(db, store.snapshot(), {
      workspaceId,
      projectId: resolvedScope.projectId,
      requestedActorId: DEMO_ACTOR,
      requireWrite: true
    });
    const { receipt } = store.createSeatTemplate({
      workspaceId,
      actorId,
      key: strings.key,
      label,
      description: strings.description,
      baseRole: baseRole as SeatRole,
      riskCeiling: strings.riskCeiling as RiskLevel | undefined,
      defaultAudience: strings.defaultAudience as ResourceAudience | undefined,
      capabilities: objectField<CapabilitiesInput>(body.capabilities),
      isDefault: Boolean(body.isDefault)
    });
    await storeStep("[positions.mutate] store flush failed", () => flushRuntimeStore(store));
    return NextResponse.json({ data: buildPositionsView(store.snapshot(), workspaceId, db.kind === "supabase" ? "supabase" : "demo"), receipt });
  } catch (error) {
    return mutationErrorResponse(error, "Failed to create position.");
  }
}

export async function PATCH(request: Request) {
  const parsed = await readPositionBody(request);
  if ("error" in parsed) return parsed.error;
  const { body } = parsed;
  const strings = parseStringFields(body);
  if ("error" in strings) return strings.error;
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(strings, requestScope);
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const key = strings.key;
  if (!key) {
    return NextResponse.json({ error: "key is required." }, { status: 400 });
  }
  if (invalidBaseRole(strings.baseRole)) {
    return NextResponse.json({ error: `Invalid baseRole. Expected one of: ${VALID_BASE_ROLES.join(", ")}.` }, { status: 400 });
  }

  const db = await getDbClient();

  try {
    const { scope: resolvedScope, store } = await loadPositionsStore(db, { workspaceId: scope.workspaceId, projectId: scope.projectId ?? null });
    const { workspaceId } = resolvedScope;
    const { actorId } = await authorizeWebViewer(db, store.snapshot(), {
      workspaceId,
      projectId: resolvedScope.projectId,
      requestedActorId: DEMO_ACTOR,
      requireWrite: true
    });
    const { receipt } = store.updateSeatTemplate({
      workspaceId,
      actorId,
      key,
      patch: {
        label: strings.label,
        description: strings.description,
        baseRole: strings.baseRole as SeatRole | undefined,
        riskCeiling: strings.riskCeiling as RiskLevel | undefined,
        defaultAudience: strings.defaultAudience as ResourceAudience | undefined,
        capabilities: objectField<CapabilitiesInput>(body.capabilities),
        isDefault: typeof body.isDefault === "boolean" ? body.isDefault : undefined,
        status: strings.status as "active" | "archived" | undefined
      }
    });
    await storeStep("[positions.mutate] store flush failed", () => flushRuntimeStore(store));
    return NextResponse.json({ data: buildPositionsView(store.snapshot(), workspaceId, db.kind === "supabase" ? "supabase" : "demo"), receipt });
  } catch (error) {
    return mutationErrorResponse(error, "Failed to update position.");
  }
}

export async function DELETE(request: Request) {
  const parsed = await readPositionBody(request);
  if ("error" in parsed) return parsed.error;
  const { body } = parsed;
  const strings = parseStringFields(body);
  if ("error" in strings) return strings.error;
  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(strings, requestScope);
  if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });
  const key = strings.key;
  if (!key) {
    return NextResponse.json({ error: "key is required." }, { status: 400 });
  }

  const db = await getDbClient();

  try {
    const { scope: resolvedScope, store } = await loadPositionsStore(db, { workspaceId: scope.workspaceId, projectId: scope.projectId ?? null });
    const { workspaceId } = resolvedScope;
    const { actorId } = await authorizeWebViewer(db, store.snapshot(), {
      workspaceId,
      projectId: resolvedScope.projectId,
      requestedActorId: DEMO_ACTOR,
      requireWrite: true
    });
    const { receipt } = store.updateSeatTemplate({
      workspaceId,
      actorId,
      key,
      patch: { status: "archived" }
    });
    await storeStep("[positions.mutate] store flush failed", () => flushRuntimeStore(store));
    return NextResponse.json({ data: buildPositionsView(store.snapshot(), workspaceId, db.kind === "supabase" ? "supabase" : "demo"), receipt });
  } catch (error) {
    return mutationErrorResponse(error, "Failed to archive position.");
  }
}
