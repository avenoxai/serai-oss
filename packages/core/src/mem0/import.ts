import { resolveActorAccess } from "../access.js";
import { isResourceInScope } from "../context/scope.js";
import { assertSafeMemoryContent } from "../memory.js";
import { buildSafeEnvelope } from "../war-room.js";
import type { HubDataset, MemoryOffloadSource, ReconcileMemoryProposal, UUID } from "../types.js";
import { metadataString } from "./credentials.js";

// ---------------------------------------------------------------------------
// P5.R7 — explicit mem0 -> hub import (the "bring an existing mem0 account's
// memories INTO the hub" lane). The host pages the customer's mem0 account
// (buildMem0MemoryListRequest, executed with the vault-resolved key) and hands
// the raw records here. Each maps to a durable, hub-owned MemoryRecord via the
// offload-candidate staging path (source "human-import"), preserving the mem0
// id, categories, timestamps, and original metadata as lineage. PURE planning
// + a callback-driven apply, so it composes with any store backend. The hub
// OWNS the imported copy; semantic recall stays delegated to the live mem0
// connection (the locked federated-retrieval design) — nothing is re-embedded
// and nothing is lost. Idempotent across re-runs: an external mem0 id already
// staged in scope is reported, never re-written.
// ---------------------------------------------------------------------------

/** A single record as returned by mem0 v3 list/get — only the fields we map. */
export interface Mem0ImportRecord {
  id: string;
  memory?: string;
  text?: string;
  content?: string;
  metadata?: Record<string, unknown>;
  categories?: string[];
  created_at?: string;
  updated_at?: string;
}

/** A mem0 record resolved to the hub fields a durable memory needs. */
export interface Mem0ImportItem {
  externalMemoryId: string;
  namespace: string;
  subject: string;
  content: string;
  confidence: number;
  source: MemoryOffloadSource;
  extraMetadata: Record<string, unknown>;
}

export type Mem0ImportSkipReason = "empty" | "unsafe" | "duplicate-in-batch";

export interface Mem0ImportPlan {
  toImport: Mem0ImportItem[];
  alreadyImported: string[];
  skipped: { id: string; reason: Mem0ImportSkipReason }[];
}

export interface Mem0ImportStoreInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  records: Mem0ImportRecord[];
  /** When false/omitted, plan only (writes nothing). When true, stage + confirm each record. */
  apply?: boolean;
}

/** Applying a legacy-provider import creates durable workspace data and is admin-only. */
export function assertMem0ImportApplyAuthorized(
  dataset: HubDataset,
  input: Pick<Mem0ImportStoreInput, "workspaceId" | "actorId" | "apply">
): void {
  if (!input.apply) return;
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("admin")) {
    throw new Error("Applying a Mem0 import requires a workspace owner or admin identity.");
  }
}

export interface Mem0ImportResult {
  mode: "plan" | "apply";
  planned: number;
  imported: number;
  alreadyImported: string[];
  skipped: { id: string; reason: Mem0ImportSkipReason }[];
  memoryIds: UUID[];
  candidateIds: UUID[];
  reconciliationProposals?: ReconcileMemoryProposal[];
}

const defaultConfidence = 0.7;
const defaultNamespace = "mem0.import";

function recordContent(record: Mem0ImportRecord): string {
  return (record.memory ?? record.text ?? record.content ?? "").toString().trim();
}

function recordConfidence(record: Mem0ImportRecord): number {
  const raw = record.metadata?.confidence;
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value)) return defaultConfidence;
  return Math.min(1, Math.max(0, value));
}

// External mem0 ids already promoted in this scope. Candidates persist their metadata
// (unlike the memories row, which writes metadata {}), so the externalMemoryId lineage
// survives a reload, but only the offloaded success state is an import idempotency hit.
function importedExternalIds(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): Set<string> {
  const ids = new Set<string>();
  for (const candidate of dataset.memoryOffloadCandidates ?? []) {
    if (!isResourceInScope(candidate, workspaceId, projectId)) continue;
    if (candidate.status !== "offloaded") continue;
    const externalId = candidate.metadata?.externalMemoryId;
    if (typeof externalId === "string" && externalId) ids.add(externalId);
  }
  return ids;
}

/**
 * Plan a mem0 import: resolve each record to hub fields, drop empty / secret-shaped /
 * oversized content (assertSafeMemoryContent), and dedup by external mem0 id so re-runs
 * are idempotent (an id already offloaded in scope is reported alreadyImported, never
 * re-written). Subject is qualified by the stable external id so two distinct records can
 * never collide on (namespace, subject) and silently supersede one another. PURE: reads the
 * dataset, mutates nothing.
 */
export function planMem0Import(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; records: Mem0ImportRecord[] }
): Mem0ImportPlan {
  const existing = importedExternalIds(dataset, input.workspaceId, input.projectId);
  const seenInBatch = new Set<string>();
  const plan: Mem0ImportPlan = { toImport: [], alreadyImported: [], skipped: [] };

  for (const record of input.records ?? []) {
    const externalId = (record.id ?? "").toString().trim();
    const content = recordContent(record);
    if (!externalId || !content) {
      plan.skipped.push({ id: externalId || "(missing-id)", reason: "empty" });
      continue;
    }
    if (existing.has(externalId)) {
      plan.alreadyImported.push(externalId);
      continue;
    }
    if (seenInBatch.has(externalId)) {
      plan.skipped.push({ id: externalId, reason: "duplicate-in-batch" });
      continue;
    }
    const namespace = metadataString(record.metadata, "namespace") ?? defaultNamespace;
    const metadataSubject = metadataString(record.metadata, "subject");
    const subject = metadataSubject ? `${metadataSubject}#mem0:${externalId}` : `mem0:${externalId}`;
    try {
      assertSafeMemoryContent([namespace, subject, content].join("\n"), "mem0 import record");
    } catch {
      plan.skipped.push({ id: externalId, reason: "unsafe" });
      continue;
    }
    seenInBatch.add(externalId);
    const safeLineage = buildSafeEnvelope({
      mem0Categories: record.categories ?? [],
      mem0CreatedAt: record.created_at,
      mem0UpdatedAt: record.updated_at,
      mem0Metadata: record.metadata ?? {}
    });
    plan.toImport.push({
      externalMemoryId: externalId,
      namespace,
      subject,
      content,
      confidence: recordConfidence(record),
      source: "human-import",
      extraMetadata: {
        importedFrom: "mem0",
        externalMemoryId: externalId,
        ...safeLineage
      }
    });
  }
  return plan;
}

/**
 * Apply a planned import through callbacks bound to a store's offload-candidate + confirm
 * methods. Kept callback-driven so this stays free of store/dataset typing (no circular import
 * with the store contract). Each item is staged then promoted to a durable memory; returns the
 * ids written.
 */
export function applyMem0ImportPlan(
  plan: Mem0ImportPlan,
  apply: {
    createCandidate: (item: Mem0ImportItem) => { id: UUID };
    confirm: (candidateId: UUID) => { memoryId?: UUID };
  }
): { imported: number; memoryIds: UUID[]; candidateIds: UUID[] } {
  const memoryIds: UUID[] = [];
  const candidateIds: UUID[] = [];
  for (const item of plan.toImport) {
    const candidate = apply.createCandidate(item);
    candidateIds.push(candidate.id);
    const { memoryId } = apply.confirm(candidate.id);
    if (memoryId) memoryIds.push(memoryId);
  }
  return { imported: memoryIds.length, memoryIds, candidateIds };
}
