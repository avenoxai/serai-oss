import type {
  AgentSurface,
  HookEventName,
  HubDataset,
  RetrievalReceipt,
  ToolCallReceipt,
  UUID
} from "./types.js";
import type { DocumentInjectionFeedbackSignal } from "./retrieval/usage.js";
import { countHydratedLedgerWindow, type LedgerWindowCounts } from "./metric-snapshots.js";
// The sizing knob itself (a pure env-over-default read), not the Supabase refresh module that
// re-exports it: context stats runs on the slim hook path, which must not link the Supabase
// runtime graph to report a window cap.
import { refreshEventWindow } from "./store/refresh-window.js";

export const CONTEXT_INJECTION_TELEMETRY_METADATA_KEY = "contextInjectionTelemetry";
export const CONTEXT_INJECTION_TELEMETRY_VERSION = "context-injection-telemetry.v1";

export type ContextInjectionThresholdSource = "env" | "fixed-small-corpus" | "adaptive-corpus";
const CONTEXT_INJECTION_THRESHOLD_SOURCES = ["env", "fixed-small-corpus", "adaptive-corpus"] as const;

export interface ContextInjectionTelemetryDocument {
  documentId: UUID;
  // Injection score is the prompt-selection score after lifecycle and health factors. Kept
  // as `score` for backward-compatible context stats, with retrievalScore split out below.
  score: number;
  retrievalScore?: number;
  injectionScore?: number;
  injectionScoreMultiplier?: number;
  injectionScoreFactors?: Record<string, number>;
  injectionScoreReasons?: string[];
  title?: string;
  path?: string;
}

export interface ContextInjectionScoreStats {
  min: number;
  max: number;
  p50: number;
  p75: number;
  p90: number;
}

export interface ContextInjectionTelemetry {
  version: typeof CONTEXT_INJECTION_TELEMETRY_VERSION;
  hookKind: HookEventName;
  surface?: AgentSurface;
  maxDocs: number;
  effectiveThreshold: number;
  thresholdSource: ContextInjectionThresholdSource;
  tokenBudget: number;
  tokensConsumed: number;
  corpusSize: number;
  candidateCount: number;
  eligibleCount: number;
  selectedCount: number;
  scoreStats?: ContextInjectionScoreStats;
  documents: ContextInjectionTelemetryDocument[];
}

export interface ContextStatsInput {
  dataset: Pick<HubDataset, "receipts" | "hookEvents" | "retrievalReceipts" | "documentChunks" | "documents">;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  sinceHours: number;
  now: string | Date;
  windowAuthorityCounts?: LedgerWindowCounts;
}

export interface ContextStatsDocScoreSummary {
  min: number;
  max: number;
  average: number;
}

export interface ContextStatsPerDoc {
  documentId: UUID;
  title?: string;
  path?: string;
  injectionCount: number;
  usedInjectionCount: number;
  usageRate: number;
  usageCount: number;
  firstInjectedAt?: string;
  lastInjectedAt?: string;
  firstUsedAt?: string;
  lastUsedAt?: string;
  scoreSummary?: ContextStatsDocScoreSummary;
  hookKinds: HookEventName[];
}

export interface ContextStatsMissedDoc {
  documentId: UUID;
  title?: string;
  path?: string;
  usageCount: number;
  firstUsedAt: string;
  lastUsedAt: string;
}

export interface ContextStatsSuggestedThreshold {
  value: number;
  direction: "keep" | "raise" | "lower";
  basis: "no_injections" | "no_scores" | "missed_usage" | "unused_tail" | "balanced_usage";
  currentMedianThreshold?: number;
  usageRate?: number;
  reason: string;
}

export interface ContextStatsInjectionCostEvent {
  sourceKind: "receipt" | "hookEvent";
  sourceId: UUID;
  sessionId?: UUID;
  createdAt: string;
  hookKind: HookEventName;
  surface?: AgentSurface;
  tokenBudget: number;
  tokensConsumed: number;
  budgetUtilization: number;
  corpusSize: number;
  candidateCount: number;
  eligibleCount: number;
  selectedCount: number;
  zeroSelection: boolean;
  thresholdSource: ContextInjectionThresholdSource;
}

export interface ContextStatsInjectionCostRollup {
  fires: number;
  firesWithText: number;
  zeroSelectionFires: number;
  zeroSelectionShare: number;
  tokensConsumed: {
    total: number;
    average: number;
    p50: number;
    p90: number;
  };
  tokenBudget: {
    total: number;
    utilization: number;
  };
  averageCounts: {
    corpus: number;
    candidates: number;
    eligible: number;
    selected: number;
  };
  thresholdSources: Record<ContextInjectionThresholdSource, number>;
}

export interface ContextStatsInjectionCostCoverageFamily {
  hydratedWindow: number;
  authoritativeWindow: number | null;
  cap: number;
  truncated: boolean | "unknown";
  oldestConsideredAt?: string;
  newestConsideredAt?: string;
  effectiveWindowStart: string;
  effectiveWindowKnown: boolean | "unknown";
}

export interface ContextStatsInjectionCost {
  aggregate: ContextStatsInjectionCostRollup;
  bySession: Array<ContextStatsInjectionCostRollup & { sessionId: UUID | null }>;
  byHookKind: Array<ContextStatsInjectionCostRollup & { hookKind: HookEventName }>;
  injections: ContextStatsInjectionCostEvent[];
  coverage: {
    hookEvents: ContextStatsInjectionCostCoverageFamily;
    receipts: ContextStatsInjectionCostCoverageFamily;
    complete: boolean | "unknown";
    effectiveWindowStart: string;
    note: string;
  };
}

export interface ContextStatsReport {
  window: {
    since: string;
    until: string;
    sinceHours: number;
  };
  scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface?: AgentSurface;
    sessionId?: UUID;
  };
  correlation: {
    evidenceClass: "engagement";
    usageSignals: number;
    sessionExactUsageSignals: number;
    sessionFallbackUsageSignals: number;
  };
  totalInjections: number;
  totalDocumentInjections: number;
  distinctDocsInjected: number;
  distinctDocsUsed: number;
  perDoc: ContextStatsPerDoc[];
  neverUsedInjectedDocs: ContextStatsPerDoc[];
  usedButNeverInjectedDocs: ContextStatsMissedDoc[];
  feedbackSignals: DocumentInjectionFeedbackSignal[];
  injectionCost: ContextStatsInjectionCost;
  suggestedThreshold: ContextStatsSuggestedThreshold;
}

interface InjectionRecord {
  sourceKind: "receipt" | "hookEvent";
  sourceId: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  createdAt: string;
  createdAtMs: number;
  telemetry: ContextInjectionTelemetry;
}

interface InjectedDocumentInstance {
  injection: InjectionRecord;
  document: ContextInjectionTelemetryDocument;
  used: boolean;
  usedAt?: string;
  usedAtMs?: number;
}

interface DocumentUsageSignal {
  sourceKind: "retrievalReceipt" | "toolReceipt";
  sourceId: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  createdAt: string;
  createdAtMs: number;
  documentIds: UUID[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function metadataRecord(value: { metadata?: Record<string, unknown> }): Record<string, unknown> {
  return isRecord(value.metadata) ? value.metadata : {};
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArrayField(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseTimeMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isoFromMs(value: number): string {
  return new Date(value).toISOString();
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values: number[], ratio: number): number | undefined {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return undefined;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, ratio));
  const index = clamped * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const lowerValue = sorted[lower]!;
  const upperValue = sorted[upper]!;
  if (lower === upper) return lowerValue;
  return lowerValue + (upperValue - lowerValue) * (index - lower);
}

function scoreStatsFromRaw(value: unknown): ContextInjectionScoreStats | undefined {
  if (!isRecord(value)) return undefined;
  const min = numberField(value, "min");
  const max = numberField(value, "max");
  const p50 = numberField(value, "p50");
  const p75 = numberField(value, "p75");
  const p90 = numberField(value, "p90");
  if ([min, max, p50, p75, p90].some((item) => item === undefined)) return undefined;
  return { min: min!, max: max!, p50: p50!, p75: p75!, p90: p90! };
}

function telemetryFromMetadata(metadata: Record<string, unknown>): ContextInjectionTelemetry | undefined {
  const raw = metadata[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY];
  if (!isRecord(raw)) return undefined;
  if (raw.version !== CONTEXT_INJECTION_TELEMETRY_VERSION) return undefined;
  const documents = Array.isArray(raw.documents)
    ? raw.documents.flatMap((item): ContextInjectionTelemetryDocument[] => {
      if (!isRecord(item)) return [];
      const documentId = stringField(item, "documentId");
      const score = numberField(item, "score");
      if (!documentId || score === undefined) return [];
      const injectionScoreFactors = isRecord(item.injectionScoreFactors)
        ? Object.fromEntries(
            Object.entries(item.injectionScoreFactors)
              .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
          )
        : undefined;
      return [{
        documentId,
        score,
        ...(numberField(item, "retrievalScore") !== undefined ? { retrievalScore: numberField(item, "retrievalScore") } : {}),
        ...(numberField(item, "injectionScore") !== undefined ? { injectionScore: numberField(item, "injectionScore") } : {}),
        ...(numberField(item, "injectionScoreMultiplier") !== undefined ? { injectionScoreMultiplier: numberField(item, "injectionScoreMultiplier") } : {}),
        ...(injectionScoreFactors && Object.keys(injectionScoreFactors).length ? { injectionScoreFactors } : {}),
        ...(stringArrayField(item, "injectionScoreReasons").length ? { injectionScoreReasons: stringArrayField(item, "injectionScoreReasons") } : {}),
        ...(stringField(item, "title") ? { title: stringField(item, "title") } : {}),
        ...(stringField(item, "path") ? { path: stringField(item, "path") } : {})
      }];
    })
    : [];
  const hookKind = stringField(raw, "hookKind") as HookEventName | undefined;
  const surface = stringField(raw, "surface") as AgentSurface | undefined;
  const maxDocs = numberField(raw, "maxDocs");
  const effectiveThreshold = numberField(raw, "effectiveThreshold");
  const thresholdSource = stringField(raw, "thresholdSource") as ContextInjectionThresholdSource | undefined;
  const tokenBudget = numberField(raw, "tokenBudget");
  const tokensConsumed = numberField(raw, "tokensConsumed");
  const corpusSize = numberField(raw, "corpusSize");
  const candidateCount = numberField(raw, "candidateCount");
  const eligibleCount = numberField(raw, "eligibleCount");
  const selectedCount = numberField(raw, "selectedCount");
  if (
    !hookKind ||
    !thresholdSource ||
    !CONTEXT_INJECTION_THRESHOLD_SOURCES.includes(thresholdSource) ||
    maxDocs === undefined ||
    effectiveThreshold === undefined ||
    tokenBudget === undefined ||
    tokensConsumed === undefined ||
    corpusSize === undefined ||
    candidateCount === undefined ||
    eligibleCount === undefined ||
    selectedCount === undefined
  ) {
    return undefined;
  }
  if (
    [maxDocs, tokenBudget, tokensConsumed, corpusSize, candidateCount, eligibleCount, selectedCount]
      .some((value) => value! < 0) ||
    selectedCount !== documents.length
  ) {
    return undefined;
  }
  return {
    version: CONTEXT_INJECTION_TELEMETRY_VERSION,
    hookKind,
    ...(surface ? { surface } : {}),
    maxDocs,
    effectiveThreshold,
    thresholdSource,
    tokenBudget,
    tokensConsumed,
    corpusSize,
    candidateCount,
    eligibleCount,
    selectedCount,
    ...(scoreStatsFromRaw(raw.scoreStats) ? { scoreStats: scoreStatsFromRaw(raw.scoreStats) } : {}),
    documents
  };
}

function matchesScope(
  item: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; surface?: AgentSurface; sessionId?: UUID },
  input: Pick<ContextStatsInput, "workspaceId" | "projectId" | "actorId" | "surface" | "sessionId">
): boolean {
  if (item.workspaceId !== input.workspaceId) return false;
  if (input.projectId) {
    if (item.projectId && item.projectId !== input.projectId) return false;
  } else if (item.projectId) {
    return false;
  }
  if (input.actorId && item.actorId !== input.actorId) return false;
  if (input.surface && item.surface && item.surface !== input.surface) return false;
  if (input.sessionId && item.sessionId && item.sessionId !== input.sessionId) return false;
  return true;
}

function collectInjections(input: ContextStatsInput, sinceMs: number, nowMs: number): InjectionRecord[] {
  const records: InjectionRecord[] = [];
  const seen = new Set<string>();
  for (const receipt of input.dataset.receipts) {
    const telemetry = telemetryFromMetadata(metadataRecord(receipt));
    if (!telemetry) continue;
    const createdAt = receipt.completedAt ?? receipt.startedAt;
    const createdAtMs = parseTimeMs(createdAt);
    if (createdAtMs === undefined) continue;
    const record: InjectionRecord = {
      sourceKind: "receipt",
      sourceId: receipt.id,
      workspaceId: receipt.workspaceId,
      ...(receipt.projectId ? { projectId: receipt.projectId } : {}),
      actorId: receipt.actorId,
      ...(telemetry.surface ? { surface: telemetry.surface } : {}),
      sessionId: receipt.sessionId,
      createdAt,
      createdAtMs,
      telemetry
    };
    if (!matchesScope(record, input)) continue;
    if (createdAtMs < sinceMs || createdAtMs > nowMs) continue;
    seen.add(receipt.id);
    records.push(record);
  }
  for (const event of input.dataset.hookEvents) {
    const telemetry = telemetryFromMetadata(metadataRecord(event));
    if (!telemetry) continue;
    if (event.receiptId && seen.has(event.receiptId)) continue;
    if (!matchesScope(event, input)) continue;
    const createdAtMs = parseTimeMs(event.createdAt);
    if (createdAtMs === undefined || createdAtMs < sinceMs || createdAtMs > nowMs) continue;
    seen.add(event.receiptId ?? event.id);
    records.push({
      sourceKind: "hookEvent",
      sourceId: event.id,
      workspaceId: event.workspaceId,
      ...(event.projectId ? { projectId: event.projectId } : {}),
      actorId: event.actorId,
      surface: event.surface,
      sessionId: event.sessionId,
      createdAt: event.createdAt,
      createdAtMs,
      telemetry
    });
  }
  return records.sort((left, right) => left.createdAtMs - right.createdAtMs || left.sourceId.localeCompare(right.sourceId));
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function injectionCostRollup(injections: InjectionRecord[]): ContextStatsInjectionCostRollup {
  const consumed = injections.map((injection) => injection.telemetry.tokensConsumed);
  const budgets = injections.map((injection) => injection.telemetry.tokenBudget);
  const totalConsumed = consumed.reduce((sum, value) => sum + value, 0);
  const totalBudget = budgets.reduce((sum, value) => sum + value, 0);
  const zeroSelectionFires = injections.filter((injection) => injection.telemetry.selectedCount === 0).length;
  const thresholdSources: Record<ContextInjectionThresholdSource, number> = {
    env: 0,
    "fixed-small-corpus": 0,
    "adaptive-corpus": 0
  };
  for (const injection of injections) {
    thresholdSources[injection.telemetry.thresholdSource] += 1;
  }
  return {
    fires: injections.length,
    firesWithText: injections.filter((injection) =>
      injection.telemetry.selectedCount > 0 && injection.telemetry.tokensConsumed > 0
    ).length,
    zeroSelectionFires,
    zeroSelectionShare: round(injections.length === 0 ? 0 : zeroSelectionFires / injections.length),
    tokensConsumed: {
      total: round(totalConsumed),
      average: round(average(consumed)),
      p50: round(percentile(consumed, 0.5) ?? 0),
      p90: round(percentile(consumed, 0.9) ?? 0)
    },
    tokenBudget: {
      total: round(totalBudget),
      utilization: round(totalBudget === 0 ? 0 : totalConsumed / totalBudget)
    },
    averageCounts: {
      corpus: round(average(injections.map((injection) => injection.telemetry.corpusSize))),
      candidates: round(average(injections.map((injection) => injection.telemetry.candidateCount))),
      eligible: round(average(injections.map((injection) => injection.telemetry.eligibleCount))),
      selected: round(average(injections.map((injection) => injection.telemetry.selectedCount)))
    },
    thresholdSources
  };
}

function inLedgerScope(
  row: { workspaceId: UUID; projectId?: UUID },
  input: Pick<ContextStatsInput, "workspaceId" | "projectId">
): boolean {
  if (row.workspaceId !== input.workspaceId) return false;
  return input.projectId === undefined || row.projectId === undefined || row.projectId === input.projectId;
}

function coverageTimestamps(
  rows: Array<{ workspaceId: UUID; projectId?: UUID }>,
  timestamp: (row: { workspaceId: UUID; projectId?: UUID }) => string | undefined,
  input: Pick<ContextStatsInput, "workspaceId" | "projectId">,
  sinceMs: number,
  nowMs: number
): string[] {
  return rows
    .filter((row) => inLedgerScope(row, input))
    .map(timestamp)
    .filter((value): value is string => {
      const parsed = parseTimeMs(value);
      return parsed !== undefined && parsed >= sinceMs && parsed <= nowMs;
    })
    .sort((left, right) => Date.parse(left) - Date.parse(right));
}

function injectionCostCoverageFamily(input: {
  hydratedWindow: number;
  authoritativeWindow?: number;
  timestamps: string[];
  sinceMs: number;
}): ContextStatsInjectionCostCoverageFamily {
  const truncated = input.authoritativeWindow === undefined
    ? "unknown"
    : input.hydratedWindow !== input.authoritativeWindow;
  const oldestConsideredAt = input.timestamps[0];
  const newestConsideredAt = input.timestamps[input.timestamps.length - 1];
  const effectiveWindowStartMs = truncated === true && oldestConsideredAt
    ? Math.max(input.sinceMs, Date.parse(oldestConsideredAt))
    : input.sinceMs;
  return {
    hydratedWindow: input.hydratedWindow,
    authoritativeWindow: input.authoritativeWindow ?? null,
    cap: refreshEventWindow(),
    truncated,
    ...(oldestConsideredAt ? { oldestConsideredAt } : {}),
    ...(newestConsideredAt ? { newestConsideredAt } : {}),
    effectiveWindowStart: isoFromMs(effectiveWindowStartMs),
    effectiveWindowKnown: input.authoritativeWindow === undefined
      ? "unknown"
      : truncated
        ? false
        : true
  };
}

function buildInjectionCost(
  input: ContextStatsInput,
  injections: InjectionRecord[],
  sinceMs: number,
  nowMs: number
): ContextStatsInjectionCost {
  const bySession = new Map<string, InjectionRecord[]>();
  const byHookKind = new Map<HookEventName, InjectionRecord[]>();
  for (const injection of injections) {
    const sessionKey = injection.sessionId ?? "";
    let sessionBucket = bySession.get(sessionKey);
    if (!sessionBucket) {
      sessionBucket = [];
      bySession.set(sessionKey, sessionBucket);
    }
    sessionBucket.push(injection);

    const hookKind = injection.telemetry.hookKind;
    let hookBucket = byHookKind.get(hookKind);
    if (!hookBucket) {
      hookBucket = [];
      byHookKind.set(hookKind, hookBucket);
    }
    hookBucket.push(injection);
  }

  const hydrated = countHydratedLedgerWindow(
    input.dataset as HubDataset,
    { workspaceId: input.workspaceId, projectId: input.projectId },
    sinceMs,
    nowMs
  );
  const hookCoverage = injectionCostCoverageFamily({
    hydratedWindow: hydrated.hookEvents,
    authoritativeWindow: input.windowAuthorityCounts?.hookEvents,
    timestamps: coverageTimestamps(
      input.dataset.hookEvents,
      (row) => "createdAt" in row ? String(row.createdAt) : undefined,
      input,
      sinceMs,
      nowMs
    ),
    sinceMs
  });
  const receiptCoverage = injectionCostCoverageFamily({
    hydratedWindow: hydrated.toolCallReceipts,
    authoritativeWindow: input.windowAuthorityCounts?.toolCallReceipts,
    timestamps: coverageTimestamps(
      input.dataset.receipts,
      (row) => "startedAt" in row ? String(row.startedAt) : undefined,
      input,
      sinceMs,
      nowMs
    ),
    sinceMs
  });
  const complete = hookCoverage.truncated === true || receiptCoverage.truncated === true
    ? false
    : hookCoverage.truncated === "unknown" || receiptCoverage.truncated === "unknown"
      ? "unknown"
      : true;
  const effectiveWindowStart = [hookCoverage.effectiveWindowStart, receiptCoverage.effectiveWindowStart]
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0]!;
  const note = complete === true
    ? `the requested window starting ${isoFromMs(sinceMs)} is fully represented`
    : complete === false
      ? `source hydration is incomplete (hook_events ${hookCoverage.hydratedWindow}/${hookCoverage.authoritativeWindow ?? "?"}, receipts ${receiptCoverage.hydratedWindow}/${receiptCoverage.authoritativeWindow ?? "?"}); injection cost is bounded to retained rows from ${effectiveWindowStart}`
      : `source completeness is unknown (hook_events ${hookCoverage.hydratedWindow}/?, receipts ${receiptCoverage.hydratedWindow}/?); injection cost is bounded to retained rows`;

  return {
    aggregate: injectionCostRollup(injections),
    bySession: [...bySession.entries()]
      .map(([sessionId, records]) => ({
        sessionId: sessionId || null,
        ...injectionCostRollup(records)
      }))
      .sort((left, right) => (left.sessionId ?? "\uffff").localeCompare(right.sessionId ?? "\uffff")),
    byHookKind: [...byHookKind.entries()]
      .map(([hookKind, records]) => ({ hookKind, ...injectionCostRollup(records) }))
      .sort((left, right) => left.hookKind.localeCompare(right.hookKind)),
    injections: injections.map((injection) => ({
      sourceKind: injection.sourceKind,
      sourceId: injection.sourceId,
      ...(injection.sessionId ? { sessionId: injection.sessionId } : {}),
      createdAt: injection.createdAt,
      hookKind: injection.telemetry.hookKind,
      ...(injection.surface ? { surface: injection.surface } : {}),
      tokenBudget: injection.telemetry.tokenBudget,
      tokensConsumed: injection.telemetry.tokensConsumed,
      budgetUtilization: round(
        injection.telemetry.tokenBudget === 0
          ? 0
          : injection.telemetry.tokensConsumed / injection.telemetry.tokenBudget
      ),
      corpusSize: injection.telemetry.corpusSize,
      candidateCount: injection.telemetry.candidateCount,
      eligibleCount: injection.telemetry.eligibleCount,
      selectedCount: injection.telemetry.selectedCount,
      zeroSelection: injection.telemetry.selectedCount === 0,
      thresholdSource: injection.telemetry.thresholdSource
    })),
    coverage: {
      hookEvents: hookCoverage,
      receipts: receiptCoverage,
      complete,
      effectiveWindowStart,
      note
    }
  };
}

function documentIdsForRetrievalReceipt(receipt: RetrievalReceipt, chunksById: Map<UUID, UUID>): UUID[] {
  const metadata = metadataRecord(receipt);
  const direct = stringField(metadata, "documentId");
  const many = stringArrayField(metadata, "documentIds");
  const ids = new Set<UUID>([...(direct ? [direct] : []), ...many]);
  const mode = stringField(metadata, "mode") ?? "";
  if (mode === "document-search" || mode === "document-search-semantic") {
    for (const itemId of receipt.itemIds) {
      const documentId = chunksById.get(itemId);
      if (documentId) ids.add(documentId);
    }
  }
  return [...ids].sort();
}

function documentIdsForToolReceipt(receipt: ToolCallReceipt): UUID[] {
  const metadata = metadataRecord(receipt);
  const direct = stringField(metadata, "documentId");
  const many = stringArrayField(metadata, "documentIds");
  return [...new Set([...(direct ? [direct] : []), ...many])].sort();
}

function collectUsages(input: ContextStatsInput, sinceMs: number, nowMs: number): DocumentUsageSignal[] {
  const usages: DocumentUsageSignal[] = [];
  const chunksById = new Map(input.dataset.documentChunks.map((chunk) => [chunk.id, chunk.documentId]));
  for (const receipt of input.dataset.retrievalReceipts) {
    if (!matchesScope(receipt, input)) continue;
    const createdAtMs = parseTimeMs(receipt.createdAt);
    if (createdAtMs === undefined || createdAtMs < sinceMs || createdAtMs > nowMs) continue;
    const documentIds = documentIdsForRetrievalReceipt(receipt, chunksById);
    if (documentIds.length === 0) continue;
    const metadata = metadataRecord(receipt);
    usages.push({
      sourceKind: "retrievalReceipt",
      sourceId: receipt.id,
      workspaceId: receipt.workspaceId,
      ...(receipt.projectId ? { projectId: receipt.projectId } : {}),
      actorId: receipt.actorId,
      surface: receipt.surface,
      ...(stringField(metadata, "sessionId") ? { sessionId: stringField(metadata, "sessionId") } : {}),
      createdAt: receipt.createdAt,
      createdAtMs,
      documentIds
    });
  }
  for (const receipt of input.dataset.receipts) {
    if (!matchesScope(receipt, input)) continue;
    const createdAt = receipt.completedAt ?? receipt.startedAt;
    const createdAtMs = parseTimeMs(createdAt);
    if (createdAtMs === undefined || createdAtMs < sinceMs || createdAtMs > nowMs) continue;
    const documentIds = documentIdsForToolReceipt(receipt);
    if (documentIds.length === 0) continue;
    usages.push({
      sourceKind: "toolReceipt",
      sourceId: receipt.id,
      workspaceId: receipt.workspaceId,
      ...(receipt.projectId ? { projectId: receipt.projectId } : {}),
      actorId: receipt.actorId,
      sessionId: receipt.sessionId,
      createdAt,
      createdAtMs,
      documentIds
    });
  }
  return usages.sort((left, right) => left.createdAtMs - right.createdAtMs || left.sourceId.localeCompare(right.sourceId));
}

function sameSessionScope(injection: InjectionRecord, usage: DocumentUsageSignal): boolean {
  if (injection.workspaceId !== usage.workspaceId) return false;
  if (injection.projectId && usage.projectId && injection.projectId !== usage.projectId) return false;
  if (!injection.projectId && usage.projectId) return false;
  if (injection.actorId && usage.actorId && injection.actorId !== usage.actorId) return false;
  if (injection.surface && usage.surface && injection.surface !== usage.surface) return false;
  if (injection.sessionId && usage.sessionId) return injection.sessionId === usage.sessionId;
  return true;
}

function documentTitle(dataset: ContextStatsInput["dataset"], documentId: UUID): string | undefined {
  return dataset.documents.find((document) => document.id === documentId)?.title;
}

function documentPath(dataset: ContextStatsInput["dataset"], documentId: UUID): string | undefined {
  return dataset.documents.find((document) => document.id === documentId)?.path;
}

function summarizeScores(scores: number[]): ContextStatsDocScoreSummary | undefined {
  const finite = scores.filter(Number.isFinite);
  if (finite.length === 0) return undefined;
  return {
    min: round(Math.min(...finite)),
    max: round(Math.max(...finite)),
    average: round(finite.reduce((sum, score) => sum + score, 0) / finite.length)
  };
}

function usageMissesForDoc(usages: DocumentUsageSignal[], documentId: UUID): ContextStatsMissedDoc | undefined {
  const hits = usages.filter((usage) => usage.documentIds.includes(documentId));
  if (hits.length === 0) return undefined;
  const times = hits.map((hit) => hit.createdAtMs);
  return {
    documentId,
    usageCount: hits.length,
    firstUsedAt: isoFromMs(Math.min(...times)),
    lastUsedAt: isoFromMs(Math.max(...times))
  };
}

function suggestThreshold(input: {
  injections: InjectionRecord[];
  injectedDocs: InjectedDocumentInstance[];
  missedDocs: ContextStatsMissedDoc[];
}): ContextStatsSuggestedThreshold {
  const thresholds = input.injections.map((injection) => injection.telemetry.effectiveThreshold).filter(Number.isFinite);
  const currentMedian = percentile(thresholds, 0.5);
  const current = currentMedian ?? 0.03;
  const scores = input.injectedDocs.map((item) => item.document.score).filter(Number.isFinite);
  if (input.injections.length === 0) {
    return {
      value: round(current),
      direction: "keep",
      basis: "no_injections",
      reason: "No injection telemetry was present in the selected window."
    };
  }
  if (scores.length === 0) {
    return {
      value: round(current),
      direction: "keep",
      basis: "no_scores",
      ...(currentMedian !== undefined ? { currentMedianThreshold: round(currentMedian) } : {}),
      reason: "Injection telemetry did not include document scores."
    };
  }
  const usedScores = input.injectedDocs.filter((item) => item.used).map((item) => item.document.score).filter(Number.isFinite);
  const usageRate = input.injectedDocs.length === 0 ? 0 : usedScores.length / input.injectedDocs.length;
  if (input.missedDocs.length > 0 && input.missedDocs.length >= usedScores.length) {
    return {
      value: round(Math.max(0, current * 0.8)),
      direction: "lower",
      basis: "missed_usage",
      currentMedianThreshold: round(current),
      usageRate: round(usageRate),
      reason: "Documents were fetched without a prior injection in the window; lower the threshold or improve ranking recall."
    };
  }
  const unusedScores = input.injectedDocs.filter((item) => !item.used).map((item) => item.document.score).filter(Number.isFinite);
  const p75 = percentile(scores, 0.75);
  if (usedScores.length === 0 && p75 !== undefined) {
    return {
      value: round(Math.max(current, p75)),
      direction: p75 > current ? "raise" : "keep",
      basis: "unused_tail",
      currentMedianThreshold: round(current),
      usageRate: 0,
      reason: "Injected documents were not followed by document reads; raise toward the upper score quartile before injecting."
    };
  }
  const lowestUsed = usedScores.length ? Math.min(...usedScores) : undefined;
  if (usageRate < 0.34 && lowestUsed !== undefined && unusedScores.some((score) => score < lowestUsed)) {
    return {
      value: round(Math.max(current, lowestUsed)),
      direction: lowestUsed > current ? "raise" : "keep",
      basis: "unused_tail",
      currentMedianThreshold: round(current),
      usageRate: round(usageRate),
      reason: "Most injections were unused and used documents had a higher score floor."
    };
  }
  return {
    value: round(current),
    direction: "keep",
    basis: "balanced_usage",
    currentMedianThreshold: round(current),
    usageRate: round(usageRate),
    reason: "Usage is not skewed enough to justify changing the threshold from telemetry alone."
  };
}

export function analyzeContextStats(input: ContextStatsInput): ContextStatsReport {
  if (!Number.isFinite(input.sinceHours) || input.sinceHours < 0) {
    throw new Error("context-stats sinceHours must be a non-negative number.");
  }
  const nowMs = input.now instanceof Date ? input.now.getTime() : Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error("context-stats now must be a valid Date or ISO timestamp.");
  const sinceMs = nowMs - input.sinceHours * 60 * 60 * 1000;
  const injections = collectInjections(input, sinceMs, nowMs);
  const usages = collectUsages(input, sinceMs, nowMs);
  const injectedDocs: InjectedDocumentInstance[] = [];
  for (const injection of injections) {
    for (const document of injection.telemetry.documents) {
      const matchingUsage = usages.find((usage) =>
        usage.createdAtMs > injection.createdAtMs &&
        usage.documentIds.includes(document.documentId) &&
        sameSessionScope(injection, usage)
      );
      injectedDocs.push({
        injection,
        document,
        used: Boolean(matchingUsage),
        ...(matchingUsage ? { usedAt: matchingUsage.createdAt, usedAtMs: matchingUsage.createdAtMs } : {})
      });
    }
  }

  const docIds = [...new Set(injectedDocs.map((item) => item.document.documentId))].sort();
  const usageDocIds = [...new Set(usages.flatMap((usage) => usage.documentIds))].sort();
  const perDoc = docIds.map((documentId): ContextStatsPerDoc => {
    const docInjections = injectedDocs.filter((item) => item.document.documentId === documentId);
    const docUsages = usages.filter((usage) => usage.documentIds.includes(documentId));
    const injectedTimes = docInjections.map((item) => item.injection.createdAtMs);
    const usedTimes = docUsages.map((usage) => usage.createdAtMs);
    const firstTelemetryDoc = docInjections[0]?.document;
    const hookKinds = [...new Set(docInjections.map((item) => item.injection.telemetry.hookKind))].sort();
    return {
      documentId,
      ...(firstTelemetryDoc?.title ?? documentTitle(input.dataset, documentId) ? { title: firstTelemetryDoc?.title ?? documentTitle(input.dataset, documentId) } : {}),
      ...(firstTelemetryDoc?.path ?? documentPath(input.dataset, documentId) ? { path: firstTelemetryDoc?.path ?? documentPath(input.dataset, documentId) } : {}),
      injectionCount: docInjections.length,
      usedInjectionCount: docInjections.filter((item) => item.used).length,
      usageRate: round(docInjections.length === 0 ? 0 : docInjections.filter((item) => item.used).length / docInjections.length),
      usageCount: docUsages.length,
      ...(injectedTimes.length ? { firstInjectedAt: isoFromMs(Math.min(...injectedTimes)), lastInjectedAt: isoFromMs(Math.max(...injectedTimes)) } : {}),
      ...(usedTimes.length ? { firstUsedAt: isoFromMs(Math.min(...usedTimes)), lastUsedAt: isoFromMs(Math.max(...usedTimes)) } : {}),
      ...(summarizeScores(docInjections.map((item) => item.document.score)) ? { scoreSummary: summarizeScores(docInjections.map((item) => item.document.score)) } : {}),
      hookKinds
    };
  }).sort((left, right) =>
    right.injectionCount - left.injectionCount ||
    left.documentId.localeCompare(right.documentId)
  );

  const missedDocs = usageDocIds
    .filter((documentId) =>
      usages.some((usage) =>
        usage.documentIds.includes(documentId) &&
        !injectedDocs.some((injection) =>
          injection.document.documentId === documentId &&
          injection.injection.createdAtMs < usage.createdAtMs &&
          sameSessionScope(injection.injection, usage)
        )
      )
    )
    .flatMap((documentId): ContextStatsMissedDoc[] => {
      const missed = usageMissesForDoc(usages, documentId);
      if (!missed) return [];
      return [{
        ...missed,
        ...(documentTitle(input.dataset, documentId) ? { title: documentTitle(input.dataset, documentId) } : {}),
        ...(documentPath(input.dataset, documentId) ? { path: documentPath(input.dataset, documentId) } : {})
      }];
    })
    .sort((left, right) => right.usageCount - left.usageCount || left.documentId.localeCompare(right.documentId));

  const missedFeedbackSignals = usages.flatMap((usage): DocumentInjectionFeedbackSignal[] =>
    usage.documentIds
      .filter((documentId) =>
        !injectedDocs.some((injection) =>
          injection.document.documentId === documentId &&
          injection.injection.createdAtMs < usage.createdAtMs &&
          sameSessionScope(injection.injection, usage)
        )
      )
      .map((documentId) => ({
        documentId,
        outcome: "used_without_injection",
        observedAt: usage.createdAt
      }))
  );
  const injectionFeedbackSignals = injectedDocs.map((item): DocumentInjectionFeedbackSignal => ({
    documentId: item.document.documentId,
    outcome: item.used ? "used_after_injection" : "injected_but_unused",
    observedAt: item.injection.createdAt
  }));
  const feedbackSignals = [...injectionFeedbackSignals, ...missedFeedbackSignals]
    .sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt) || left.documentId.localeCompare(right.documentId) || left.outcome.localeCompare(right.outcome));

  const sessionExactUsageSignals = usages.filter((usage) => usage.sessionId).length;
  return {
    window: {
      since: isoFromMs(sinceMs),
      until: isoFromMs(nowMs),
      sinceHours: input.sinceHours
    },
    scope: {
      workspaceId: input.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.surface ? { surface: input.surface } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {})
    },
    correlation: {
      evidenceClass: "engagement",
      usageSignals: usages.length,
      sessionExactUsageSignals,
      sessionFallbackUsageSignals: usages.length - sessionExactUsageSignals
    },
    totalInjections: injections.length,
    totalDocumentInjections: injectedDocs.length,
    distinctDocsInjected: docIds.length,
    distinctDocsUsed: usageDocIds.length,
    perDoc,
    neverUsedInjectedDocs: perDoc.filter((doc) => doc.usedInjectionCount === 0),
    usedButNeverInjectedDocs: missedDocs,
    feedbackSignals,
    injectionCost: buildInjectionCost(input, injections, sinceMs, nowMs),
    suggestedThreshold: suggestThreshold({ injections, injectedDocs, missedDocs })
  };
}
