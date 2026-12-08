import {
  demoDataset,
  hasSupabaseRuntimeEnv,
  listSeatTemplates,
  effectiveSeatPolicy,
  defaultSeatTemplateForOnboarding,
  type EffectiveSeatPolicy,
  type HubDataset,
  type SeatTemplate
} from "@serai/core";
import { authorizeWebViewer } from "../../actor-auth";
import { getRequestDbClient } from "../../request-context";
import { loadRuntimeStoreSnapshot } from "../../runtime-store";
import { resolveScope, type Result, type ScopeInput } from "./scope";

export type PositionsDashboard = {
  source: "demo" | "supabase";
  workspaceId: string;
  defaultTemplateKey?: string;
  positions: SeatTemplate[];
  memberPolicies: EffectiveSeatPolicy[];
};

// Builds the positions view (templates + per-member resolved policy) from any dataset
// slice. Reused by the demo DAO and by the /api/positions mutation routes so the
// rendered view always comes through the real core resolution logic.
export function buildPositionsView(
  dataset: Pick<HubDataset, "seatTemplates" | "members">,
  workspaceId: string,
  source: "demo" | "supabase"
): PositionsDashboard {
  const def = defaultSeatTemplateForOnboarding(dataset, workspaceId);
  return {
    source,
    workspaceId,
    defaultTemplateKey: def?.key,
    positions: listSeatTemplates(dataset, workspaceId, { includeArchived: true }),
    memberPolicies: dataset.members
      .filter((member) => member.workspaceId === workspaceId)
      .map((member) => effectiveSeatPolicy(dataset, workspaceId, member))
  };
}

function demoPositionsDashboard(): PositionsDashboard {
  return buildPositionsView(demoDataset, demoDataset.workspaces[0]!.id, "demo");
}

function livePositionsRuntimeConfigured(): boolean {
  return hasSupabaseRuntimeEnv() || Boolean(process.env.SERAI_STORE_PATH);
}

// Positions reads seat templates (workspace facet) + kernel members only; seat-template
// mutations never append resource versions, so the version ledger can be skipped safely.
// Read-only: getPositionsDashboard only reads the snapshot (authorizeWebViewer + buildPositionsView)
// and never flushes, so it is served from the shared read snapshot (short TTL). The seat-template
// WRITE path lives in app/api/positions/route.ts and keeps its own per-request loadRuntimeStore.
// See lib/runtime-snapshot-cache.ts.
async function loadPositionsRuntimeStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["workspace"] });
}

export async function getPositionsDashboard(input: ScopeInput = {}): Promise<Result<PositionsDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: demoPositionsDashboard() };
  const scope = await resolveScope(db, input);
  if ("error" in scope) return { kind: "error", message: scope.error, status: scope.status };
  if (!livePositionsRuntimeConfigured()) {
    return { kind: "error", message: "Seat template runtime store is not configured." };
  }
  const store = await loadPositionsRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId });
  await authorizeWebViewer(db, store.snapshot(), { workspaceId: scope.workspaceId, projectId: scope.projectId });
  return { kind: "ok", data: buildPositionsView(store.snapshot(), scope.workspaceId, "supabase") };
}
