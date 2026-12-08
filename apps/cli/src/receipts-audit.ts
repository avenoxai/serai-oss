import {
  getDatasetHydrationDiagnostics,
  type HubDataset,
  type ToolCallReceipt,
  type UUID
} from "@serai/core";

const DEFAULT_RECEIPT_LIMIT = 50;
const RELATIVE_WHEN_RE = /^(\d+)([hdm])$/;
const ISO_WHEN_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const INVALID_WHEN_SUFFIX = "expected ISO-8601 timestamp or relative duration like 24h, 7d, or 90m.";

export interface ReceiptAuditFilters {
  actor?: string;
  receiptId?: string;
  since?: string;
  until?: string;
  tool?: string;
}

interface ReceiptAuditTargetLoader {
  ensureScopedReceiptLoadedById?(scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    receiptId: UUID;
  }): Promise<ToolCallReceipt | undefined>;
}

export interface ExactReceiptAuditTarget {
  receiptId: UUID;
  receipt?: ToolCallReceipt;
}

export interface ReceiptAuditEnvelope {
  receipts: ToolCallReceipt[];
  filters: ReceiptAuditFilters;
  windowBounded: boolean;
  humanLines?: string[];
}

export interface BuildReceiptAuditResultInput {
  argv: readonly string[];
  flags: Record<string, unknown>;
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  defaultReceipts: readonly ToolCallReceipt[];
  exactReceiptTarget?: ExactReceiptAuditTarget;
  now: Date;
  json: boolean;
}

function invalidWhen(value: string): Error {
  return new Error(`Invalid receipt time ${JSON.stringify(value)}: ${INVALID_WHEN_SUFFIX}`);
}

/** Parse an absolute or relative receipt boundary against an explicit clock. */
export function parseReceiptWhen(value: string, now: Date): number {
  const relative = RELATIVE_WHEN_RE.exec(value);
  if (relative) {
    const count = Number(relative[1]);
    const unitMs = relative[2] === "d"
      ? 24 * 60 * 60 * 1_000
      : relative[2] === "h"
        ? 60 * 60 * 1_000
        : 60 * 1_000;
    const parsed = now.getTime() - count * unitMs;
    if (Number.isSafeInteger(count) && Number.isFinite(parsed)) return parsed;
    throw invalidWhen(value);
  }

  if (ISO_WHEN_RE.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw invalidWhen(value);
}

function receiptTime(receipt: ToolCallReceipt): number {
  const parsed = Date.parse(receipt.completedAt ?? receipt.startedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function newestFirst(left: ToolCallReceipt, right: ToolCallReceipt): number {
  const byTime = receiptTime(right) - receiptTime(left);
  if (byTime !== 0) return byTime;
  return (right.sequence ?? 0) - (left.sequence ?? 0);
}

/** Apply all audit predicates before the existing newest-first result bound. */
export function filterReceiptAuditRows(
  receipts: readonly ToolCallReceipt[],
  filters: ReceiptAuditFilters,
  now: Date
): ToolCallReceipt[] {
  const since = filters.since === undefined ? undefined : parseReceiptWhen(filters.since, now);
  const until = filters.until === undefined ? undefined : parseReceiptWhen(filters.until, now);
  if (since !== undefined && until !== undefined && since > until) {
    throw new Error("Invalid receipt time window: --since must be earlier than or equal to --until.");
  }

  return receipts.filter((receipt) => {
    if (filters.actor !== undefined && receipt.actorId !== filters.actor) return false;
    if (filters.receiptId !== undefined && receipt.id !== filters.receiptId) return false;
    if (filters.tool !== undefined && !receipt.toolName.startsWith(filters.tool)) return false;
    const timestamp = receiptTime(receipt);
    if (since !== undefined && timestamp < since) return false;
    if (until !== undefined && timestamp > until) return false;
    return true;
  });
}

function flagWasProvided(argv: readonly string[], name: string): boolean {
  return argv.some((argument) => argument === `--${name}` || argument.startsWith(`--${name}=`));
}

function requestedLimit(argv: readonly string[], flagValue: unknown, available: number): number {
  if (!flagWasProvided(argv, "limit")) return Math.min(DEFAULT_RECEIPT_LIMIT, available);
  const parsed = Number(flagValue);
  if (!Number.isFinite(parsed)) return Math.min(DEFAULT_RECEIPT_LIMIT, available);
  return Math.min(available, Math.max(0, Math.trunc(parsed)));
}

function auditFilters(flags: Record<string, unknown>): ReceiptAuditFilters {
  return {
    ...(flags.actor !== undefined ? { actor: String(flags.actor) } : {}),
    ...(flags.receiptId !== undefined ? { receiptId: String(flags.receiptId).trim() } : {}),
    ...(flags.since !== undefined ? { since: String(flags.since) } : {}),
    ...(flags.until !== undefined ? { until: String(flags.until) } : {}),
    ...(flags.tool !== undefined ? { tool: String(flags.tool) } : {})
  };
}

/**
 * Hydrate an explicitly requested receipt by its durable id before applying audit filters.
 * Time/tool filters remain bounded snapshot projections; an id is different because the store
 * already exposes a scoped, index-backed exact lookup and operators use it to diagnose replay
 * conflicts that may be older than the ordinary receipt hydration window.
 */
export async function ensureReceiptAuditTargetLoaded(
  store: ReceiptAuditTargetLoader,
  flags: Record<string, unknown>,
  scope: { workspaceId: UUID; projectId?: UUID; actorId: UUID }
): Promise<ExactReceiptAuditTarget | undefined> {
  if (flags.receiptId === undefined) return undefined;
  const receiptId = String(flags.receiptId).trim();
  if (!receiptId) throw new Error("receipts --receiptId requires a non-empty receipt id.");
  if (typeof store.ensureScopedReceiptLoadedById !== "function") {
    throw new Error("Exact receipt lookup is unavailable on this store; refusing an unscoped snapshot fallback.");
  }
  const receipt = await store.ensureScopedReceiptLoadedById({ ...scope, receiptId });
  return { receiptId, ...(receipt ? { receipt } : {}) };
}

function hydrationWindowIsBounded(dataset: HubDataset): boolean {
  return getDatasetHydrationDiagnostics(dataset)?.tables.some((table) =>
    table.table === "tool_call_receipts" &&
    (table.status === "windowed" || (table.window !== undefined && table.returned >= table.window))
  ) ?? false;
}

function shortFragment(receipt: ToolCallReceipt): string {
  const metadata = receipt.metadata ?? {};
  const candidates = [
    receipt.safeSummary?.resultDigest,
    metadata.outcome,
    metadata.content,
    metadata.summary,
    metadata.reason,
    metadata.error,
    receipt.safeSummary?.decision,
    receipt.safeSummary?.argDigest
  ];
  const value = candidates.find((candidate) =>
    typeof candidate === "string" || typeof candidate === "number" || typeof candidate === "boolean"
  );
  if (value === undefined) return "-";
  const compact = String(value).replace(/\s+/g, " ").trim();
  return compact.length <= 96 ? compact : `${compact.slice(0, 95)}…`;
}

function receiptGroup(receipt: ToolCallReceipt): { key: string; label: string } | undefined {
  if (receipt.sessionId) return { key: `session:${receipt.sessionId}`, label: `session ${receipt.sessionId}` };
  const runId = receipt.metadata?.runId ?? receipt.metadata?.run_id ?? receipt.metadata?.sourceRunId;
  return typeof runId === "string" && runId.length > 0
    ? { key: `run:${runId}`, label: `run ${runId}` }
    : undefined;
}

export function renderReceiptAuditStory(
  receipts: readonly ToolCallReceipt[],
  options: { hydrationWindowed: boolean; matchingCount: number }
): string[] {
  const locallyBounded = options.matchingCount > receipts.length;
  const header = options.hydrationWindowed
    ? receipts.length === 0
      ? "Receipts audit story — no receipts matched in the hydrated window; older rows not loaded"
      : `Receipts audit story — showing newest ${receipts.length} receipts in the hydrated window; older rows not loaded`
    : locallyBounded
      ? `Receipts audit story — showing newest ${receipts.length} of ${options.matchingCount} matching receipts; older matches omitted by limit`
      : `Receipts audit story — ${receipts.length} receipt${receipts.length === 1 ? "" : "s"}`;
  if (receipts.length === 0) {
    return [header, "No receipts matched the requested filters."];
  }

  const lines = [header];
  const chronological = [...receipts].sort((left, right) => newestFirst(right, left));
  let previousGroupKey: string | null | undefined;
  let renderedReceipt = false;
  for (const receipt of chronological) {
    const group = receiptGroup(receipt);
    const groupKey = group?.key ?? null;
    if (groupKey !== previousGroupKey) {
      if (renderedReceipt) lines.push("");
      if (group) lines.push(`[${group.label}]`);
    }
    const timestamp = new Date(receiptTime(receipt)).toISOString();
    lines.push(`${group ? "  " : ""}${timestamp}  ${receipt.toolName}  ${receipt.riskLevel}  ${receipt.status}  ${shortFragment(receipt)}`);
    previousGroupKey = groupKey;
    renderedReceipt = true;
  }
  return lines;
}

/** Build the additive receipts envelope while preserving the existing no-filter row projection. */
export function buildReceiptAuditResult(input: BuildReceiptAuditResultInput): ReceiptAuditEnvelope {
  const filters = auditFilters(input.flags);
  const hasFilters = Object.keys(filters).length > 0;
  // V1 deliberately filters only the hydrated receipt snapshot; hydration diagnostics below
  // disclose when that snapshot hit its table window, so an empty/short story never implies all-time coverage.
  const scopedReceipts = input.exactReceiptTarget
    ? input.exactReceiptTarget.receipt
      ? [input.exactReceiptTarget.receipt]
      : []
    : input.dataset.receipts.filter((receipt) =>
        receipt.workspaceId === input.workspaceId &&
        (!input.projectId || !receipt.projectId || receipt.projectId === input.projectId)
      );
  const matching = hasFilters
    ? filterReceiptAuditRows(scopedReceipts, filters, input.now).sort(newestFirst)
    : scopedReceipts;
  const receipts = hasFilters
    ? matching.slice(0, requestedLimit(input.argv, input.flags.limit, matching.length))
    : [...input.defaultReceipts];
  const hydrationWindowed = hydrationWindowIsBounded(input.dataset);
  const matchingCount = hasFilters ? matching.length : scopedReceipts.length;
  const windowBounded = hydrationWindowed || matchingCount > receipts.length;

  return {
    receipts,
    filters,
    windowBounded,
    ...(!input.json
      ? { humanLines: renderReceiptAuditStory(receipts, { hydrationWindowed, matchingCount }) }
      : {})
  };
}
