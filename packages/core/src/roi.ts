import { sha256 } from "./ids.js";
import { isAdvisoryScorerReceipt } from "./receipt.js";
import { getDatasetHydrationDiagnostics } from "./store/hydration.js";
import type { HookEventRecord, ReceiptUsageReport, RiskLevel, ToolCallReceipt, UUID, HubDataset } from "./types.js";
import type {
  HarnessCapabilityGap,
  HostCommandProfileScopeReason
} from "./harness-enforcement.js";
import type { HostCommandResolverId } from "./host-commands.js";

/**
 * Receipt-native governance ROI — a DETERMINISTIC, read-side projection over the
 * tool-call receipt ledger. It describes recorded outcomes, elapsed receipt time
 * and reported usage; it does not isolate governance overhead or prove value. It never
 * runs a model and never mutates state, so it is safe to compute on any surface
 * (CLI, web, MCP) over a store snapshot.
 *
 * Scope of honesty: the receipt ROI projects ToolCallReceipt fields. The separate
 * adoption projection below consumes existing hook and governed-invocation evidence.
 * This receipt rollup does not join context exposures to exact agent use or task
 * outcomes. Optional metadata.usage reports are summed for compatibility, with
 * per-field coverage and absent-vs-explicit-zero in `interpretation.capturedUsage`.
 *
 * It also does NOT verify the receipt chain. `visibleSequenceAdjacency` is integer
 * adjacency over the slice it was handed — see its doc comment. Other store/verification
 * mechanisms do not make this projection a receipt-chain verifier.
 */

export type ReceiptStatus = ToolCallReceipt["status"];

export interface GovernanceRoi {
  receiptCount: number;
  /** ISO window actually covered by the receipts (earliest start, latest end). */
  window: { earliest?: string; latest?: string };
  byStatus: Record<ReceiptStatus, number>;
  byRisk: Record<RiskLevel, number>;
  /** Fractions of receiptCount (0 when there are no receipts). */
  rates: { executed: number; blocked: number; failed: number };
  /** Receipts referencing an approval; a reference alone does not prove consumption. */
  approval: { gatedCount: number; gatedRate: number };
  /** Recorded executed receipts with external/destructive risk; not independent effect proof. */
  governedExternalExecuted: number;
  /** Receipt elapsed time from startedAt→completedAt; includes executor time, not isolated overhead. */
  latencyMs: { measuredCount: number; p50: number | null; p95: number | null; max: number | null };
  /** Raw reported usage sums. Use interpretation.capturedUsage for field coverage and absent-vs-zero. */
  reportedCost: { receiptsWithUsage: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; usd: number };
  /**
   * Visible-sequence adjacency — NOT chain integrity, NOT a tamper check.
   *
   * True iff, within the receipts HANDED TO THIS CALL, every per-ledger
   * (`workspace:project:actor:session`) run of `sequence` values is adjacent.
   * It never checks genesis (`sequence` 1), never reads `previousReceiptHash`,
   * never recomputes `receiptHash`, and never sees rows outside the caller's
   * slice — production hydration is capped (`REFRESH_EVENT_WINDOW = 2000`), so a
   * one-row suffix of every ledger reports adjacent. Read it as a loss/window
   * smell, never as evidence that the chain verifies.
   */
  visibleSequenceAdjacency: boolean;
  /**
   * @deprecated Misleading name for {@link GovernanceRoi.visibleSequenceAdjacency} — it never
   * proved chain contiguity. Retained (same value) only so existing `hub roi --json` / `hub_roi`
   * consumers keep parsing; read `visibleSequenceAdjacency` instead.
   */
  chainContiguousByScope: boolean;
  /** Telemetry dimensions not yet emitted — surfaced, never silently faked. */
  gaps: string[];
  interpretation: GovernanceRoiInterpretation;
}

const RISK_LEVELS: RiskLevel[] = ["read", "write", "external", "destructive"];
const STATUSES: ReceiptStatus[] = ["planned", "blocked", "executed", "failed"];

export interface RoiScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export const HUB_ADOPTION_VERSION = "hub-adoption-v1";
export const HUB_ADOPTION_FUNNEL_VERSION = "honest-funnel-v1";
export const HUB_ADOPTION_DEFAULT_WINDOW_DAYS = 14;
export const HUB_ADOPTION_SNAPSHOT_EVENT_CAP = 2000;
export const HUB_ADOPTION_ROW_CAP = 50;
export const HUB_ADOPTION_DEFAULT_TOP_N = 5;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type HubBypassKind = "egress-bash" | "external-mcp" | "destructive-bash" | "credential-bash";
const HUB_BYPASS_KINDS: HubBypassKind[] = ["egress-bash", "external-mcp", "destructive-bash", "credential-bash"];

export interface HubAdoptionOptions {
  windowDays?: number;
  now?: string | Date;
  topN?: number;
  /** Test/host seam; production snapshots remain conservatively capped at 2000 rows per family. */
  snapshotEventCap?: number;
  /** Authoritative full-ledger counts for the requested window, when the caller can prove them. */
  windowAuthorityCounts?: HubAdoptionWindowAuthorityCounts;
  /** An earlier saved/computed readout. Missing or changed evidence refuses a comparable trend. */
  comparisonBaseline?: HubAdoptionReadout;
  /** A host with a catalog-free read diet must not classify absent tools as inexpressible. */
  catalogAvailable?: boolean;
}

export interface HubAdoptionWindowAuthorityCounts {
  hookEvents: number;
  toolCallReceipts: number;
}

export type HubAdoptionTruncationState = boolean | "unknown";

export interface HubAdoptionCommandHead {
  commandHead: string;
  count: number;
}

export interface HubAdoptionToolName {
  toolName: string;
  count: number;
}

export interface HubAdoptionRow {
  actorId: UUID | "total";
  surface: string;
  /** Direct tool calls plus deduplicated governed invocation outcomes represented below. */
  classifiedToolCalls: number;
  observedToolCalls: number;
  hubRoutedCalls: number;
  /** @deprecated Tagged direct-call proxy retained for compatibility; use classCounts.declined in adoption denominators. */
  bypassEvents: number;
  bypassByKind: Record<HubBypassKind, number>;
  /** Successful governed calls / (successful governed calls + expressible direct calls). */
  routedRate: number | null;
  /** Expressible direct calls / (successful governed calls + expressible direct calls). */
  declinedRate: number | null;
  /** @deprecated Tagged-direct proxy rate retained for compatibility; not the governed adoption ratio. */
  bypassRate: number | null;
  topBypassCommands: HubAdoptionCommandHead[];
  topBypassTools: HubAdoptionToolName[];
  funnel: HubAdoptionFunnel;
  missBuckets: HubAdoptionMissBuckets;
  classCounts: HubAdoptionClassCounts;
  /** Signal presence in this actor/surface cohort, never borrowed from another cohort. */
  observation: HubAdoptionObservation;
}

export interface HubAdoptionFunnel {
  observedDirect: number | null;
  bypassNudgesShown: number | null;
  nudgeOffered: number | null;
  routeAttempted: number | null;
  policyAllowed: number | null;
  dispatched: number | null;
  succeeded: number | null;
}

export interface HubAdoptionMissBuckets {
  inexpressible: number;
  declined: number;
  unknown: number;
}

export interface HubAdoptionClassCounts {
  routed: number;
  declined: number;
  inexpressible: number;
  local: number;
  "destructive-local": number;
  unknown: number;
  "failed-attempt": number;
}

export interface HubAdoptionFamilyCoverage {
  /**
   * Rows retained in the scoped source family at any time, before window and funnel relevance
   * filtering. For receipts this is the governed-invocation family; zero means the family was
   * not retained at all, which the projection cannot tell apart from a degraded read.
   */
  available: number;
  /** Rows inside the requested window that can contribute to this funnel family, before the memory cap. */
  eligible: number;
  /** Retained scoped rows that cannot contribute: outside the requested window or irrelevant to this family. */
  ignored: number;
  considered: number;
  cap: number;
  /** False only when authoritative window counts prove that hydration completed. */
  truncated: HubAdoptionTruncationState;
  /** All hydrated source-family rows inside the requested window, before funnel filtering. */
  hydratedWindow: number;
  /** Authoritative source-family rows inside the requested window, or null when unknowable. */
  authoritativeWindow: number | null;
  oldestConsideredAt?: string;
  newestConsideredAt?: string;
  /** Exact lower bound used for this family after any relevant-row truncation. */
  effectiveWindowStart: string;
  effectiveWindowDays: number;
  /** Unknown when source completeness itself is unverified. */
  effectiveWindowKnown: boolean | "unknown";
}

export type HubAdoptionCapabilityGapGate = Extract<
  HarnessCapabilityGap,
  { kind: "route_disabled" }
>["gate"];

/**
 * Bounded capability-gap projection over the retained hook-event window.
 *
 * Only fixed count buckets cross the readout boundary. Resolver ids, inspector evidence,
 * commands, environment values, credentials, and every unknown metadata key are deliberately
 * discarded rather than copied into this public surface.
 */
export interface HubAdoptionCapabilityGapReadout {
  eventCount: number;
  byKind: Record<HarnessCapabilityGap["kind"], number>;
  byGate: Record<HubAdoptionCapabilityGapGate, number>;
  byScopeReason: Record<HostCommandProfileScopeReason, number>;
}

export interface HubAdoptionReadout {
  version: string;
  funnelVersion: string;
  scope: RoiScope;
  computedAt: string;
  windowDays: number;
  windowStart: string;
  total: HubAdoptionRow;
  byActorSurface: HubAdoptionRow[];
  truncatedRows: number;
  /** Compact truth label for consumers that need one bounded coverage statement beside the ratio. */
  coverage: {
    /** Hook events plus receipts actually considered by this projection. */
    rows: number;
    /** Requested bounded window from which the retained rows were sampled. */
    window: { start: string; end: string; days: number };
    /** Actual timestamp span represented by the retained rows, distinct from the request. */
    observedSpan: { oldest: string | null; newest: string | null };
    /** True only when both source families are proven complete for the requested window. */
    complete: boolean;
  };
  windowCoverage: {
    source: "store-snapshot";
    truncated: HubAdoptionTruncationState;
    hookEvents: HubAdoptionFamilyCoverage;
    receipts: HubAdoptionFamilyCoverage;
    effectiveWindowStart: string;
    effectiveWindowDays: number;
    note?: string;
  };
  /** Typed count-only projection of retained hook_events.metadata.capabilityGap records. */
  capabilityGaps: HubAdoptionCapabilityGapReadout;
  measurementGaps: string[];
  missingSignals: Array<{ section: string; signal: string; reason: string }>;
  interpretation: HubAdoptionInterpretation;
  trend: HubAdoptionTrend | null;
}

/**
 * Scope a receipt list to a workspace (and optionally a project). Mirrors the
 * diagnostics scoping rule: workspace must match; when a projectId is supplied,
 * only that project's receipts are kept.
 */
export function scopeReceipts(receipts: ToolCallReceipt[], scope: RoiScope): ToolCallReceipt[] {
  return receipts.filter(
    (receipt) =>
      receipt.workspaceId === scope.workspaceId &&
      (scope.projectId === undefined || receipt.projectId === scope.projectId)
  );
}

function parseMs(value: string | Date | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function withinWindow(value: string | undefined, windowStartMs: number, windowEndMs: number): boolean {
  const ms = parseMs(value);
  return ms !== null && ms >= windowStartMs && ms <= windowEndMs;
}

function inRoiScope<T extends { workspaceId: UUID; projectId?: UUID }>(rows: readonly T[] | undefined, scope: RoiScope): T[] {
  return (rows ?? []).filter(
    (row) => row.workspaceId === scope.workspaceId && (scope.projectId === undefined || row.projectId === undefined || row.projectId === scope.projectId)
  );
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? round4(numerator / denominator) : null;
}

function coverage(
  available: number,
  eligible: number,
  considered: number,
  cap: number,
  timestamps: Array<string | undefined>,
  windowStartMs: number,
  nowMs: number,
  hydratedWindow: number,
  authoritativeWindow: number | undefined
): HubAdoptionFamilyCoverage {
  const parsed = timestamps
    .map((value) => ({ value, ms: parseMs(value) }))
    .filter((item): item is { value: string; ms: number } => item.ms !== null)
    .sort((left, right) => left.ms - right.ms);
  const capTruncated = eligible > considered;
  const hydrationIncomplete = authoritativeWindow !== undefined && hydratedWindow !== authoritativeWindow;
  const truncated: HubAdoptionTruncationState = capTruncated || hydrationIncomplete
    ? true
    : authoritativeWindow === undefined
      ? "unknown"
      : false;
  const oldestConsideredMs = parsed[0]?.ms;
  const effectiveWindowKnown: HubAdoptionFamilyCoverage["effectiveWindowKnown"] = authoritativeWindow === undefined
    ? "unknown"
    : hydrationIncomplete
      ? false
      : !capTruncated || oldestConsideredMs !== undefined;
  const effectiveWindowStartMs = Math.max(
    windowStartMs,
    capTruncated && oldestConsideredMs !== undefined ? oldestConsideredMs : windowStartMs
  );
  return {
    available,
    eligible,
    ignored: Math.max(0, available - eligible),
    considered,
    cap,
    truncated,
    hydratedWindow,
    authoritativeWindow: authoritativeWindow ?? null,
    oldestConsideredAt: parsed[0]?.value,
    newestConsideredAt: parsed[parsed.length - 1]?.value,
    effectiveWindowStart: new Date(effectiveWindowStartMs).toISOString(),
    effectiveWindowDays: round4(Math.max(0, nowMs - effectiveWindowStartMs) / MS_PER_DAY),
    effectiveWindowKnown
  };
}

function newestRows<T extends { id: string }>(
  rows: readonly T[],
  cap: number,
  timestamp: (row: T) => string | undefined,
  boundedTieBreakKey?: (row: T) => string
): T[] {
  return [...rows]
    .sort((left, right) => {
      const byTimestamp = (parseMs(timestamp(right)) ?? Number.NEGATIVE_INFINITY) -
        (parseMs(timestamp(left)) ?? Number.NEGATIVE_INFINITY);
      if (byTimestamp !== 0) return byTimestamp;
      const byId = left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      if (byId !== 0) return byId;
      const leftKey = boundedTieBreakKey?.(left) ?? "";
      const rightKey = boundedTieBreakKey?.(right) ?? "";
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    })
    .slice(0, cap);
}

function observedSpan(
  ...families: HubAdoptionFamilyCoverage[]
): HubAdoptionReadout["coverage"]["observedSpan"] {
  const parsed = families
    .flatMap((family) => [family.oldestConsideredAt, family.newestConsideredAt])
    .map((value) => ({ value, ms: parseMs(value) }))
    .filter((item): item is { value: string; ms: number } => item.ms !== null)
    .sort((left, right) => left.ms - right.ms);
  return {
    oldest: parsed[0]?.value ?? null,
    newest: parsed[parsed.length - 1]?.value ?? null
  };
}

function emptyFunnel(): HubAdoptionFunnel {
  return {
    observedDirect: null,
    bypassNudgesShown: null,
    nudgeOffered: null,
    routeAttempted: null,
    policyAllowed: null,
    dispatched: null,
    succeeded: null
  };
}

function emptyMissBuckets(): HubAdoptionMissBuckets {
  return { inexpressible: 0, declined: 0, unknown: 0 };
}

function emptyClassCounts(): HubAdoptionClassCounts {
  return {
    routed: 0,
    declined: 0,
    inexpressible: 0,
    local: 0,
    "destructive-local": 0,
    unknown: 0,
    "failed-attempt": 0
  };
}

function classCountTotal(counts: HubAdoptionClassCounts): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

function emptyBypassByKind(): Record<HubBypassKind, number> {
  return Object.fromEntries(HUB_BYPASS_KINDS.map((kind) => [kind, 0])) as Record<HubBypassKind, number>;
}

const HUB_ADOPTION_CAPABILITY_GAP_ROUTES = {
  "db-q-v1": true,
  "db-cost-snapshot-v1": true,
  "git-v1": true,
  "gh-v1": true,
  "ssh-script-v1": true,
  "ssh-v1": true,
  "supabase-cli-v1": true
} as const satisfies Record<HostCommandResolverId, true>;

const HUB_ADOPTION_CAPABILITY_GAP_GATES = {
  "workspace.allowHostExecution": true,
  "host-command.runtime": true,
  "host-command.secure-config": true,
  "host-command.profile.enabled": true,
  "host-command.profile.absent": true,
  "host-command.profile.allowRawIndexDefinitions": true,
  "host-command.profile.scope": true
} as const satisfies Record<HubAdoptionCapabilityGapGate, true>;

const HUB_ADOPTION_CAPABILITY_GAP_SCOPE_REASONS = {
  "ambiguous-profiles": true,
  "credential-slot-unresolvable": true,
  "request-oversize": true,
  "profile-grammar": true
} as const satisfies Record<HostCommandProfileScopeReason, true>;

type BoundedCapabilityGap =
  | { kind: "route_absent" }
  | {
      kind: "route_disabled";
      gate: HubAdoptionCapabilityGapGate;
      reason?: HostCommandProfileScopeReason;
    };

function isClosedKey<Key extends string>(value: unknown, values: Record<Key, true>): value is Key {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(values, value);
}

/** Persisted metadata is replayed input; retain only closed labels needed for count buckets. */
function readBoundedCapabilityGap(metadata: Record<string, unknown> | undefined): BoundedCapabilityGap | undefined {
  const raw = metadata?.capabilityGap;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const gap = raw as Record<string, unknown>;
  if (gap.kind === "route_absent") return { kind: "route_absent" };
  if (
    gap.kind !== "route_disabled" ||
    !isClosedKey(gap.route, HUB_ADOPTION_CAPABILITY_GAP_ROUTES) ||
    !isClosedKey(gap.gate, HUB_ADOPTION_CAPABILITY_GAP_GATES)
  ) {
    return undefined;
  }
  const reason = gap.gate === "host-command.profile.scope" &&
    isClosedKey(gap.reason, HUB_ADOPTION_CAPABILITY_GAP_SCOPE_REASONS)
    ? gap.reason
    : undefined;
  return { kind: "route_disabled", gate: gap.gate, ...(reason ? { reason } : {}) };
}

function boundedCapabilityGapSortKey(metadata: Record<string, unknown> | undefined): string {
  const gap = readBoundedCapabilityGap(metadata);
  if (!gap) return "0:ignored";
  if (gap.kind === "route_absent") return "1:route_absent";
  return `2:route_disabled:${gap.gate}:${gap.reason ?? ""}`;
}

function zeroedClosedCounts<Key extends string>(values: Record<Key, true>): Record<Key, number> {
  return Object.fromEntries(Object.keys(values).map((value) => [value, 0])) as Record<Key, number>;
}

function summarizeCapabilityGaps(events: readonly HookEventRecord[]): HubAdoptionCapabilityGapReadout {
  const summary: HubAdoptionCapabilityGapReadout = {
    eventCount: 0,
    byKind: { route_absent: 0, route_disabled: 0 },
    byGate: zeroedClosedCounts(HUB_ADOPTION_CAPABILITY_GAP_GATES),
    byScopeReason: zeroedClosedCounts(HUB_ADOPTION_CAPABILITY_GAP_SCOPE_REASONS)
  };
  for (const event of events) {
    const gap = readBoundedCapabilityGap(event.metadata);
    if (!gap) continue;
    summary.eventCount += 1;
    summary.byKind[gap.kind] += 1;
    if (gap.kind === "route_disabled") {
      summary.byGate[gap.gate] += 1;
      if (gap.reason) summary.byScopeReason[gap.reason] += 1;
    }
  }
  return summary;
}

function coerceBypass(metadata: Record<string, unknown> | undefined): { bypassKind: HubBypassKind; commandHead?: string; toolName?: string } | undefined {
  const raw = metadata?.bypass;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const kind = record.bypassKind;
  if (typeof kind !== "string" || !HUB_BYPASS_KINDS.includes(kind as HubBypassKind)) return undefined;
  const head = typeof record.commandHead === "string" && record.commandHead.trim() ? record.commandHead.trim() : undefined;
  const toolName = typeof record.toolName === "string" && record.toolName.trim() ? record.toolName.trim() : undefined;
  return { bypassKind: kind as HubBypassKind, ...(head ? { commandHead: head } : {}), ...(toolName ? { toolName } : {}) };
}

function isHubInvokeReceipt(receipt: ToolCallReceipt): boolean {
  return receipt.toolName === "hub_invoke_tool" || receipt.toolName === "hub.invoke_tool" || typeof receipt.metadata?.targetToolName === "string";
}

function receiptSurface(receipt: ToolCallReceipt): string | undefined {
  const surface = receipt.metadata?.surface;
  return typeof surface === "string" && surface.trim() ? surface : undefined;
}

function receiptInvocationKey(receipt: ToolCallReceipt): string {
  const invocationId = receipt.metadata?.invocationId;
  return JSON.stringify([
    receipt.workspaceId, receipt.projectId ?? null, receipt.actorId, receipt.sessionId ?? null,
    typeof invocationId === "string" && invocationId ? invocationId : receipt.id
  ]);
}

function harnessCategory(event: HookEventRecord): string | undefined {
  const value = event.metadata?.recommendedCategory ?? event.metadata?.harnessDecisionCategory;
  return typeof value === "string" ? value : undefined;
}

function normalizedHookToolName(toolName: string | undefined): string {
  return (toolName ?? "").trim().toLowerCase().replace(/^functions\./, "");
}

function isGovernedInvocationHookEvent(event: HookEventRecord): boolean {
  const toolName = normalizedHookToolName(event.toolName);
  return toolName === "hub_invoke_tool" || toolName === "hub.invoke_tool";
}

function isHubAdoptionHookEvent(event: HookEventRecord): boolean {
  if (event.eventName === "PostToolUse") {
    return !isGovernedInvocationHookEvent(event) &&
      (Boolean(event.toolName) || event.metadata?.bypass !== undefined);
  }
  return event.eventName === "PreToolUse" && harnessCategory(event) !== undefined;
}

function carriesExactGovernedRewrite(metadata: Record<string, unknown> | undefined): boolean {
  const candidates = [metadata?.governedRewrite, (metadata?.bypass as Record<string, unknown> | undefined)?.governedRewrite];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const rewrite = candidate as Record<string, unknown>;
    if (rewrite.tool !== "hub_invoke_tool" && rewrite.tool !== "hub_invoke_host_command" && rewrite.tool !== "hub_search_external_memory") continue;
    if (rewrite.exact === true) return true;
    if (rewrite.confidence !== "exact") continue;
    const input = rewrite.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) continue;
    return true;
  }
  return false;
}

function catalogCandidates(toolName: string): string[] {
  const normalized = toolName.trim();
  const withoutMcp = normalized.startsWith("mcp__") ? normalized.slice("mcp__".length) : normalized;
  return [...new Set([normalized, withoutMcp, withoutMcp.replaceAll("__", ".")])];
}

function catalogHasTool(dataset: HubDataset, scope: RoiScope, toolName: string): boolean {
  const candidates = new Set(catalogCandidates(toolName));
  return dataset.tools.some((tool) =>
    tool.workspaceId === scope.workspaceId &&
    (scope.projectId === undefined || tool.projectId === undefined || tool.projectId === scope.projectId) &&
    (candidates.has(tool.name) ||
      (typeof tool.providerToolSlug === "string" && candidates.has(tool.providerToolSlug)) ||
      candidates.has(`${tool.namespace}.${tool.providerToolSlug ?? tool.name}`))
  );
}

function catalogHydrationAvailable(dataset: HubDataset): boolean {
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (!diagnostics) return true;
  if (diagnostics.degradedFacets?.includes("capabilities")) return false;
  const tables = diagnostics.tables.filter((table) => table.table === "tool_catalog_entries" || table.table === "tools");
  return tables.length > 0 && tables.every((table) => table.status === "complete" || table.status === "empty");
}

type DirectCallClass = "declined" | "inexpressible" | "local" | "destructive-local" | "unknown";

/**
 * "catalog-unknown" is an external call that only the catalog could classify, read without one.
 * It counts as unknown, and the window refuses its ratio: the call is a declined or an
 * inexpressible miss, and leaving it out of routed/(routed+declined) would raise the share.
 */
function classifyDirectCall(
  dataset: HubDataset,
  scope: RoiScope,
  event: HookEventRecord,
  bypass: ReturnType<typeof coerceBypass>,
  catalogAvailable: boolean
): DirectCallClass | "catalog-unknown" {
  if (bypass?.bypassKind === "destructive-bash") return "destructive-local";
  if (bypass?.bypassKind === "external-mcp") {
    if (!bypass.toolName) return "unknown";
    if (carriesExactGovernedRewrite(event.metadata)) return "declined";
    if (!catalogAvailable) return "catalog-unknown";
    return catalogHasTool(dataset, scope, bypass.toolName) ? "declined" : "inexpressible";
  }
  if (bypass?.bypassKind === "credential-bash" || bypass?.bypassKind === "egress-bash") {
    return carriesExactGovernedRewrite(event.metadata) ? "declined" : "inexpressible";
  }
  if (event.metadata?.bypass !== undefined) return "unknown";

  const toolName = normalizedHookToolName(event.toolName);
  if (!toolName) return "unknown";
  if (toolName === "bash" || toolName === "shell" || toolName === "terminal") {
    return carriesExactGovernedRewrite(event.metadata) ? "declined" : "unknown";
  }
  if (toolName.startsWith("mcp__") || toolName.startsWith("mcp.") || /^mem0\.(?:search_memories|get_memories)$/.test(toolName)) {
    if (carriesExactGovernedRewrite(event.metadata)) return "declined";
    if (!catalogAvailable) return "catalog-unknown";
    return catalogHasTool(dataset, scope, toolName) ? "declined" : "inexpressible";
  }
  return "local";
}

function catalogUnavailableRefusal(calls: number): string {
  return `adoptionRatio: the tool catalog was not hydrated, so ${calls} external calls cannot be classified as declined or inexpressible`;
}

function unknownDominatesAdoptionPopulation(counts: HubAdoptionClassCounts): boolean {
  const classifiedGovernedOrExternal = counts.routed + counts.declined + counts.inexpressible;
  return counts.unknown > classifiedGovernedOrExternal;
}

function rowKey(actorId: UUID, surface: string): string {
  return `${actorId}\u0000${surface}`;
}

function getRow(rows: Map<string, HubAdoptionRow>, actorId: UUID, surface: string): HubAdoptionRow {
  const key = rowKey(actorId, surface);
  let row = rows.get(key);
  if (!row) {
    row = {
      actorId,
      surface,
      classifiedToolCalls: 0,
      observedToolCalls: 0,
      hubRoutedCalls: 0,
      bypassEvents: 0,
      bypassByKind: emptyBypassByKind(),
      routedRate: null,
      declinedRate: null,
      bypassRate: null,
      topBypassCommands: [],
      topBypassTools: [],
      funnel: emptyFunnel(),
      missBuckets: emptyMissBuckets(),
      classCounts: emptyClassCounts(),
      observation: { directPostToolUse: false, preToolUseCategory: false, beforeExecution: false, terminalReceipt: false }
    };
    rows.set(key, row);
  }
  return row;
}

/** What the ratio rules need to know about one group of actor/surface cohorts. */
interface AdoptionCohortGroup {
  classCounts: HubAdoptionClassCounts;
  bypassEvents: number;
  hubRoutedCalls: number;
  directPostToolUse: boolean;
  /** Cohorts of the group with governed receipts and a surface of their own, but no direct hooks. */
  hookLessRoutedCohorts: number;
  /** Governed invocations by the group's actors that no retained evidence places on a surface. */
  unattributedInvocations: number;
}

interface AdoptionWindowSignals {
  /** `adoptionRatio:` refusals that hold for every cohort of the window. */
  ratioRefusals: readonly string[];
  /** Why the tagged-bypass proxy is withheld for the whole window, when it is. */
  bypassRefusal: string | undefined;
}

interface AdoptionGroupRates {
  routedRate: number | null;
  declinedRate: number | null;
  bypassRate: number | null;
  /** Refusals raised by the group's own cohorts; the total reports them as measurement gaps. */
  cohortRefusals: string[];
  /** Every reason the classified ratio is withheld. Empty exactly when it is published. */
  ratioRefusals: string[];
  bypassRefusal: string | undefined;
}

function unknownDominanceRefusal(counts: HubAdoptionClassCounts): string {
  return `adoptionRatio: unknown/unclassifiable calls (${counts.unknown}) exceed classified governed/external calls (${counts.routed + counts.declined + counts.inexpressible})`;
}

const ADOPTION_EMPTY_DENOMINATOR_REFUSAL =
  "adoptionRatio: no successful governed invocations or verified expressible direct calls are present";

/**
 * The one place that decides whether a group of cohorts publishes its rates. The total, each
 * actor/surface row and each per-surface snapshot series go through it, so a readout and a
 * stored metric cannot disagree about a denominator or a refusal.
 *
 * A cohort cannot borrow hooks: a group containing a hook-less routed cohort, or touched by an
 * invocation nothing places on a surface, is refused. A group that stands on its own evidence
 * keeps its ratio even when another cohort of the window does not.
 */
function adoptionGroupRates(group: AdoptionCohortGroup, window: AdoptionWindowSignals): AdoptionGroupRates {
  const counts = group.classCounts;
  const cohortRefusals: string[] = [];
  if (group.hookLessRoutedCohorts > 0) {
    cohortRefusals.push(`adoptionRatio: ${group.hookLessRoutedCohorts} actor/surface cohorts have governed receipts but no direct PostToolUse evidence; hook coverage cannot be borrowed from other cohorts`);
  }
  if (group.unattributedInvocations > 0) {
    cohortRefusals.push(`adoptionRatio: ${group.unattributedInvocations} governed invocations carry no surface and no retained attempt receipt supplies one; they cannot be assigned to an actor/surface cohort`);
  }
  const ratioRefusals = [...window.ratioRefusals, ...cohortRefusals];
  const denominator = counts.routed + counts.declined;
  const ownRefusals = [
    ...(!group.directPostToolUse && cohortRefusals.length === 0
      ? ["adoptionRatio: these cohorts have no direct PostToolUse evidence"] : []),
    ...(unknownDominatesAdoptionPopulation(counts) ? [unknownDominanceRefusal(counts)] : []),
    ...(denominator === 0 ? [ADOPTION_EMPTY_DENOMINATOR_REFUSAL] : [])
  ];
  for (const refusal of ownRefusals) if (!ratioRefusals.includes(refusal)) ratioRefusals.push(refusal);
  const measurable = ratioRefusals.length === 0;
  const bypassDenominator = group.bypassEvents + group.hubRoutedCalls;
  return {
    routedRate: measurable ? rate(counts.routed, denominator) : null,
    declinedRate: measurable ? rate(counts.declined, denominator) : null,
    bypassRate: window.bypassRefusal === undefined ? rate(group.bypassEvents, bypassDenominator) : null,
    cohortRefusals,
    ratioRefusals,
    bypassRefusal: window.bypassRefusal ??
      (bypassDenominator === 0 ? "no routed or tagged bypass calls are present" : undefined)
  };
}

function finalizeHubAdoptionRow(
  row: HubAdoptionRow,
  commandCounts: Map<string, number> | undefined,
  toolCounts: Map<string, number> | undefined,
  topN: number,
  rates: AdoptionGroupRates
): HubAdoptionRow {
  return {
    ...row,
    routedRate: rates.routedRate,
    declinedRate: rates.declinedRate,
    bypassRate: rates.bypassRate,
    topBypassCommands: [...(commandCounts?.entries() ?? [])]
      .map(([commandHead, count]) => ({ commandHead, count }))
      .sort((left, right) => right.count - left.count || left.commandHead.localeCompare(right.commandHead))
      .slice(0, topN),
    topBypassTools: [...(toolCounts?.entries() ?? [])]
      .map(([toolName, count]) => ({ toolName, count }))
      .sort((left, right) => right.count - left.count || left.toolName.localeCompare(right.toolName))
      .slice(0, topN)
  };
}

/** Basis label of the deprecated tagged-direct proxy, so no stored row can pass as the classified ratio. */
export const HUB_ADOPTION_BYPASS_PROXY_BASIS = "tagged-bypass-proxy: tagged direct / (tagged direct + routed)";

/** One published adoption series: the workspace total, or every cohort on one surface. */
export interface HubAdoptionRateFigure {
  surface: string;
  routedRate: number | null;
  /** Present exactly when routedRate is withheld. */
  routedRefusal?: string;
  bypassRate: number | null;
  /** Present exactly when the tagged-bypass proxy is withheld. */
  bypassRefusal?: string;
}

/**
 * The readout together with the series a durable snapshot freezes from it. Both come out of
 * one pass and one rate function; a stored metric never recomputes a ratio on its own.
 */
export interface HubAdoptionFigures {
  readout: HubAdoptionReadout;
  total: HubAdoptionRateFigure;
  bySurface: HubAdoptionRateFigure[];
  /** Share of each tagged bypass kind in the proxy population; withheld together with the proxy. */
  bypassByKind: Array<{ kind: HubBypassKind; rate: number | null }>;
}

export function computeHubAdoption(
  dataset: HubDataset,
  scope: RoiScope,
  options: HubAdoptionOptions = {}
): HubAdoptionReadout {
  return computeHubAdoptionFigures(dataset, scope, options).readout;
}

export function computeHubAdoptionFigures(
  dataset: HubDataset,
  scope: RoiScope,
  options: HubAdoptionOptions = {}
): HubAdoptionFigures {
  if (!dataset) throw new Error("computeHubAdoption: dataset is required");
  const catalogAvailable = options.catalogAvailable !== false && catalogHydrationAvailable(dataset);
  if (!scope.workspaceId) throw new Error("computeHubAdoption: scope.workspaceId is required");
  const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
  if (!workspace) throw new Error(`computeHubAdoption: workspace not found: ${scope.workspaceId}`);
  if (scope.projectId) {
    const project = dataset.projects.find((item) => item.id === scope.projectId && item.workspaceId === scope.workspaceId);
    if (!project) throw new Error(`computeHubAdoption: project not found in workspace: ${scope.projectId}`);
  }
  const nowMs = parseMs(options.now ?? new Date());
  if (nowMs === null) throw new Error(`computeHubAdoption: unparseable now: ${String(options.now)}`);
  const windowDays = options.windowDays !== undefined && Number.isFinite(options.windowDays) && options.windowDays > 0
    ? Math.floor(options.windowDays)
    : HUB_ADOPTION_DEFAULT_WINDOW_DAYS;
  const topN = options.topN !== undefined && Number.isFinite(options.topN) && options.topN > 0
    ? Math.floor(options.topN)
    : HUB_ADOPTION_DEFAULT_TOP_N;
  const snapshotEventCap = options.snapshotEventCap !== undefined && Number.isFinite(options.snapshotEventCap) && options.snapshotEventCap > 0
    ? Math.floor(options.snapshotEventCap)
    : HUB_ADOPTION_SNAPSHOT_EVENT_CAP;
  const windowStartMs = nowMs - windowDays * MS_PER_DAY;
  const windowStart = new Date(windowStartMs).toISOString();

  // Bound the requested window before taking its newest rows. Otherwise newer activity
  // can crowd an entirely representable historical comparison window out of the cap.
  // `available` keeps counting the retained scoped family at any time: the degraded-store
  // guard and the tagged-bypass proxy ask whether governed receipts were retained at all,
  // and a window in which the agent routed nothing must not read as a broken store.
  const retainedHookSource = inRoiScope(dataset.hookEvents, scope);
  const hookSource = retainedHookSource
    .filter((event) => withinWindow(event.createdAt, windowStartMs, nowMs));
  const relevantHookSource = hookSource.filter(isHubAdoptionHookEvent);
  const retainedReceiptSource = inRoiScope(dataset.receipts, scope);
  const allReceiptSource = retainedReceiptSource
    .filter((receipt) => withinWindow(receipt.startedAt, windowStartMs, nowMs));
  const receiptSource = allReceiptSource.filter(isHubInvokeReceipt);
  const retainedGovernedReceipts = retainedReceiptSource.filter(isHubInvokeReceipt).length;
  const hydratedHookWindow = hookSource.length;
  const hydratedReceiptWindow = allReceiptSource.length;
  const cappedHooks = newestRows(
    relevantHookSource,
    snapshotEventCap,
    (event) => event.createdAt,
    (event) => boundedCapabilityGapSortKey(event.metadata)
  );
  const cappedReceipts = newestRows(receiptSource, snapshotEventCap, (receipt) => receipt.startedAt);
  const hookCoverage = coverage(
    retainedHookSource.length,
    relevantHookSource.length,
    cappedHooks.length,
    snapshotEventCap,
    cappedHooks.map((event) => event.createdAt),
    windowStartMs,
    nowMs,
    hydratedHookWindow,
    options.windowAuthorityCounts?.hookEvents
  );
  const receiptCoverage = coverage(
    retainedGovernedReceipts,
    receiptSource.length,
    cappedReceipts.length,
    snapshotEventCap,
    cappedReceipts.map((receipt) => receipt.startedAt),
    windowStartMs,
    nowMs,
    hydratedReceiptWindow,
    options.windowAuthorityCounts?.toolCallReceipts
  );
  const hookEffectiveWindowStartMs = parseMs(hookCoverage.effectiveWindowStart) ?? windowStartMs;
  const receiptEffectiveWindowStartMs = parseMs(receiptCoverage.effectiveWindowStart) ?? windowStartMs;
  const effectiveWindowStartMs = Math.max(
    hookEffectiveWindowStartMs,
    receiptEffectiveWindowStartMs
  );
  const effectiveWindowStart = new Date(effectiveWindowStartMs).toISOString();
  const effectiveWindowDays = round4(Math.max(0, nowMs - effectiveWindowStartMs) / MS_PER_DAY);
  const truncationNotes = [
    relevantHookSource.length > cappedHooks.length ? `hook_events hit the ${hookCoverage.cap}-row cap (oldest retained ${hookCoverage.oldestConsideredAt ?? "unknown"})` : undefined,
    receiptSource.length > cappedReceipts.length ? `receipts hit the ${receiptCoverage.cap}-row cap (oldest retained ${receiptCoverage.oldestConsideredAt ?? "unknown"})` : undefined,
    hookCoverage.authoritativeWindow !== null && hookCoverage.hydratedWindow !== hookCoverage.authoritativeWindow
      ? `hook_events hydration is incomplete (${hookCoverage.hydratedWindow}/${hookCoverage.authoritativeWindow} window rows)`
      : undefined,
    receiptCoverage.authoritativeWindow !== null && receiptCoverage.hydratedWindow !== receiptCoverage.authoritativeWindow
      ? `receipts hydration is incomplete (${receiptCoverage.hydratedWindow}/${receiptCoverage.authoritativeWindow} window rows)`
      : undefined,
    hookCoverage.truncated === "unknown" || receiptCoverage.truncated === "unknown"
      ? "source completeness is unknown because authoritative window counts were unavailable"
      : undefined
  ].filter((value): value is string => Boolean(value));
  const completenessUnknown = hookCoverage.truncated === "unknown" || receiptCoverage.truncated === "unknown";
  const completenessIncomplete =
    (hookCoverage.authoritativeWindow !== null && hookCoverage.hydratedWindow !== hookCoverage.authoritativeWindow) ||
    (receiptCoverage.authoritativeWindow !== null && receiptCoverage.hydratedWindow !== receiptCoverage.authoritativeWindow);
  const commonWindowNote = completenessUnknown || completenessIncomplete
    ? `the requested window starting ${windowStart} cannot be proven complete`
    : effectiveWindowStartMs > windowStartMs
      ? `common fully covered window starts ${effectiveWindowStart}, not ${windowStart}`
      : `the requested window starting ${windowStart} remains fully represented`;
  const note = truncationNotes.length
    ? `${truncationNotes.join("; ")}; families are measured independently (hook_events from ${hookCoverage.effectiveWindowStart}; receipts from ${receiptCoverage.effectiveWindowStart}); ${commonWindowNote}`
    : undefined;
  const scopedHooks = cappedHooks.filter((event) => withinWindow(event.createdAt, hookEffectiveWindowStartMs, nowMs));
  const scopedReceipts = cappedReceipts.filter((receipt) => withinWindow(receipt.startedAt, receiptEffectiveWindowStartMs, nowMs));
  const capabilityGaps = summarizeCapabilityGaps(scopedHooks);

  const rows = new Map<string, HubAdoptionRow>();
  const bypassNudgeInvocations = new Map<string, Set<string>>();
  const nudgeInvocations = new Map<string, Set<string>>();
  const attemptedInvocations = new Map<string, Set<string>>();
  const allowedInvocations = new Map<string, Set<string>>();
  const dispatchedInvocations = new Map<string, Set<string>>();
  const succeededInvocations = new Map<string, Set<string>>();
  const governedInvocations = new Map<string, Set<string>>();
  const commandCounts = new Map<string, Map<string, number>>();
  const toolCounts = new Map<string, Map<string, number>>();
  const totalToolCounts = new Map<string, number>();
  let catalogUnclassifiedCalls = 0;
  let observedSignalPresent = false;
  let nudgeSignalPresent = false;
  let attemptSignalPresent = false;
  let allowedSignalPresent = false;
  let dispatchedSignalPresent = false;
  let succeededSignalPresent = false;
  for (const event of scopedHooks) {
    const category = harnessCategory(event);
    if (event.eventName === "PreToolUse" && category !== undefined) {
      nudgeSignalPresent = true;
      getRow(rows, event.actorId, event.surface).observation.preToolUseCategory = true;
      if (category === "ungoverned-external") {
        const key = rowKey(event.actorId, event.surface);
        const ids = nudgeInvocations.get(key) ?? new Set<string>();
        ids.add(event.id);
        nudgeInvocations.set(key, ids);
        getRow(rows, event.actorId, event.surface);
      }
    }
    if (event.eventName !== "PostToolUse") continue;
    const row = getRow(rows, event.actorId, event.surface);
    const bypass = coerceBypass(event.metadata);
    observedSignalPresent = true;
    row.observation.directPostToolUse = true;
    row.observedToolCalls += 1;
    const classified = classifyDirectCall(dataset, scope, event, bypass, catalogAvailable);
    if (classified === "catalog-unknown") catalogUnclassifiedCalls += 1;
    const directClass = classified === "catalog-unknown" ? "unknown" : classified;
    row.classCounts[directClass] += 1;
    if (directClass === "declined") row.missBuckets.declined += 1;
    if (directClass === "inexpressible") row.missBuckets.inexpressible += 1;
    if (directClass === "unknown") row.missBuckets.unknown += 1;
    if (bypass) {
      row.bypassEvents += 1;
      row.bypassByKind[bypass.bypassKind] += 1;
    }
    if (event.metadata?.bypassNudgeShown === true) {
      const key = rowKey(event.actorId, event.surface);
      const ids = bypassNudgeInvocations.get(key) ?? new Set<string>();
      ids.add(event.id);
      bypassNudgeInvocations.set(key, ids);
    }
    if (bypass?.commandHead) {
      const key = rowKey(event.actorId, event.surface);
      const counts = commandCounts.get(key) ?? new Map<string, number>();
      counts.set(bypass.commandHead, (counts.get(bypass.commandHead) ?? 0) + 1);
      commandCounts.set(key, counts);
    }
    if (bypass?.toolName) {
      const key = rowKey(event.actorId, event.surface);
      const counts = toolCounts.get(key) ?? new Map<string, number>();
      counts.set(bypass.toolName, (counts.get(bypass.toolName) ?? 0) + 1);
      toolCounts.set(key, counts);
      totalToolCounts.set(bypass.toolName, (totalToolCounts.get(bypass.toolName) ?? 0) + 1);
    }
  }

  // Host-transport finalization (transport-tickets.ts finalizeHostExecution) writes the final
  // receipt of an invocation without a surface, and possibly under the finalizer's session. It
  // names its attempt receipt, which the router stamped with the invocation's surface. Follow
  // that link so the invocation stays one call in its own cohort; the lookup spans every
  // retained scoped receipt because the attempt can precede the window start.
  let retainedReceiptsById: Map<string, ToolCallReceipt> | undefined;
  const attemptReceiptFor = (receipt: ToolCallReceipt): ToolCallReceipt | undefined => {
    const attemptId = receipt.metadata?.toolInvocationAttemptId;
    const invocationId = receipt.metadata?.invocationId;
    if (typeof attemptId !== "string" || !attemptId || typeof invocationId !== "string" || !invocationId) return undefined;
    retainedReceiptsById ??= new Map(retainedReceiptSource.map((row) => [row.id, row]));
    const attempt = retainedReceiptsById.get(attemptId);
    return attempt && attempt.id !== receipt.id && attempt.actorId === receipt.actorId &&
      (attempt.projectId ?? null) === (receipt.projectId ?? null) && isHubInvokeReceipt(attempt) &&
      attempt.metadata?.invocationId === invocationId
      ? attempt
      : undefined;
  };
  // Invocations no retained evidence can place on a surface. Their cohort is not "a surface
  // without hooks": it is unknown, and is reported as such.
  const unattributedInvocations = new Map<UUID, Set<string>>();
  const unattributedCohorts = new Set<string>();

  for (const receipt of scopedReceipts) {
    const ownSurface = receiptSurface(receipt);
    const attempt = ownSurface === undefined ? attemptReceiptFor(receipt) : undefined;
    const resolvedSurface = ownSurface ?? (attempt ? receiptSurface(attempt) : undefined);
    const surface = resolvedSurface ?? "unknown";
    const row = getRow(rows, receipt.actorId, surface);
    const key = rowKey(receipt.actorId, surface);
    const invocationKey = receiptInvocationKey(attempt ?? receipt);
    if (resolvedSurface === undefined) {
      const unplaced = unattributedInvocations.get(receipt.actorId) ?? new Set<string>();
      unplaced.add(invocationKey);
      unattributedInvocations.set(receipt.actorId, unplaced);
      unattributedCohorts.add(key);
    }
    const invocations = governedInvocations.get(key) ?? new Set<string>();
    invocations.add(invocationKey);
    governedInvocations.set(key, invocations);
    const attemptStage = receipt.metadata?.attemptStage;
    const finalizationStage = receipt.metadata?.finalizationStage;
    const isBeforeExecution = receipt.status === "planned" && attemptStage === "before_execution";
    const isAfterExecution = attemptStage === "after_execution";
    const isFinal = finalizationStage === "final" || finalizationStage === "final_recovered" ||
      ((receipt.status === "executed" || receipt.status === "failed") && attemptStage === undefined);
    if (isBeforeExecution) {
      attemptSignalPresent = true;
      allowedSignalPresent = true;
      row.observation.beforeExecution = true;
      const attempts = attemptedInvocations.get(key) ?? new Set<string>();
      attempts.add(invocationKey);
      attemptedInvocations.set(key, attempts);
      const allowed = allowedInvocations.get(key) ?? new Set<string>();
      allowed.add(invocationKey);
      allowedInvocations.set(key, allowed);
    }
    if (isAfterExecution || isFinal) {
      dispatchedSignalPresent = true;
      const dispatched = dispatchedInvocations.get(key) ?? new Set<string>();
      dispatched.add(invocationKey);
      dispatchedInvocations.set(key, dispatched);
    }
    if (isFinal) {
      succeededSignalPresent = true;
      row.observation.terminalReceipt = true;
      if (receipt.status === "executed") {
        const succeeded = succeededInvocations.get(key) ?? new Set<string>();
        succeeded.add(invocationKey);
        succeededInvocations.set(key, succeeded);
      }
    }
  }

  for (const row of rows.values()) {
    const key = rowKey(row.actorId as UUID, row.surface);
    row.funnel = {
      observedDirect: row.observation.directPostToolUse ? row.observedToolCalls : null,
      bypassNudgesShown: row.observation.directPostToolUse ? (bypassNudgeInvocations.get(key)?.size ?? 0) : null,
      nudgeOffered: row.observation.preToolUseCategory ? (nudgeInvocations.get(key)?.size ?? 0) : null,
      routeAttempted: row.observation.beforeExecution ? (attemptedInvocations.get(key)?.size ?? 0) : null,
      policyAllowed: row.observation.beforeExecution ? (allowedInvocations.get(key)?.size ?? 0) : null,
      dispatched: dispatchedSignalPresent ? (dispatchedInvocations.get(key)?.size ?? 0) : null,
      succeeded: row.observation.terminalReceipt ? (succeededInvocations.get(key)?.size ?? 0) : null
    };
    const succeeded = succeededInvocations.get(key) ?? new Set<string>();
    const attempted = governedInvocations.get(key) ?? new Set<string>();
    row.classCounts.routed = succeeded.size;
    row.classCounts["failed-attempt"] = [...attempted].filter((invocationId) => !succeeded.has(invocationId)).length;
    row.classifiedToolCalls = classCountTotal(row.classCounts);
    row.hubRoutedCalls = row.classCounts.routed;
  }

  const rawRows = [...rows.values()];
  const totalCommandCounts = new Map<string, number>();
  for (const counts of commandCounts.values()) {
    for (const [commandHead, count] of counts) {
      totalCommandCounts.set(commandHead, (totalCommandCounts.get(commandHead) ?? 0) + count);
    }
  }
  const total = rawRows.reduce<HubAdoptionRow>((acc, row) => {
    acc.classifiedToolCalls += row.classifiedToolCalls;
    acc.observedToolCalls += row.observedToolCalls;
    acc.hubRoutedCalls += row.hubRoutedCalls;
    acc.bypassEvents += row.bypassEvents;
    for (const kind of HUB_BYPASS_KINDS) acc.bypassByKind[kind] += row.bypassByKind[kind];
    for (const className of Object.keys(acc.classCounts) as Array<keyof HubAdoptionClassCounts>) {
      acc.classCounts[className] += row.classCounts[className];
    }
    acc.missBuckets.inexpressible += row.missBuckets.inexpressible;
    acc.missBuckets.declined += row.missBuckets.declined;
    acc.missBuckets.unknown += row.missBuckets.unknown;
    for (const stage of Object.keys(acc.funnel) as Array<keyof HubAdoptionFunnel>) {
      if (acc.funnel[stage] !== null && row.funnel[stage] !== null) acc.funnel[stage]! += row.funnel[stage]!;
    }
    for (const signal of Object.keys(acc.observation) as Array<keyof HubAdoptionObservation>) {
      acc.observation[signal] ||= row.observation[signal];
    }
    return acc;
  }, {
    actorId: "total",
    surface: "all",
    classifiedToolCalls: 0,
    observedToolCalls: 0,
    hubRoutedCalls: 0,
    bypassEvents: 0,
    bypassByKind: emptyBypassByKind(),
    routedRate: null,
    declinedRate: null,
    bypassRate: null,
    topBypassCommands: [],
    topBypassTools: [],
    funnel: {
      observedDirect: observedSignalPresent ? 0 : null,
      bypassNudgesShown: observedSignalPresent ? 0 : null,
      nudgeOffered: nudgeSignalPresent ? 0 : null,
      routeAttempted: attemptSignalPresent ? 0 : null,
      policyAllowed: allowedSignalPresent ? 0 : null,
      dispatched: dispatchedSignalPresent ? 0 : null,
      succeeded: succeededSignalPresent ? 0 : null
    },
    missBuckets: emptyMissBuckets(),
    classCounts: emptyClassCounts(),
    observation: { directPostToolUse: false, preToolUseCategory: false, beforeExecution: false, terminalReceipt: false }
  });

  const missingSignals: HubAdoptionReadout["missingSignals"] = [];
  if (total.funnel.observedDirect === null) {
    missingSignals.push({ section: "observedToolCalls", signal: "hook_events.PostToolUse", reason: "no PostToolUse hook events were captured inside the window" });
  }
  if (total.funnel.routeAttempted === null) {
    missingSignals.push({ section: "hubRoutedCalls", signal: "tool_call_receipts.hub_invoke_tool", reason: "no hub_invoke_tool receipts were captured inside the window" });
  }
  if (total.funnel.observedDirect === null) {
    missingSignals.push({ section: "bypassEvents", signal: "hook_events.metadata.bypass", reason: "no bypass metadata was captured inside the window" });
  }

  const measurementGaps: string[] = [];
  if (!observedSignalPresent) measurementGaps.push("observedDirect: no direct PostToolUse signal is present");
  if (!observedSignalPresent) measurementGaps.push("bypassNudgesShown: no direct PostToolUse signal is present, so shown bypass nudges are underivable");
  if (!nudgeSignalPresent) measurementGaps.push("nudgeOffered: PreToolUse category metadata is absent, so offers are underivable");
  if (!attemptSignalPresent) measurementGaps.push("routeAttempted: no before_execution attempt receipt signal is present");
  if (!allowedSignalPresent) measurementGaps.push("policyAllowed: no before_execution attempt receipt proves passage through policy and approval gates");
  if (!dispatchedSignalPresent) measurementGaps.push("dispatched: no after_execution recovery or final receipt signal is present");
  if (!succeededSignalPresent) measurementGaps.push("succeeded: no final receipt outcome signal is present");
  const funnelMeasurementGaps = measurementGaps.length;
  // A missing signal family or cohort cannot be bounded by the unknown calls that WERE retained.
  // Only the unknown-heavy refusal below is an uncertainty the sensitivity range describes.
  let ratioMissesObservedSignals = funnelMeasurementGaps > 0;
  if (receiptCoverage.available === 0 && (total.bypassEvents > 0 || hookCoverage.hydratedWindow > 0)) {
    ratioMissesObservedSignals = true;
    measurementGaps.push(
      "adoptionRatio: receipts.available=0 while bypass/hook events exist — hydration incomplete or store degraded; ratio not computable"
    );
  }
  if (hookCoverage.eligible > hookCoverage.considered || receiptCoverage.eligible > receiptCoverage.considered) {
    measurementGaps.push(
      `coverage: source coverage is truncated (hook_events ${hookCoverage.considered}/${hookCoverage.eligible}, receipts ${receiptCoverage.considered}/${receiptCoverage.eligible})`
    );
  }
  if (
    (hookCoverage.authoritativeWindow !== null && hookCoverage.hydratedWindow !== hookCoverage.authoritativeWindow) ||
    (receiptCoverage.authoritativeWindow !== null && receiptCoverage.hydratedWindow !== receiptCoverage.authoritativeWindow)
  ) {
    measurementGaps.push(
      `coverage: source hydration is incomplete (hook_events ${hookCoverage.hydratedWindow}/${hookCoverage.authoritativeWindow ?? "?"}, receipts ${receiptCoverage.hydratedWindow}/${receiptCoverage.authoritativeWindow ?? "?"}); ratio is bounded to retained rows`
    );
  }
  if (hookCoverage.truncated === "unknown" || receiptCoverage.truncated === "unknown") {
    measurementGaps.push(
      `coverage: source completeness is unknown (hook_events ${hookCoverage.hydratedWindow}/?, receipts ${receiptCoverage.hydratedWindow}/?); ratio is bounded to retained rows`
    );
  }
  if (unknownDominatesAdoptionPopulation(total.classCounts)) measurementGaps.push(unknownDominanceRefusal(total.classCounts));
  if (catalogUnclassifiedCalls > 0) measurementGaps.push(catalogUnavailableRefusal(catalogUnclassifiedCalls));
  if (total.classCounts.routed + total.classCounts.declined === 0) measurementGaps.push(ADOPTION_EMPTY_DENOMINATOR_REFUSAL);
  if (funnelMeasurementGaps > 0) {
    measurementGaps.push("adoptionRatio: funnel measurement gaps make the governed denominator underivable");
  }
  // Everything above holds for the whole window. Cohort refusals are decided per group.
  const windowSignals: AdoptionWindowSignals = {
    ratioRefusals: measurementGaps.filter((gap) => gap.startsWith("adoptionRatio:")),
    bypassRefusal: receiptCoverage.available === 0
      ? "no governed receipt is retained in scope, so a degraded receipt read cannot be told from zero routed calls"
      : hookCoverage.truncated === true || receiptCoverage.truncated === true
        ? "the retained window is truncated or incompletely hydrated"
        : hookCoverage.truncated === "unknown" || receiptCoverage.truncated === "unknown"
          ? "source completeness is unknown: authoritative window counts were unavailable"
          : undefined
  };
  const isHookLessRoutedCohort = (row: HubAdoptionRow): boolean =>
    row.classCounts.routed + row.classCounts["failed-attempt"] > 0 && !row.observation.directPostToolUse &&
    !unattributedCohorts.has(rowKey(row.actorId as UUID, row.surface));
  const groupRates = (
    counts: Pick<HubAdoptionRow, "classCounts" | "bypassEvents" | "hubRoutedCalls" | "observation">,
    cohorts: readonly HubAdoptionRow[]
  ): AdoptionGroupRates => adoptionGroupRates({
    classCounts: counts.classCounts,
    bypassEvents: counts.bypassEvents,
    hubRoutedCalls: counts.hubRoutedCalls,
    directPostToolUse: counts.observation.directPostToolUse,
    hookLessRoutedCohorts: cohorts.filter(isHookLessRoutedCohort).length,
    unattributedInvocations: [...new Set(cohorts.map((row) => row.actorId as UUID))]
      .reduce((sum, actorId) => sum + (unattributedInvocations.get(actorId)?.size ?? 0), 0)
  }, windowSignals);
  const totalRates = groupRates(total, rawRows);
  const routedCohortsWithoutDirectHooks = rawRows.filter(isHookLessRoutedCohort).length;
  if (totalRates.cohortRefusals.length > 0) {
    ratioMissesObservedSignals = true;
    measurementGaps.push(...totalRates.cohortRefusals);
  }
  const byActorSurface = rawRows
    .map((row) => {
      const key = rowKey(row.actorId as UUID, row.surface);
      return finalizeHubAdoptionRow(row, commandCounts.get(key), toolCounts.get(key), topN, groupRates(row, [row]));
    })
    .sort((left, right) => right.classifiedToolCalls - left.classifiedToolCalls || String(left.actorId).localeCompare(String(right.actorId)) || left.surface.localeCompare(right.surface));
  const finalizedTotal = finalizeHubAdoptionRow(total, totalCommandCounts, totalToolCounts, topN, totalRates);
  const coverageComplete = hookCoverage.truncated === false && receiptCoverage.truncated === false;

  const projection: Omit<HubAdoptionReadout, "interpretation" | "trend"> = {
    version: HUB_ADOPTION_VERSION,
    funnelVersion: HUB_ADOPTION_FUNNEL_VERSION,
    scope,
    computedAt: new Date(nowMs).toISOString(),
    windowDays,
    windowStart,
    total: finalizedTotal,
    byActorSurface: byActorSurface.slice(0, HUB_ADOPTION_ROW_CAP),
    truncatedRows: Math.max(0, byActorSurface.length - HUB_ADOPTION_ROW_CAP),
    coverage: {
      rows: hookCoverage.considered + receiptCoverage.considered,
      window: { start: windowStart, end: new Date(nowMs).toISOString(), days: windowDays },
      observedSpan: observedSpan(hookCoverage, receiptCoverage),
      complete: coverageComplete
    },
    windowCoverage: {
      source: "store-snapshot",
      truncated: hookCoverage.truncated === true || receiptCoverage.truncated === true
        ? true
        : hookCoverage.truncated === false && receiptCoverage.truncated === false
          ? false
          : "unknown",
      hookEvents: hookCoverage,
      receipts: receiptCoverage,
      effectiveWindowStart,
      effectiveWindowDays,
      note
    },
    capabilityGaps,
    measurementGaps,
    missingSignals
  };
  const readout: HubAdoptionReadout = {
    ...projection,
    interpretation: interpretHubAdoption(
      projection, rawRows, catalogAvailable ? adoptionCatalogIdentity(dataset, scope) : null,
      ratioMissesObservedSignals, routedCohortsWithoutDirectHooks
    ),
    trend: null
  };
  if (options.comparisonBaseline) readout.trend = compareHubAdoption(options.comparisonBaseline, readout);

  const figure = (surface: string, rates: AdoptionGroupRates): HubAdoptionRateFigure => ({
    surface,
    routedRate: rates.routedRate,
    ...(rates.routedRate === null ? { routedRefusal: rates.ratioRefusals.join("; ") } : {}),
    bypassRate: rates.bypassRate,
    ...(rates.bypassRate === null ? { bypassRefusal: rates.bypassRefusal } : {})
  });
  const cohortsBySurface = new Map<string, HubAdoptionRow[]>();
  for (const row of rawRows) cohortsBySurface.set(row.surface, [...(cohortsBySurface.get(row.surface) ?? []), row]);
  const bySurface = [...cohortsBySurface]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([surface, cohorts]) => {
      const counts = emptyClassCounts();
      for (const row of cohorts) {
        for (const className of Object.keys(counts) as Array<keyof HubAdoptionClassCounts>) counts[className] += row.classCounts[className];
      }
      return figure(surface, groupRates({
        classCounts: counts,
        bypassEvents: cohorts.reduce((sum, row) => sum + row.bypassEvents, 0),
        hubRoutedCalls: cohorts.reduce((sum, row) => sum + row.hubRoutedCalls, 0),
        observation: { ...total.observation, directPostToolUse: cohorts.some((row) => row.observation.directPostToolUse) }
      }, cohorts));
    });
  const proxyPopulation = total.bypassEvents + total.hubRoutedCalls;
  return {
    readout,
    total: figure("all", totalRates),
    bySurface,
    bypassByKind: HUB_BYPASS_KINDS.map((kind) => ({
      kind,
      rate: totalRates.bypassRate === null ? null : rate(total.bypassByKind[kind], proxyPopulation)
    }))
  };
}

function percentile(sortedAsc: number[], fraction: number): number | null {
  if (sortedAsc.length === 0) return null;
  // Nearest-rank: index = ceil(p * n) - 1, clamped.
  const rank = Math.ceil(fraction * sortedAsc.length) - 1;
  return sortedAsc[Math.min(Math.max(rank, 0), sortedAsc.length - 1)] ?? null;
}

function readUsage(metadata: ToolCallReceipt["metadata"]): ReceiptUsageReport | null {
  if (!metadata || typeof metadata !== "object") return null;
  const usage = (metadata as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const report: ReceiptUsageReport = {
    inputTokens: num(u.inputTokens) ?? num(u.tokensIn),
    outputTokens: num(u.outputTokens) ?? num(u.tokensOut),
    cachedInputTokens: num(u.cachedInputTokens) ?? num(u.cachedTokens),
    costUsd: num(u.costUsd) ?? num(u.usd),
    provider: typeof u.provider === "string" ? u.provider : undefined
  };
  const hasAny =
    report.inputTokens !== undefined ||
    report.outputTokens !== undefined ||
    report.cachedInputTokens !== undefined ||
    report.costUsd !== undefined;
  return hasAny ? report : null;
}

function ledgerKey(receipt: ToolCallReceipt): string {
  return `${receipt.workspaceId}:${receipt.projectId ?? ""}:${receipt.actorId}:${receipt.sessionId ?? ""}`;
}

/**
 * True iff every per-ledger run of sequences VISIBLE IN `receipts` is adjacent.
 *
 * This is integer adjacency over a caller-supplied slice and nothing more. It does not
 * require a genesis row, does not compare `previousReceiptHash` to the predecessor's stored
 * hash, does not recompute any `receiptHash`, and cannot see rows the caller did not pass
 * (archived partitions, inactive ledgers, or anything outside the hydration window). A slice
 * holding exactly one receipt per ledger is always "adjacent". This projection makes no
 * claim about writer controls or the result of any separate store/receipt verifier.
 */
function visibleSequenceIsAdjacent(receipts: ToolCallReceipt[]): boolean {
  const byLedger = new Map<string, number[]>();
  for (const receipt of receipts) {
    if (typeof receipt.sequence !== "number") continue;
    const key = ledgerKey(receipt);
    const list = byLedger.get(key) ?? [];
    list.push(receipt.sequence);
    byLedger.set(key, list);
  }
  for (const sequences of byLedger.values()) {
    sequences.sort((a, b) => a - b);
    for (let i = 1; i < sequences.length; i += 1) {
      if (sequences[i]! !== sequences[i - 1]! + 1) return false;
    }
  }
  return true;
}

export function computeGovernanceRoi(allReceipts: ToolCallReceipt[]): GovernanceRoi {
  // Advisory-scorer bookkeeping is not a governed call: counting it would inflate external calls,
  // latency and cost with a shadow arm's own audit rows.
  const receipts = allReceipts.filter((receipt) => !isAdvisoryScorerReceipt(receipt));
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<ReceiptStatus, number>;
  const byRisk = Object.fromEntries(RISK_LEVELS.map((r) => [r, 0])) as Record<RiskLevel, number>;

  let earliest: string | undefined;
  let latest: string | undefined;
  let gatedCount = 0;
  let governedExternalExecuted = 0;
  const latencies: number[] = [];
  const cost = { receiptsWithUsage: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, usd: 0 };
  const usageCounts: UsageFieldCounts = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, usd: 0 };

  for (const receipt of receipts) {
    if (byStatus[receipt.status] !== undefined) byStatus[receipt.status] += 1;
    if (byRisk[receipt.riskLevel] !== undefined) byRisk[receipt.riskLevel] += 1;

    const start = parseMs(receipt.startedAt);
    const end = parseMs(receipt.completedAt) ?? start;
    if (start !== null && (earliest === undefined || start < Date.parse(earliest))) earliest = new Date(start).toISOString();
    if (end !== null && (latest === undefined || end > Date.parse(latest))) latest = new Date(end).toISOString();

    if (receipt.approvalId) gatedCount += 1;
    if (receipt.status === "executed" && (receipt.riskLevel === "external" || receipt.riskLevel === "destructive")) {
      governedExternalExecuted += 1;
    }

    if (receipt.startedAt && receipt.completedAt) {
      const ms = new Date(receipt.completedAt).getTime() - new Date(receipt.startedAt).getTime();
      if (Number.isFinite(ms) && ms >= 0) latencies.push(ms);
    }

    const usage = readUsage(receipt.metadata);
    if (usage) {
      cost.receiptsWithUsage += 1;
      cost.inputTokens += usage.inputTokens ?? 0;
      cost.outputTokens += usage.outputTokens ?? 0;
      cost.cachedInputTokens += usage.cachedInputTokens ?? 0;
      cost.usd += usage.costUsd ?? 0;
      if (usage.inputTokens !== undefined) usageCounts.inputTokens += 1;
      if (usage.outputTokens !== undefined) usageCounts.outputTokens += 1;
      if (usage.cachedInputTokens !== undefined) usageCounts.cachedInputTokens += 1;
      if (usage.costUsd !== undefined) usageCounts.usd += 1;
    }
  }

  const total = receipts.length;
  const rate = (n: number): number => (total > 0 ? n / total : 0);
  latencies.sort((a, b) => a - b);
  const adjacency = visibleSequenceIsAdjacent(receipts);

  const projection: Omit<GovernanceRoi, "interpretation"> = {
    receiptCount: total,
    window: { earliest, latest },
    byStatus,
    byRisk,
    rates: { executed: rate(byStatus.executed), blocked: rate(byStatus.blocked), failed: rate(byStatus.failed) },
    approval: { gatedCount, gatedRate: rate(gatedCount) },
    governedExternalExecuted,
    latencyMs: {
      measuredCount: latencies.length,
      p50: percentile(latencies, 0.5),
      p95: percentile(latencies, 0.95),
      max: latencies.length ? latencies[latencies.length - 1]! : null
    },
    reportedCost: cost,
    visibleSequenceAdjacency: adjacency,
    // Deprecated alias — identical value, kept so existing JSON consumers keep parsing.
    chainContiguousByScope: adjacency,
    gaps: [
      "recall_served_vs_used: this receipt projection does not join context exposures to exact agent use or task outcomes",
      "bypass_adoption_miss: use computeHubAdoption for PostToolUse bypass-vs-hub-routed measurement; governance ROI stays receipt-native",
      "chain_verification: visibleSequenceAdjacency checks integer adjacency inside the receipts handed to this call — no genesis, previousReceiptHash, receiptHash recomputation, archived rows, or omitted-ledger detection; separate verification results are not consumed here",
      cost.receiptsWithUsage === 0
        ? "reported_cost: 0 receipts carry metadata.usage — wire provider adapters to report ReceiptUsageReport for live cost"
        : "reported_cost: partial — only receipt-reported fields are counted; token reporting alone does not report USD, and these sums do not establish total cost or savings"
    ]
  };
  return { ...projection, interpretation: interpretGovernanceRoi(projection, usageCounts, latencies.reduce((sum, ms) => sum + ms, 0)) };
}

// ---------------------------------------------------------------------------
// Evidence interpretation for the two projections above.
//
// This lives in roi.ts on purpose: harness.ts reaches computeHubAdoption from the slim
// hook entrypoint, so a separate interpretation module would add one eager module to that
// graph (apps/cli/test/hook-import-graph.test.ts pins the closure). It links only ids.ts,
// which the hook graph already carries.
// ---------------------------------------------------------------------------

/** Fingerprints compare supplied inputs; they neither authenticate nor certify the observations. */
export const HUB_ADOPTION_INTERPRETATION_VERSION = "hub-adoption-interpretation-v1";
export const HUB_ADOPTION_CLASSIFIER_VERSION = "hub-adoption-classifier-v1";
export const GOVERNANCE_ROI_INTERPRETATION_VERSION = "governance-roi-interpretation-v1";

export interface HubAdoptionObservation {
  directPostToolUse: boolean;
  preToolUseCategory: boolean;
  beforeExecution: boolean;
  terminalReceipt: boolean;
}

export interface HubAdoptionInterpretation {
  version: typeof HUB_ADOPTION_INTERPRETATION_VERSION;
  claim: "observed-routing-share";
  population: "retained-recorded-calls";
  classifierVersion: typeof HUB_ADOPTION_CLASSIFIER_VERSION;
  /** Current scoped classifier catalog; null when the host did not hydrate complete catalog evidence. */
  catalogIdentity: string | null;
  cohortIdentity: string;
  observationIdentity: string;
  ratio: {
    status: "unavailable" | "retained-slice" | "complete-recorded-window";
    numerator: number;
    denominator: number;
    contract: "routed / (routed + declined)";
    excluded: HubAdoptionClassCounts;
    /** Classified external/governed calls plus unresolved direct calls, excluding local and failed-attempt. */
    potentiallyRelevantCalls: number;
    /** These three shares are null when the ratio is refused for a missing signal family or cohort. */
    classificationCoverage: number | null;
    denominatorCoverage: number | null;
    unknownShare: number | null;
    /**
     * Sensitivity ONLY to retained unknown direct calls becoming expressible; not a population
     * confidence interval. Null when the ratio is refused for a missing signal family or cohort.
     */
    retainedUnknownSensitivity: { lower: number | null; upper: number | null };
  };
  observation: {
    actorSurfaceCohorts: number;
    cohortsWithDirectHooks: number;
    routedCohortsWithoutDirectHooks: number;
    hookInstallationCoverage: "UNKNOWN";
    uncapturedActivity: "UNKNOWN";
  };
  governanceBenefit: "UNKNOWN";
  limitations: string[];
}

export type HubAdoptionTrendBreak =
  | "interpretation-unavailable"
  | "contract-changed"
  | "scope-changed"
  | "catalog-changed"
  | "catalog-unavailable"
  | "cohort-changed"
  | "observation-changed"
  | "window-duration-changed"
  | "non-forward-window"
  | "incomplete-recorded-window"
  | "ratio-unavailable"
  | "classification-coverage-changed"
  | "denominator-coverage-changed";

export interface HubAdoptionTrend {
  version: "hub-adoption-trend-v1";
  status: "comparable-observations" | "incomparable";
  claim: "observed-routing-share-only";
  previousWindow: HubAdoptionReadout["coverage"]["window"];
  currentWindow: HubAdoptionReadout["coverage"]["window"];
  overlappingWindows: boolean;
  breaks: HubAdoptionTrendBreak[];
  /** Null whenever coverage or meaning differs. A positive delta is not a governance-benefit claim. */
  routedRateDeltaPercentagePoints: number | null;
  /** Descriptive count differences remain visible even when the ratios cannot be compared. */
  countChanges: HubAdoptionClassCounts;
  governanceBenefit: "UNKNOWN";
}

export interface ReportedUsageField {
  reportedReceipts: number;
  eligibleReceipts: number;
  coverage: number | null;
  /** Null means no valid report for this field; an explicitly reported zero stays zero. */
  captured: number | null;
}

export interface GovernanceRoiInterpretation {
  version: typeof GOVERNANCE_ROI_INTERPRETATION_VERSION;
  population: "receipt-records";
  observableBurden: {
    receiptElapsedMs: {
      measuredReceipts: number;
      eligibleReceipts: number;
      coverage: number | null;
      sum: number | null;
      attribution: "receipt-elapsed-including-executor";
    };
    approvalReferencedReceipts: number;
    incrementalGovernanceOverheadMs: null;
    operatorTimeMs: null;
  };
  capturedUsage: {
    aggregation: "receipt-reports-without-billing-deduplication";
    inputTokens: ReportedUsageField;
    outputTokens: ReportedUsageField;
    cachedInputTokens: ReportedUsageField;
    usd: ReportedUsageField;
    totalCostUsd: null;
    savingsUsd: null;
  };
  observedOutcomes: {
    executedReceipts: number;
    blockedReceipts: number;
    failedReceipts: number;
    harmfulActionsAvoided: null;
    moneySavedUsd: null;
    authorizationCorrectness: "UNKNOWN";
    taskBenefit: "UNKNOWN";
  };
  limitations: string[];
}

type UsageFieldCounts = Record<"inputTokens" | "outputTokens" | "cachedInputTokens" | "usd", number>;

function fraction(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null;
}

function interpretGovernanceRoi(
  roi: Omit<GovernanceRoi, "interpretation">,
  usageCounts: UsageFieldCounts,
  elapsedSum: number
): GovernanceRoiInterpretation {
  const field = (name: keyof UsageFieldCounts): ReportedUsageField => ({
    reportedReceipts: usageCounts[name],
    eligibleReceipts: roi.receiptCount,
    coverage: fraction(usageCounts[name], roi.receiptCount),
    captured: usageCounts[name] > 0 ? roi.reportedCost[name] : null
  });
  return {
    version: GOVERNANCE_ROI_INTERPRETATION_VERSION,
    population: "receipt-records",
    observableBurden: {
      receiptElapsedMs: {
        measuredReceipts: roi.latencyMs.measuredCount,
        eligibleReceipts: roi.receiptCount,
        coverage: fraction(roi.latencyMs.measuredCount, roi.receiptCount),
        sum: roi.latencyMs.measuredCount > 0 ? elapsedSum : null,
        attribution: "receipt-elapsed-including-executor"
      },
      approvalReferencedReceipts: roi.approval.gatedCount,
      incrementalGovernanceOverheadMs: null,
      operatorTimeMs: null
    },
    capturedUsage: {
      aggregation: "receipt-reports-without-billing-deduplication",
      inputTokens: field("inputTokens"),
      outputTokens: field("outputTokens"),
      cachedInputTokens: field("cachedInputTokens"),
      usd: field("usd"),
      totalCostUsd: null,
      savingsUsd: null
    },
    observedOutcomes: {
      executedReceipts: roi.byStatus.executed,
      blockedReceipts: roi.byStatus.blocked,
      failedReceipts: roi.byStatus.failed,
      harmfulActionsAvoided: null,
      moneySavedUsd: null,
      authorizationCorrectness: "UNKNOWN",
      taskBenefit: "UNKNOWN"
    },
    limitations: [
      "Counts and rates describe receipt records, not unique actions; planned, recovery and final rows can describe the same invocation.",
      "Receipt elapsed time includes executor time and overlapping intervals; neither its sum nor its percentiles isolate governance overhead or operator time.",
      "An approval reference does not independently prove approval consumption or authorization correctness.",
      "Reported usage covers only each field's reporting receipts. Repeated reports may overlap; even full receipt coverage does not establish total provider billing.",
      "Blocked receipts record refusals. Harm prevented, counterfactual cost, money saved and agent task benefit remain unknown."
    ]
  };
}

function adoptionCatalogIdentity(dataset: HubDataset, scope: RoiScope): string {
  const entries = dataset.tools.filter((tool) => tool.workspaceId === scope.workspaceId &&
    (scope.projectId === undefined || tool.projectId === undefined || tool.projectId === scope.projectId))
    .map((tool) => JSON.stringify([tool.name, tool.namespace, tool.providerToolSlug ?? null]));
  return sha256([...new Set(entries)].sort());
}

function interpretHubAdoption(
  readout: Omit<HubAdoptionReadout, "interpretation" | "trend">,
  allRows: readonly HubAdoptionRow[],
  catalogIdentity: string | null,
  ratioMissesObservedSignals: boolean,
  routedCohortsWithoutDirectHooks: number
): HubAdoptionInterpretation {
  const counts = readout.total.classCounts;
  const denominator = counts.routed + counts.declined;
  const classified = denominator + counts.inexpressible;
  const potentiallyRelevant = classified + counts.unknown;
  const cohorts = allRows.filter((row) => row.classifiedToolCalls > 0);
  const cohortKeys = cohorts.map((row) => JSON.stringify([row.actorId, row.surface])).sort();
  const observationKeys = cohorts.map((row) => JSON.stringify([
    row.actorId, row.surface, row.observation.directPostToolUse, row.observation.preToolUseCategory,
    row.observation.beforeExecution, row.observation.terminalReceipt
  ])).sort();
  return {
    version: HUB_ADOPTION_INTERPRETATION_VERSION,
    claim: "observed-routing-share",
    population: "retained-recorded-calls",
    classifierVersion: HUB_ADOPTION_CLASSIFIER_VERSION,
    catalogIdentity,
    cohortIdentity: sha256(cohortKeys),
    observationIdentity: sha256(observationKeys),
    ratio: {
      status: readout.total.routedRate === null ? "unavailable" : readout.coverage.complete ? "complete-recorded-window" : "retained-slice",
      numerator: counts.routed,
      denominator,
      contract: "routed / (routed + declined)",
      excluded: { ...counts, routed: 0, declined: 0 },
      potentiallyRelevantCalls: potentiallyRelevant,
      // A missing signal family or cohort means the direct-call population itself was not
      // observed, so a share of it is not a measurement: 0% unknown of calls nobody recorded.
      classificationCoverage: ratioMissesObservedSignals ? null : fraction(classified, potentiallyRelevant),
      denominatorCoverage: ratioMissesObservedSignals ? null : fraction(denominator, potentiallyRelevant),
      unknownShare: ratioMissesObservedSignals ? null : fraction(counts.unknown, potentiallyRelevant),
      // Withheld with the ratio when the refusal is a missing signal: otherwise `upper` would
      // hand back exactly the routed share that was just refused.
      retainedUnknownSensitivity: ratioMissesObservedSignals ? { lower: null, upper: null } : {
        lower: denominator > 0 ? fraction(counts.routed, denominator + counts.unknown) : null,
        upper: fraction(counts.routed, denominator)
      }
    },
    observation: {
      actorSurfaceCohorts: cohorts.length,
      cohortsWithDirectHooks: cohorts.filter((row) => row.observation.directPostToolUse).length,
      routedCohortsWithoutDirectHooks,
      hookInstallationCoverage: "UNKNOWN",
      uncapturedActivity: "UNKNOWN"
    },
    governanceBenefit: "UNKNOWN",
    limitations: [
      "Complete recorded-window coverage proves the supplied ledger count, not installation coverage or capture of every real tool call.",
      "Matching actor/surface cohorts does not standardize their activity mix or capture propensity; comparable trends remain descriptive routing shares.",
      "Expressibility may be inferred from the current catalog; changing that catalog can reclassify historical direct calls.",
      "An unavailable catalog leaves unproven external calls unknown and refuses comparable trends.",
      "The denominator excludes inexpressible, local, destructive-local, unknown and failed-attempt calls; failed-attempt also includes pending or blocked invocations without observed success.",
      "Routing-share changes do not establish authorization correctness, avoided harm, monetary savings or agent task benefit."
    ]
  };
}

function sameFraction(leftN: number, leftD: number, rightN: number, rightD: number): boolean {
  // Compare integer counts before display rounding so a small coverage change cannot disappear.
  return leftD > 0 && rightD > 0 && leftN * rightD === rightN * leftD;
}

/** Compare recorded observations only after their denominator, coverage and cohort contracts agree. */
export function compareHubAdoption(previous: HubAdoptionReadout, current: HubAdoptionReadout): HubAdoptionTrend {
  const breaks: HubAdoptionTrendBreak[] = [];
  const before = previous.interpretation;
  const after = current.interpretation;
  if (!before || !after) breaks.push("interpretation-unavailable");
  if (previous.version !== current.version || previous.funnelVersion !== current.funnelVersion ||
    before?.version !== HUB_ADOPTION_INTERPRETATION_VERSION || after?.version !== HUB_ADOPTION_INTERPRETATION_VERSION ||
    before?.classifierVersion !== after?.classifierVersion) breaks.push("contract-changed");
  if (previous.scope.workspaceId !== current.scope.workspaceId || previous.scope.projectId !== current.scope.projectId) breaks.push("scope-changed");
  if (before && after) {
    if (before.catalogIdentity === null || after.catalogIdentity === null) breaks.push("catalog-unavailable");
    if (before.catalogIdentity !== after.catalogIdentity) breaks.push("catalog-changed");
    if (before.cohortIdentity !== after.cohortIdentity) breaks.push("cohort-changed");
    if (before.observationIdentity !== after.observationIdentity) breaks.push("observation-changed");
    const p = previous.total.classCounts;
    const c = current.total.classCounts;
    const pDenominator = p.routed + p.declined;
    const cDenominator = c.routed + c.declined;
    const pPotential = pDenominator + p.inexpressible + p.unknown;
    const cPotential = cDenominator + c.inexpressible + c.unknown;
    if (!sameFraction(p.unknown, pPotential, c.unknown, cPotential)) breaks.push("classification-coverage-changed");
    if (!sameFraction(pDenominator, pPotential, cDenominator, cPotential)) breaks.push("denominator-coverage-changed");
  }
  const previousStart = Date.parse(previous.coverage.window.start);
  const previousEnd = Date.parse(previous.coverage.window.end);
  const currentStart = Date.parse(current.coverage.window.start);
  const currentEnd = Date.parse(current.coverage.window.end);
  const durations = [previousEnd - previousStart, currentEnd - currentStart];
  if (!durations.every((duration) => Number.isFinite(duration) && duration > 0) || durations[0] !== durations[1] ||
    previous.windowDays !== current.windowDays) breaks.push("window-duration-changed");
  if (!(currentEnd > previousEnd)) breaks.push("non-forward-window");
  if (!previous.coverage.complete || !current.coverage.complete ||
    previous.windowCoverage.truncated !== false || current.windowCoverage.truncated !== false) breaks.push("incomplete-recorded-window");
  const validRatio = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  if (!validRatio(previous.total.routedRate) || !validRatio(current.total.routedRate)) breaks.push("ratio-unavailable");
  const comparable = breaks.length === 0;
  const rateFromCounts = (readout: HubAdoptionReadout): number =>
    readout.total.classCounts.routed / (readout.total.classCounts.routed + readout.total.classCounts.declined);
  const change = (key: keyof HubAdoptionClassCounts): number => current.total.classCounts[key] - previous.total.classCounts[key];
  const countChanges: HubAdoptionClassCounts = {
    routed: change("routed"), declined: change("declined"), inexpressible: change("inexpressible"),
    local: change("local"), "destructive-local": change("destructive-local"), unknown: change("unknown"),
    "failed-attempt": change("failed-attempt")
  };
  return {
    version: "hub-adoption-trend-v1",
    status: comparable ? "comparable-observations" : "incomparable",
    claim: "observed-routing-share-only",
    previousWindow: { ...previous.coverage.window },
    currentWindow: { ...current.coverage.window },
    overlappingWindows: currentStart <= previousEnd && previousStart <= currentEnd,
    breaks,
    routedRateDeltaPercentagePoints: comparable ? Number(((rateFromCounts(current) - rateFromCounts(previous)) * 100).toFixed(4)) : null,
    countChanges,
    governanceBenefit: "UNKNOWN"
  };
}
