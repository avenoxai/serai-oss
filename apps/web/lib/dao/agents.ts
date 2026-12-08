import { demoDataset, hasSupabaseRuntimeEnv, isRetiredActor } from "@serai/core";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { authorizeWebSession, authorizeWebViewer, WebAuthError } from "../actor-auth";
import { resolveWebScope } from "../scope-resolver";
import type { DaoResult } from "./scope-kit";
import {
  collectVisibleAgentEnrollments,
  type AgentEnrollmentDashboardRow
} from "./agent-retirement";

// Connected (claimed) agents for the owner-facing "Connect an agent" panel. We deliberately
// resolve the caller's OWN workspace (not the hardcoded demo/northwind default) so a self-serve
// user sees the agents tied to their hub. Read-only + safe: no token/claim-code hashes leave here.

type Result<T> = DaoResult<T, { status?: 401 | 403 }>;

export type ConnectedAgent = {
  enrollmentId: string;
  agentId: string;
  surface: string;
  /**
   * Dogfood F4: every surface this machine identity is wired for (connect
   * stamps the full list into identity metadata). `surface` alone is just the
   * primary — rendering only it mislabels a multi-surface identity.
   */
  surfaces?: string[];
  displayName: string;
  label: string;
  runtimeFamily: string;
  connectionMode: string;
  status: string;
  tokenPreview: string;
  claimedAt?: string;
  lastUsedAt?: string;
};

export type AgentsDashboard = {
  source: "demo" | "supabase";
  workspaceId: string;
  agents: ConnectedAgent[];
  /** Identities hidden by the shared retirement rule (metadata.retired). */
  retiredCount?: number;
  /** False when retiredCount is only a lower bound over pages scanned to fill `agents`. */
  retiredCountIsExact?: boolean;
  /** True when the Supabase retirement scan hit its safety ceiling before source exhaustion. */
  scanLimitReached?: boolean;
};

// In demo mode the web auth wall is off (no Supabase SSR client), but the durable RUNTIME store may
// still be a real backend: createRuntimeStore selects SupabaseHubStore (service-role) when
// hasSupabaseRuntimeEnv(), JsonlHubStore when SERAI_STORE_PATH is set, in-memory otherwise. Mirror
// that precedence so we read the real claimed agents during dogfooding instead of demo fixtures.
function hasDurableRuntimeBackend(): boolean {
  if (typeof process === "undefined") return false;
  return hasSupabaseRuntimeEnv() || Boolean(process.env.SERAI_STORE_PATH);
}

// Build + hydrate the runtime store the way the sibling DAOs (war-room, documents, run-events) do.
// The seed is demoDataset (cloned): JsonlHubStore replays its event log over this scaffold in the
// constructor — agent_claim replay needs the target workspace/project/admin to exist, so the demo
// workspace must be seeded — and SupabaseHubStore needs a workspace to resolve scope against.
// SupabaseHubStore exposes refresh() (hydrates actors before snapshot); JsonlHubStore does not.
// Sections: this path reads only snapshot().actors (kernel); enrollments come from
// listAgentEnrollments, a direct table query independent of refresh sections.
async function loadStore(scope: { workspaceId?: string }) {
  return loadRuntimeStoreSnapshot({ workspaceId: scope.workspaceId }, { sections: ["kernel"] });
}

function metadataSurfaces(metadata: unknown): string[] | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const value = (metadata as Record<string, unknown>).surfaces;
  if (!Array.isArray(value)) return undefined;
  const surfaces = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return surfaces.length > 0 ? surfaces : undefined;
}

function toConnectedAgent(
  enrollment: (typeof demoDataset.agentEnrollments)[number],
  actor?: (typeof demoDataset.actors)[number]
): ConnectedAgent {
  return {
    enrollmentId: enrollment.id,
    agentId: enrollment.agentId,
    surface: actor?.surface ?? "cli",
    surfaces: metadataSurfaces(actor?.metadata),
    displayName: actor?.displayName ?? "Agent",
    label: actor?.label ?? "Agent",
    runtimeFamily: actor?.runtimeFamily ?? "generic-agent",
    connectionMode: actor?.connectionMode ?? "cli",
    status: enrollment.status,
    tokenPreview: enrollment.tokenPreview,
    claimedAt: enrollment.claimedAt,
    lastUsedAt: enrollment.lastUsedAt
  };
}

function demoAgentsDashboard(limit = 200): AgentsDashboard {
  const scoped = demoDataset.agentEnrollments.filter(
    (enrollment) => enrollment.claimedWorkspaceId === "ws_demo" && enrollment.status !== "revoked"
  );
  const live = scoped.filter((enrollment) => {
    const actor = demoDataset.actors.find((candidate) => candidate.id === enrollment.agentId);
    return !actor || !isRetiredActor(actor);
  });
  const agents: ConnectedAgent[] = live
    .slice(0, limit)
    .map((enrollment) =>
      toConnectedAgent(
        enrollment,
        demoDataset.actors.find((candidate) => candidate.id === enrollment.agentId)
      )
    );
  return {
    source: "demo",
    workspaceId: "ws_demo",
    agents,
    retiredCount: scoped.length - live.length,
    retiredCountIsExact: true,
    scanLimitReached: false
  };
}

export async function getAgentsDashboard(input: { workspaceId?: string; limit?: number } = {}): Promise<Result<AgentsDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    // A durable JSONL store contains real connected-agent metadata, but demo mode has no verified
    // session identity to authorize against. Never reinterpret authorizeWebViewer's deliberately
    // public fixture-mode actor as authentication for durable rows: fail closed before hydration.
    if (hasDurableRuntimeBackend()) {
      return { kind: "error", message: "Authentication required." };
    }
    await authorizeWebViewer(db, demoDataset, { workspaceId: "ws_demo" });
    const data = demoAgentsDashboard(input.limit ?? 200);
    return { kind: "demo", reason: db.reason, data };
  }

  let ownerId: string;
  try {
    const authorized = await authorizeWebSession(db);
    if (!authorized) {
      return { kind: "error", message: "Authentication required.", status: 401 };
    }
    ownerId = authorized;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { kind: "error", message: error.message, status: error.status };
    }
    throw error;
  }

  let workspaceId = input.workspaceId?.trim();
  if (workspaceId) {
    // WEB-1b: a caller-named workspace is resolved through the RLS-bound scope resolver before the
    // service-role store hydrates it; a workspace the caller cannot see is refused unhydrated.
    let resolved: Awaited<ReturnType<typeof resolveWebScope>>;
    try {
      resolved = await resolveWebScope(db, { workspaceId, projectId: null });
    } catch (error) {
      if (error instanceof WebAuthError) return { kind: "error", message: error.message, status: error.status };
      throw error;
    }
    if ("error" in resolved) {
      return { kind: "error", message: resolved.error, status: resolved.error === "Authentication required." ? 401 : 403 };
    }
    workspaceId = resolved.workspaceId;
  } else {
    const owned = await db.client
      .from("workspaces")
      .select("id")
      .eq("owner_id", ownerId)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (owned.error) return { kind: "error", message: owned.error.message };
    workspaceId = (owned.data?.id as string | undefined) ?? undefined;
  }
  if (!workspaceId) {
    return {
      kind: "ok",
      data: {
        source: "supabase",
        workspaceId: "",
        agents: [],
        retiredCount: 0,
        retiredCountIsExact: true,
        scanLimitReached: false
      }
    };
  }

  // The Supabase client below is RLS-scoped, but keep the same application-layer viewer wall as
  // every runtime-store dashboard. The runtime store uses the service role, so membership must be
  // verified before any of its connected-agent snapshot can influence the response.
  const authStore = await loadStore({ workspaceId });
  try {
    await authorizeWebViewer(db, authStore.snapshot(), { workspaceId });
  } catch (error) {
    // A user with no seat in the resolved workspace is refused with its 403, like the scope and
    // session refusals above, rather than escaping the DAO as a throw the route does not catch.
    if (error instanceof WebAuthError) return { kind: "error", message: error.message, status: error.status };
    throw error;
  }

  let visible: Awaited<ReturnType<typeof collectVisibleAgentEnrollments>>;
  try {
    visible = await collectVisibleAgentEnrollments({
      limit: input.limit ?? 200,
      fetchPage: async (from, to) => {
        const result = await db.client
          .from("agent_enrollments")
          .select(
            "id, agent_id, status, token_preview, claimed_at, last_used_at, agent:agent_identities(surface, display_name, label, runtime_family, connection_mode, metadata)"
          )
          .eq("claimed_workspace_id", workspaceId)
          .neq("status", "revoked")
          .order("claimed_at", { ascending: false })
          .range(from, to);
        if (result.error) throw new Error(result.error.message);
        return (result.data ?? []) as AgentEnrollmentDashboardRow[];
      }
    });
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }

  const agents: ConnectedAgent[] = visible.rows.map((row) => {
    const actor = Array.isArray(row.agent) ? row.agent[0] : row.agent;
    return {
      enrollmentId: String(row.id),
      agentId: String(row.agent_id),
      surface: actor?.surface ?? "cli",
      surfaces: metadataSurfaces(actor?.metadata),
      displayName: actor?.display_name ?? "Agent",
      label: actor?.label ?? "Agent",
      runtimeFamily: actor?.runtime_family ?? "generic-agent",
      connectionMode: actor?.connection_mode ?? "cli",
      status: String(row.status),
      tokenPreview: String(row.token_preview),
      claimedAt: row.claimed_at ?? undefined,
      lastUsedAt: row.last_used_at ?? undefined
    };
  });

  return {
    kind: "ok",
    data: {
      source: "supabase",
      workspaceId,
      agents,
      retiredCount: visible.retiredCount,
      retiredCountIsExact: visible.retiredCountIsExact,
      scanLimitReached: visible.scanLimitReached
    }
  };
}
