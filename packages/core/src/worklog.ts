import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { isIsoInstant, isoInstantToEpochMs } from "./iso-instant.js";
import { createReceipt, sha256 } from "./receipt.js";
import { buildSafeEnvelope } from "./war-room.js";
import type {
  AgentSurface,
  HubDataset,
  ResourceScope,
  ScopedResource,
  ToolCallReceipt,
  UUID,
  WorklogEntry,
  WorklogEntryKind,
  WorklogEntryRefs
} from "./types.js";

export const WORKLOG_ENTRY_KINDS: WorklogEntryKind[] = ["decision", "milestone", "direction"];
export const WORKLOG_APPEND_TOOL = "hub_append_worklog";
export const WORKLOG_GET_TOOL = "hub_get_worklog";

const TITLE_MAX = 80;
export const WORKLOG_SUMMARY_MAX = 400;
const REF_KEYS = ["receiptIds", "commits", "docs", "tasks", "links"] as const;

export function isWorklogEntryKind(value: unknown): value is WorklogEntryKind {
  return typeof value === "string" && (WORKLOG_ENTRY_KINDS as string[]).includes(value);
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function assertWorklogWriteAccess(dataset: HubDataset, workspaceId: UUID, actorId: UUID): void {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Worklog mutations require an editor-capable agent identity.");
  }
}

function normalizeTitle(value: string): string {
  const title = value.trim();
  if (!title) throw new Error("Worklog title must be non-empty.");
  if (title.length > TITLE_MAX) throw new Error("Worklog title must be at most 80 characters.");
  return title;
}

function normalizeSummary(value: string): string {
  const summary = value.trim();
  if (!summary) throw new Error("Worklog summary must be non-empty.");
  if (summary.length > WORKLOG_SUMMARY_MAX) throw new Error("Worklog summary must be at most 400 characters.");
  return summary;
}

function normalizeRefs(refs?: WorklogEntryRefs): WorklogEntryRefs | undefined {
  if (!refs) return undefined;
  const normalized: WorklogEntryRefs = {};
  for (const key of REF_KEYS) {
    const values = refs[key];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
      throw new Error(`Worklog refs.${key} must be an array of strings.`);
    }
    const clean = values.map((value) => value.trim()).filter(Boolean);
    if (clean.length > 0) normalized[key] = clean;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export interface CreateWorklogEntryInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: string;
  kind: WorklogEntryKind;
  title: string;
  summary: string;
  refs?: WorklogEntryRefs;
  recordedAt?: string;
  now?: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function createWorklogEntry(input: CreateWorklogEntryInput): { record: WorklogEntry; receipt: ToolCallReceipt } {
  assertWorklogWriteAccess(input.dataset, input.workspaceId, input.actorId);
  if (!isWorklogEntryKind(input.kind)) {
    throw new Error("Worklog kind must be one of: decision, milestone, direction.");
  }
  const title = normalizeTitle(input.title);
  const summary = normalizeSummary(input.summary);
  const refs = normalizeRefs(input.refs);
  const now = input.now ?? new Date().toISOString();
  if (input.now !== undefined && !isIsoInstant(input.now)) {
    throw new Error(`Worklog now must be an ISO-8601 timestamp with a zone; got ${JSON.stringify(input.now)}.`);
  }
  // A bare calendar date keeps the meaning every reader gave it (UTC midnight) and is stored as that
  // instant, so the since filter and this field accept the same shapes. A time without a zone is refused.
  const recordedAt = input.recordedAt === undefined
    ? now
    : DATE_ONLY.test(input.recordedAt) ? `${input.recordedAt}T00:00:00.000Z` : input.recordedAt;
  if (!isIsoInstant(recordedAt)) {
    throw new Error(`Worklog recordedAt must be an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date; got ${JSON.stringify(input.recordedAt)}.`);
  }

  const record: WorklogEntry = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId?.trim() || undefined,
    kind: input.kind,
    title,
    summary,
    refs,
    recordedAt,
    createdAt: now
  };

  const receiptInput = buildSafeEnvelope({
    kind: record.kind,
    title: record.title,
    summary: record.summary,
    refs: record.refs,
    scope: record.scope,
    projectId: record.projectId,
    surface: record.surface,
    recordedAt: record.recordedAt
  });

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: WORKLOG_APPEND_TOOL,
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(record),
    input: receiptInput,
    metadata: {
      display: receiptInput
    }
  });

  return { record, receipt };
}

export function settleWorklogReceipt(
  receipt: ToolCallReceipt,
  completedAt = new Date().toISOString()
): ToolCallReceipt {
  return {
    ...receipt,
    status: "executed",
    completedAt
  };
}

export interface ListWorklogEntriesInput {
  workspaceId: UUID;
  projectId?: UUID;
  kind?: WorklogEntryKind;
  since?: string;
  limit?: number;
}

function compareWorklogEntriesDesc(left: WorklogEntry, right: WorklogEntry): number {
  const recordedDelta = Date.parse(right.recordedAt) - Date.parse(left.recordedAt);
  if (recordedDelta !== 0) return recordedDelta;
  const createdDelta = Date.parse(right.createdAt) - Date.parse(left.createdAt);
  if (createdDelta !== 0) return createdDelta;
  return right.id.localeCompare(left.id);
}

export function listWorklogEntries(
  dataset: HubDataset,
  input: ListWorklogEntriesInput
): WorklogEntry[] {
  let entries = (dataset.worklogEntries ?? [])
    .filter((record) => inScope(record, input.workspaceId, input.projectId));
  if (input.kind) entries = entries.filter((record) => record.kind === input.kind);
  if (input.since) {
    // A bare calendar date keeps the meaning it always had here (UTC midnight). A time without a zone is
    // refused: it used to be read in the host's local zone, so the same flag meant a different window per host.
    const sinceMs = isoInstantToEpochMs(DATE_ONLY.test(input.since) ? `${input.since}T00:00:00Z` : input.since);
    if (sinceMs === null) {
      throw new Error(`Worklog since must be an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date; got ${JSON.stringify(input.since)}.`);
    }
    entries = entries.filter((record) => Date.parse(record.recordedAt) >= sinceMs);
  }
  const sorted = entries.sort(compareWorklogEntriesDesc);
  const limit = input.limit ?? 20;
  return typeof limit === "number" && limit >= 0 ? sorted.slice(0, limit) : sorted;
}

export interface BuildWorklogDigestInput extends ListWorklogEntriesInput {
  now: string;
}

function formatAge(recordedAt: string, now: string): string {
  const recorded = Date.parse(recordedAt);
  const current = Date.parse(now);
  if (!Number.isFinite(recorded) || !Number.isFinite(current)) return "unknown age";
  const deltaMs = Math.max(0, current - recorded);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  return `${weeks}w ago`;
}

export function buildWorklogDigest(
  dataset: HubDataset,
  input: BuildWorklogDigestInput
): string[] {
  return listWorklogEntries(dataset, { ...input, limit: 5 })
    .map((entry) => `[${entry.kind}] ${formatAge(entry.recordedAt, input.now)} · ${entry.title} (${entry.surface})`);
}
