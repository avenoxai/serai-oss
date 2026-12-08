import {
  isWorklogEntryKind,
  listWorklogEntries,
  type HubDataset,
  type WorklogEntry,
  type WorklogEntryKind,
  type WorklogEntryRefs
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";

export const WORKLOG_PAGE_LIMIT = 50;
export const WORKLOG_PAGE_CAP = 200;

export type WorklogTimelineEntry = {
  id: string;
  kind: WorklogEntryKind;
  title: string;
  summary: string;
  actorId: string;
  actorLabel: string;
  surface: string;
  scope: "project" | "global";
  projectId?: string;
  refs?: WorklogEntryRefs;
  recordedAt: string;
  createdAt: string;
  relativeAge: string;
};

export type WorklogDashboard = {
  source: "demo" | "supabase";
  kind: WorklogEntryKind | null;
  limit: number;
  total: number;
  hasMore: boolean;
  entries: WorklogTimelineEntry[];
};

export type WorklogDashboardInput = {
  workspaceId?: string;
  projectId?: string;
  kind?: WorklogEntryKind;
  limit?: number;
};

// Read-only: getWorklogDashboard projects via the pure listWorklogEntries over the snapshot and
// never flushes, so it is served from the shared read snapshot (short TTL). See
// lib/runtime-snapshot-cache.ts.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["worklog"] });
}

function boundedLimit(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return WORKLOG_PAGE_LIMIT;
  return Math.min(WORKLOG_PAGE_CAP, Math.max(1, Math.floor(value)));
}

function actorLabel(dataset: HubDataset, actorId: string): string {
  const actor = dataset.actors.find((item) => item.id === actorId);
  return actor?.displayName || actor?.label || actorId;
}

function relativeAge(iso: string, now = new Date()): string {
  const ageMs = Math.max(0, now.getTime() - Date.parse(iso));
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function timelineEntry(dataset: HubDataset, entry: WorklogEntry, now: Date): WorklogTimelineEntry {
  return {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    summary: entry.summary,
    actorId: entry.actorId,
    actorLabel: actorLabel(dataset, entry.actorId),
    surface: entry.surface,
    scope: entry.scope,
    projectId: entry.projectId,
    refs: entry.refs,
    recordedAt: entry.recordedAt,
    createdAt: entry.createdAt,
    relativeAge: relativeAge(entry.recordedAt, now)
  };
}

export const isWorklogKind = (value: unknown): value is WorklogEntryKind => isWorklogEntryKind(value);

export async function getWorklogDashboard(input: WorklogDashboardInput = {}): Promise<WorklogDashboard> {
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  await authorizeWebViewer(db, dataset, { workspaceId, projectId });

  const allEntries = listWorklogEntries(dataset, {
    workspaceId,
    projectId,
    kind: input.kind,
    limit: -1
  });
  const limit = boundedLimit(input.limit);
  const now = new Date();
  const entries = allEntries.slice(0, limit).map((entry) => timelineEntry(dataset, entry, now));

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    kind: input.kind ?? null,
    limit,
    total: allEntries.length,
    hasMore: allEntries.length > entries.length,
    entries
  };
}
