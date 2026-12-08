import { sha256 } from "../receipt.js";
import { incrementRetrievalUsage } from "../retrieval/usage.js";
import type {
  HubDataset,
  RetrievalReceipt,
  RetrievalSourceKind,
  RetrievalUsageRecord,
  UUID
} from "../types.js";

export interface ContextExposureRecord {
  id: string;
  workspaceId: string;
  projectId?: string;
  sessionId?: string;
  retrievalReceiptId?: string;
  itemRef: { sourceKind: string; sourceId: string };
  rank: number;
  score: number;
  selected: boolean;
  rendered: boolean;
  dropReason?: string;
  /**
   * When an agent explicitly cited this rendered item. Use is evidence of USE, not of valence, so
   * it deliberately lives outside the write-once `outcome` slot — stamping a verdict here would
   * foreclose the first evidence-backed helped/misled that arrives later (W-37-10).
   */
  usedAt?: string;
  outcome?: "helped" | "ignored" | "misled" | "unknown";
  recordedAt: string;
}

export type ContextExposureItemRef = ContextExposureRecord["itemRef"];
export type ContextExposureOutcome = NonNullable<ContextExposureRecord["outcome"]>;

export interface ContextExposureCandidate {
  itemRef: ContextExposureItemRef;
  rank: number;
  score: number;
  selected: boolean;
  dropReason?: string;
}

export interface RecordContextExposuresInput {
  workspaceId: UUID;
  projectId?: UUID;
  sessionId?: UUID;
  retrievalReceipt: Pick<RetrievalReceipt, "id" | "workspaceId" | "projectId" | "createdAt">;
  candidates: readonly ContextExposureCandidate[];
  recordedAt?: string;
}

export interface ContextExposurePatch {
  retrievalReceiptId: UUID;
  itemRefs: readonly ContextExposureItemRef[];
  rendered?: true;
  /** First-write-wins ISO timestamp of explicit citation use; a replay is a no-op, never a throw. */
  usedAt?: string;
  outcome?: ContextExposureOutcome;
}

export interface ContextExposureRepository {
  appendContextExposures(records: readonly ContextExposureRecord[]): ContextExposureRecord[];
  patchContextExposures(patch: ContextExposurePatch): ContextExposureRecord[];
}

export interface ContextCitationUseStore extends ContextExposureRepository {
  snapshot(): Pick<HubDataset, "contextExposures" | "retrievalReceipts" | "retrievalUsage">;
  appendRetrievalUsage(record: RetrievalUsageRecord): RetrievalUsageRecord;
}

export interface RecordContextCitationUseInput {
  workspaceId: UUID;
  projectId?: UUID;
  retrievalReceiptId: UUID;
  citationIds: readonly UUID[];
  usedAt: string;
}

export interface ContextCitationUseResult {
  retrievalReceiptId: UUID;
  requestedCitationCount: number;
  matchedCitationCount: number;
  newlyRecordedCount: number;
  usageIncrementCount: number;
  skippedCitationIds: UUID[];
  status: "recorded" | "already-recorded" | "no-rendered-match" | "no-match" | "receipt-not-found" | "scope-mismatch";
}

export type ContextExposureRankBucket = "1" | "2-3" | "4-10" | "11+";

export interface ContextExposureConversionRow {
  evidenceClass: "outcome";
  offered: number;
  selected: number;
  rendered: number;
  outcomeCount: number;
  knownOutcomeCount: number;
  helped: number;
  ignored: number;
  misled: number;
  unknown: number;
  selectionRate: number;
  renderCoverage: number;
  outcomeCoverage: number;
  conversionRate: number;
}

export interface ContextExposureSummary {
  evidenceClass: "outcome";
  scope: { workspaceId: UUID; projectId?: UUID };
  totals: ContextExposureConversionRow;
  bySourceKind: Array<ContextExposureConversionRow & { sourceKind: string }>;
  byRankBucket: Array<ContextExposureConversionRow & { rankBucket: ContextExposureRankBucket }>;
}

export interface SummarizeContextExposuresInput {
  workspaceId: UUID;
  projectId?: UUID;
  since?: string;
  until?: string;
}

function normalizeRequiredText(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Context exposure ${field} must be non-empty.`);
  return normalized;
}

function normalizeItemRef(itemRef: ContextExposureItemRef): ContextExposureItemRef {
  return {
    sourceKind: normalizeRequiredText(itemRef.sourceKind, "itemRef.sourceKind"),
    sourceId: normalizeRequiredText(itemRef.sourceId, "itemRef.sourceId")
  };
}

function itemRefKey(itemRef: ContextExposureItemRef): string {
  return JSON.stringify([itemRef.sourceKind, itemRef.sourceId]);
}

function receiptItemKey(record: ContextExposureRecord): string | undefined {
  if (!record.retrievalReceiptId) return undefined;
  return JSON.stringify([
    record.workspaceId,
    record.retrievalReceiptId,
    record.itemRef.sourceKind,
    record.itemRef.sourceId
  ]);
}

/**
 * Pick the one row that represents duplicate evidence for a receipt item. The ordering is part of
 * the durable natural-key contract: rendered beats unrendered, selected beats unselected, lower
 * rank wins, and a complete tie preserves the first occurrence.
 */
export function preferredContextExposureRecord(
  first: ContextExposureRecord,
  candidate: ContextExposureRecord
): ContextExposureRecord {
  if (first.rendered !== candidate.rendered) return candidate.rendered ? candidate : first;
  if (first.selected !== candidate.selected) return candidate.selected ? candidate : first;
  if (first.rank !== candidate.rank) return candidate.rank < first.rank ? candidate : first;
  return first;
}

function deduplicateContextExposureRecords(
  records: readonly ContextExposureRecord[]
): ContextExposureRecord[] {
  const deduplicated: ContextExposureRecord[] = [];
  const indexByNaturalKey = new Map<string, number>();
  for (const record of records) {
    const key = receiptItemKey(record);
    if (key === undefined) {
      deduplicated.push(record);
      continue;
    }
    const existingIndex = indexByNaturalKey.get(key);
    if (existingIndex === undefined) {
      indexByNaturalKey.set(key, deduplicated.length);
      deduplicated.push(record);
      continue;
    }
    deduplicated[existingIndex] = preferredContextExposureRecord(deduplicated[existingIndex]!, record);
  }
  return deduplicated;
}

function validateTimestamp(value: string, field: string): string {
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`Context exposure ${field} must be an ISO timestamp; got ${value}.`);
  }
  return value;
}

function sameProject(left: string | undefined, right: string | undefined): boolean {
  return (left ?? undefined) === (right ?? undefined);
}

function requireRetrievalReceipt(
  dataset: Pick<HubDataset, "retrievalReceipts">,
  retrievalReceiptId: UUID,
  scope?: { workspaceId: UUID; projectId?: UUID }
) {
  const receipt = dataset.retrievalReceipts.find((candidate) => candidate.id === retrievalReceiptId);
  if (!receipt) {
    throw new Error(`Context exposure retrieval receipt ${retrievalReceiptId} was not found; outcome evidence is required.`);
  }
  if (scope && (receipt.workspaceId !== scope.workspaceId || !sameProject(receipt.projectId, scope.projectId))) {
    throw new Error(`Context exposure retrieval receipt ${retrievalReceiptId} is outside the requested scope.`);
  }
  return receipt;
}

function validateRecord(record: ContextExposureRecord): ContextExposureRecord {
  const itemRef = normalizeItemRef(record.itemRef);
  if (!Number.isInteger(record.rank) || record.rank < 1) {
    throw new Error(`Context exposure rank must be a positive integer; got ${record.rank}.`);
  }
  if (!Number.isFinite(record.score)) {
    throw new Error(`Context exposure score must be finite; got ${record.score}.`);
  }
  if (record.rendered && !record.selected) {
    throw new Error("Context exposure cannot be rendered unless it was selected.");
  }
  if (record.usedAt && !record.rendered) {
    throw new Error("Context exposure cannot record citation use until the item was rendered.");
  }
  if (record.outcome && !record.rendered) {
    throw new Error("Context exposure cannot record an outcome until the item was rendered.");
  }
  return {
    ...record,
    id: normalizeRequiredText(record.id, "id"),
    workspaceId: normalizeRequiredText(record.workspaceId, "workspaceId"),
    ...(record.projectId ? { projectId: normalizeRequiredText(record.projectId, "projectId") } : {}),
    ...(record.sessionId ? { sessionId: normalizeRequiredText(record.sessionId, "sessionId") } : {}),
    ...(record.retrievalReceiptId
      ? { retrievalReceiptId: normalizeRequiredText(record.retrievalReceiptId, "retrievalReceiptId") }
      : {}),
    itemRef,
    ...(record.dropReason ? { dropReason: normalizeRequiredText(record.dropReason, "dropReason") } : {}),
    ...(record.usedAt ? { usedAt: validateTimestamp(record.usedAt, "usedAt") } : {}),
    recordedAt: validateTimestamp(record.recordedAt, "recordedAt")
  };
}

function immutableDecisionEvidence(
  record: ContextExposureRecord
): Omit<ContextExposureRecord, "id" | "rendered" | "usedAt" | "outcome"> {
  const { id: _id, rendered: _rendered, usedAt: _usedAt, outcome: _outcome, ...decision } = record;
  return decision;
}

export function appendContextExposuresToDataset(
  dataset: Pick<HubDataset, "contextExposures">,
  records: readonly ContextExposureRecord[]
): ContextExposureRecord[] {
  const normalized = deduplicateContextExposureRecords(records.map(validateRecord));
  const resolved: ContextExposureRecord[] = [];
  for (const record of normalized) {
    const existing = dataset.contextExposures.find((candidate) =>
      candidate.id === record.id ||
      (record.retrievalReceiptId !== undefined &&
        candidate.workspaceId === record.workspaceId &&
        candidate.retrievalReceiptId === record.retrievalReceiptId &&
        itemRefKey(candidate.itemRef) === itemRefKey(record.itemRef))
    );
    if (existing) {
      if (JSON.stringify(immutableDecisionEvidence(existing)) !== JSON.stringify(immutableDecisionEvidence(record))) {
        throw new Error(`Context exposure ${record.id} already exists and cannot mutate its decision evidence.`);
      }
      resolved.push(existing);
      continue;
    }
    resolved.push(record);
  }
  for (const record of resolved) {
    if (!dataset.contextExposures.some((candidate) => candidate.id === record.id)) {
      dataset.contextExposures.push(record);
    }
  }
  return resolved;
}

export function patchContextExposuresInDataset(
  dataset: Pick<HubDataset, "contextExposures" | "retrievalReceipts">,
  patch: ContextExposurePatch
): ContextExposureRecord[] {
  const retrievalReceiptId = normalizeRequiredText(patch.retrievalReceiptId, "retrievalReceiptId");
  if (!patch.rendered && patch.usedAt === undefined && patch.outcome === undefined) {
    throw new Error("Context exposure patch must mark rendered, mark citation use, or provide an outcome.");
  }
  if (patch.itemRefs.length === 0) {
    throw new Error("Context exposure patch must include at least one itemRef.");
  }
  const itemRefs = patch.itemRefs.map(normalizeItemRef);
  const uniqueKeys = new Set(itemRefs.map(itemRefKey));
  if (uniqueKeys.size !== itemRefs.length) {
    throw new Error("Context exposure patch itemRefs must be unique.");
  }
  const records = itemRefs.map((itemRef) => {
    const record = dataset.contextExposures.find((candidate) =>
      candidate.retrievalReceiptId === retrievalReceiptId && itemRefKey(candidate.itemRef) === itemRefKey(itemRef)
    );
    if (!record) {
      throw new Error(`Context exposure ${itemRef.sourceKind}:${itemRef.sourceId} was not found for retrieval receipt ${retrievalReceiptId}.`);
    }
    return record;
  });
  const first = records[0]!;
  requireRetrievalReceipt(dataset, retrievalReceiptId, {
    workspaceId: first.workspaceId,
    ...(first.projectId ? { projectId: first.projectId } : {})
  });
  const usedAt = patch.usedAt === undefined ? undefined : validateTimestamp(patch.usedAt, "usedAt");
  const updates = records.map((record): ContextExposureRecord => {
    if (patch.rendered && !record.selected) {
      throw new Error(`Context exposure ${record.id} cannot be rendered because it was not selected.`);
    }
    const willBeRendered = record.rendered || Boolean(patch.rendered);
    if (usedAt !== undefined && !willBeRendered) {
      throw new Error(`Context exposure ${record.id} cannot record citation use until the item was rendered.`);
    }
    if (patch.outcome !== undefined && !willBeRendered) {
      throw new Error(`Context exposure ${record.id} cannot record an outcome until the item was rendered.`);
    }
    if (patch.outcome !== undefined && record.outcome !== undefined && record.outcome !== patch.outcome) {
      throw new Error(`Context exposure ${record.id} already has outcome ${record.outcome} and cannot be rewritten.`);
    }
    return {
      ...record,
      ...(patch.rendered ? { rendered: true as const } : {}),
      // Use is monotonic and first-write-wins: a replayed citation use must stay a silent no-op so
      // the aggregate increment below can key on it, unlike the verdict slot which refuses rewrites.
      ...(usedAt !== undefined && record.usedAt === undefined ? { usedAt } : {}),
      ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {})
    };
  });
  for (const update of updates) {
    const index = dataset.contextExposures.findIndex((candidate) => candidate.id === update.id);
    dataset.contextExposures[index] = update;
  }
  return updates;
}

export function recordContextExposures(
  store: ContextExposureRepository,
  input: RecordContextExposuresInput
): ContextExposureRecord[] {
  const receipt = input.retrievalReceipt;
  if (receipt.workspaceId !== input.workspaceId || !sameProject(receipt.projectId, input.projectId)) {
    throw new Error(`Context exposure retrieval receipt ${receipt.id} is outside the requested scope.`);
  }
  const recordedAt = validateTimestamp(input.recordedAt ?? receipt.createdAt, "recordedAt");
  const records = input.candidates.map((candidate): ContextExposureRecord => {
    const itemRef = normalizeItemRef(candidate.itemRef);
    return validateRecord({
      id: sha256({
        kind: "context-exposure.v1",
        workspaceId: input.workspaceId,
        projectId: input.projectId ?? null,
        retrievalReceiptId: receipt.id,
        itemRef
      }),
      workspaceId: input.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      retrievalReceiptId: receipt.id,
      itemRef,
      rank: candidate.rank,
      score: candidate.score,
      selected: candidate.selected,
      rendered: false,
      ...(candidate.dropReason ? { dropReason: candidate.dropReason } : {}),
      recordedAt
    });
  });
  return store.appendContextExposures(records);
}

/** Renderer-facing pure seam; persist the returned patch through applyContextExposurePatch. */
export function markRendered(
  receiptId: UUID,
  itemRefs: readonly ContextExposureItemRef[]
): ContextExposurePatch {
  return { retrievalReceiptId: receiptId, itemRefs, rendered: true };
}

/** Citation-sensor seam; persist the returned patch through applyContextExposurePatch. */
export function markContextCitationUse(
  receiptId: UUID,
  itemRefs: readonly ContextExposureItemRef[],
  usedAt: string
): ContextExposurePatch {
  return { retrievalReceiptId: receiptId, itemRefs, usedAt };
}

export function applyContextExposurePatch(
  store: ContextExposureRepository,
  patch: ContextExposurePatch
): ContextExposureRecord[] {
  return store.patchContextExposures(patch);
}

export function recordContextExposureOutcome(
  store: ContextExposureRepository,
  input: {
    retrievalReceiptId: UUID;
    itemRefs: readonly ContextExposureItemRef[];
    outcome: ContextExposureOutcome;
  }
): ContextExposureRecord[] {
  return store.patchContextExposures(input);
}

const retrievalSourceKinds = new Set<RetrievalSourceKind>([
  "docs",
  "chats",
  "receipts",
  "repo_code",
  "memories",
  "skills",
  "tools"
]);

function citationItemsFromReceipt(receipt: RetrievalReceipt): Array<{
  citationId: UUID;
  sourceKind: RetrievalSourceKind;
  sourceId: string;
}> {
  const rawItems = receipt.metadata?.items;
  if (!Array.isArray(rawItems)) return [];
  return rawItems.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (
      typeof record.citationId !== "string" || !record.citationId.trim() ||
      typeof record.sourceKind !== "string" || !retrievalSourceKinds.has(record.sourceKind as RetrievalSourceKind) ||
      typeof record.sourceId !== "string" || !record.sourceId.trim()
    ) return [];
    return [{
      citationId: record.citationId.trim(),
      sourceKind: record.sourceKind as RetrievalSourceKind,
      sourceId: record.sourceId.trim()
    }];
  });
}

/**
 * Convert explicit citation use into receipt-bound per-decision evidence, then update the bounded
 * workspace aggregate only for first-time use. A used citation proves use, not valence, so it is
 * stamped on the dedicated `usedAt` marker and the write-once `outcome` slot is left untouched —
 * helped/misled still requires a separate explicit feedback path, and that verdict can still land
 * after the sensor fired (W-37-10). Replays are idempotent because an exposure that already
 * carries `usedAt` never increments the aggregate again; the verdict plays no part in that key.
 */
export function recordContextCitationUse(
  store: ContextCitationUseStore,
  input: RecordContextCitationUseInput
): ContextCitationUseResult {
  const citationIds = [...new Set(input.citationIds.map((id) => id.trim()).filter(Boolean))];
  const base = {
    retrievalReceiptId: input.retrievalReceiptId,
    requestedCitationCount: citationIds.length
  };
  const snapshot = store.snapshot();
  const receipt = snapshot.retrievalReceipts.find((candidate) => candidate.id === input.retrievalReceiptId);
  if (!receipt) {
    return {
      ...base,
      matchedCitationCount: 0,
      newlyRecordedCount: 0,
      usageIncrementCount: 0,
      skippedCitationIds: citationIds,
      status: "receipt-not-found"
    };
  }
  if (receipt.workspaceId !== input.workspaceId || !sameProject(receipt.projectId, input.projectId)) {
    return {
      ...base,
      matchedCitationCount: 0,
      newlyRecordedCount: 0,
      usageIncrementCount: 0,
      skippedCitationIds: citationIds,
      status: "scope-mismatch"
    };
  }
  const itemByCitation = new Map(citationItemsFromReceipt(receipt).map((item) => [item.citationId, item]));
  const matched = citationIds.flatMap((citationId) => {
    const item = itemByCitation.get(citationId);
    return item ? [{ citationId, item }] : [];
  });
  const newlyUsedByRef = new Map<string, (typeof matched)[number]["item"]>();
  let alreadyRecordedCount = 0;
  for (const { item } of matched) {
    const exposure = snapshot.contextExposures.find((candidate) =>
      candidate.retrievalReceiptId === receipt.id &&
      candidate.itemRef.sourceKind === item.sourceKind &&
      candidate.itemRef.sourceId === item.sourceId
    );
    if (exposure?.rendered && exposure.usedAt === undefined) {
      newlyUsedByRef.set(itemRefKey(item), item);
    } else if (exposure?.rendered && exposure.usedAt !== undefined) {
      alreadyRecordedCount += 1;
    }
  }
  const newlyUsed = [...newlyUsedByRef.values()];
  const usedAt = validateTimestamp(input.usedAt, "usedAt");
  // Deterministic preflight must finish before consuming citation evidence. This
  // does not promise atomicity if a subsequent store write fails.
  const usage = incrementRetrievalUsage({
    existing: snapshot.retrievalUsage,
    workspaceId: input.workspaceId,
    items: newlyUsed.map((item) => ({ sourceKind: item.sourceKind, sourceId: item.sourceId })),
    usedAt
  });
  if (newlyUsed.length > 0) {
    applyContextExposurePatch(store, markContextCitationUse(
      receipt.id,
      newlyUsed.map((item) => ({ sourceKind: item.sourceKind, sourceId: item.sourceId })),
      usedAt
    ));
  }
  usage.forEach((record) => store.appendRetrievalUsage(record));
  const newlyUsedKeys = new Set(newlyUsed.map((item) => itemRefKey(item)));
  const skippedCitationIds = citationIds.filter((citationId) => {
    const item = itemByCitation.get(citationId);
    return !item || !newlyUsedKeys.has(itemRefKey(item));
  });
  return {
    ...base,
    matchedCitationCount: matched.length,
    newlyRecordedCount: newlyUsed.length,
    usageIncrementCount: usage.length,
    skippedCitationIds,
    status: newlyUsed.length > 0
      ? "recorded"
      : alreadyRecordedCount > 0
        ? "already-recorded"
        : matched.length > 0
          ? "no-rendered-match"
          : "no-match"
  };
}

function rankBucket(rank: number): ContextExposureRankBucket {
  if (rank === 1) return "1";
  if (rank <= 3) return "2-3";
  if (rank <= 10) return "4-10";
  return "11+";
}

function roundedRate(numerator: number, denominator: number): number {
  if (denominator === 0) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

function conversionRow(records: readonly ContextExposureRecord[]): ContextExposureConversionRow {
  const selected = records.filter((record) => record.selected).length;
  const rendered = records.filter((record) => record.rendered).length;
  const helped = records.filter((record) => record.outcome === "helped").length;
  const ignored = records.filter((record) => record.outcome === "ignored").length;
  const misled = records.filter((record) => record.outcome === "misled").length;
  const unknown = records.filter((record) => record.outcome === "unknown").length;
  const knownOutcomeCount = helped + ignored + misled;
  const outcomeCount = knownOutcomeCount + unknown;
  return {
    evidenceClass: "outcome",
    offered: records.length,
    selected,
    rendered,
    outcomeCount,
    knownOutcomeCount,
    helped,
    ignored,
    misled,
    unknown,
    selectionRate: roundedRate(selected, records.length),
    renderCoverage: roundedRate(rendered, selected),
    outcomeCoverage: roundedRate(outcomeCount, rendered),
    conversionRate: roundedRate(helped, knownOutcomeCount)
  };
}

export function summarizeContextExposures(
  dataset: Pick<HubDataset, "contextExposures">,
  input: SummarizeContextExposuresInput
): ContextExposureSummary {
  const sinceMs = input.since === undefined ? undefined : Date.parse(input.since);
  const untilMs = input.until === undefined ? undefined : Date.parse(input.until);
  if (input.since !== undefined && !Number.isFinite(sinceMs)) {
    throw new Error(`Context exposure summary since must be an ISO timestamp; got ${input.since}.`);
  }
  if (input.until !== undefined && !Number.isFinite(untilMs)) {
    throw new Error(`Context exposure summary until must be an ISO timestamp; got ${input.until}.`);
  }
  const scoped = dataset.contextExposures.filter((record) => {
    if (record.workspaceId !== input.workspaceId || !sameProject(record.projectId, input.projectId)) return false;
    const recordedAtMs = Date.parse(record.recordedAt);
    if (sinceMs !== undefined && recordedAtMs < sinceMs) return false;
    if (untilMs !== undefined && recordedAtMs > untilMs) return false;
    return true;
  });
  const sourceKinds = [...new Set(scoped.map((record) => record.itemRef.sourceKind))].sort();
  const buckets: ContextExposureRankBucket[] = ["1", "2-3", "4-10", "11+"];
  return {
    evidenceClass: "outcome",
    scope: {
      workspaceId: input.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {})
    },
    totals: conversionRow(scoped),
    bySourceKind: sourceKinds.map((sourceKind) => ({
      sourceKind,
      ...conversionRow(scoped.filter((record) => record.itemRef.sourceKind === sourceKind))
    })),
    byRankBucket: buckets
      .map((bucket) => ({
        rankBucket: bucket,
        ...conversionRow(scoped.filter((record) => rankBucket(record.rank) === bucket))
      }))
      .filter((row) => row.offered > 0)
  };
}
