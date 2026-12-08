import {
  isScratchpadNoteKind,
  isScratchpadNoteSeverity,
  isScratchpadNoteStatus,
  isScratchpadListStatus as isScratchpadListStatusCore,
  listScratchpadListItems,
  type AgentSurface,
  type HubDataset,
  type ScratchpadListItem,
  type ScratchpadNoteFace,
  type ScratchpadNoteKind,
  type ScratchpadNoteSeverity,
  type ScratchpadNoteStatus,
  type ScratchpadListStatus
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { groupScratchpadListItems, type ScratchpadCanonicalGroup } from "../scratchpad-projection";
import { requireWebScope } from "../scope-resolver";
import { isDashboardSurface } from "./triggers";

// Scratchpad notes ride the execution facet (agent-authored operational telemetry,
// alongside runs/triggers), plus the always-included kernel. Read-only: getScratchpadDashboard
// projects via the pure listScratchpadListItems over the snapshot and never flushes, so it is
// served from the shared read snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["execution"] });
}

export { isDashboardSurface };
export const isScratchpadKind = (value: unknown): value is ScratchpadNoteKind => isScratchpadNoteKind(value);
export const isScratchpadSeverity = (value: unknown): value is ScratchpadNoteSeverity => isScratchpadNoteSeverity(value);
// Two deliberately distinct guards. isScratchpadStatus admits only persistable note
// statuses and is what any future write route must use; isScratchpadListStatus also
// admits the read-only "active"/"all" projections, which can never be persisted.
export const isScratchpadStatus = (value: unknown): value is ScratchpadNoteStatus => isScratchpadNoteStatus(value);
export const isScratchpadListStatus = (value: unknown): value is ScratchpadListStatus =>
  isScratchpadListStatusCore(value);
export const isScratchpadFace = (value: unknown): value is ScratchpadNoteFace =>
  value === "scratchpad" || value === "tool-issue" || value === "harness-report";

export const SCRATCHPAD_LABEL_FACETS = [
  "optimization",
  "performance",
  "reliability",
  "ux",
  "dx",
  "docs",
  "security",
  "tooling",
  "integration",
  "operator-experience"
] as const;

export type ScratchpadKindStats = Record<ScratchpadNoteKind, number>;

export type ScratchpadDashboard = {
  source: "demo" | "supabase";
  stats: {
    total: number;
    open: number;
    occurrences: number;
    byKind: ScratchpadKindStats;
  };
  notes: ScratchpadListItem[];
  groups: ScratchpadCanonicalGroup[];
};

export type ScratchpadDashboardInput = {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  face?: ScratchpadNoteFace;
  kind?: ScratchpadNoteKind;
  status?: ScratchpadListStatus;
  labels?: string[];
  severity?: ScratchpadNoteSeverity;
  minOccurrenceCount?: number;
  updatedSince?: Date | string;
  canonicalOnly?: boolean;
};

export function buildScratchpadDashboard(
  dataset: HubDataset,
  input: ScratchpadDashboardInput & { workspaceId: string },
  source: ScratchpadDashboard["source"]
): ScratchpadDashboard {
  const notes = listScratchpadListItems(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    face: input.face,
    kind: input.kind,
    status: input.status,
    labels: input.labels,
    severity: input.severity,
    minOccurrenceCount: input.minOccurrenceCount,
    updatedSince: input.updatedSince,
    canonicalOnly: input.canonicalOnly
  });
  const groups = groupScratchpadListItems(notes);
  const byKind: ScratchpadKindStats = {
    friction: 0,
    bug: 0,
    improvement: 0,
    idea: 0,
    praise: 0
  };
  for (const group of groups) byKind[group.canonical.kind] += 1;

  return {
    source,
    stats: {
      total: groups.length,
      open: groups.filter((group) => group.canonical.status === "open").length,
      occurrences: groups.reduce((total, group) => total + group.canonical.occurrenceCount, 0),
      byKind
    },
    notes,
    groups
  };
}

export async function getScratchpadDashboard(
  input: ScratchpadDashboardInput = {}
): Promise<ScratchpadDashboard> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });

  return buildScratchpadDashboard(dataset, {
    ...input,
    workspaceId,
    projectId
  }, db.kind === "supabase" ? "supabase" : "demo");
}
