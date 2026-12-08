import type {
  BenchTraceRecord,
  RetrievalUsageRecord,
  SkillUsageRecord,
  ToolCallReceipt
} from "@serai/core";
import type { BenchSessionBundle } from "./l1.js";

/**
 * The missing seam between a runtime store and `computeL1Metrics`: nothing in
 * production assembled a {traces, retrievalUsage, skillUsage, receipts} bundle for one
 * session, so the L1 replay metrics were correct-but-unreachable. `buildSessionBundle`
 * groups a session's traces by the host-stamped `sessionRef` (collector option) and
 * scopes usage/skill/receipt records to that session's time window.
 *
 * Window scoping note: usage/skill/receipt records carry no sessionRef, so they are
 * filtered to the session's trace span (widened to any explicit bounds). This is the
 * same v1 limitation L2 token accounting accepts — concurrent sessions inside one
 * window can pollute each other; in dogfood scopes sessions are time-separated. When no
 * trace matches the sessionRef and no explicit since/until is given there is no span at
 * all, so the bundle is empty rather than absorbing every record in scope.
 */
export interface BenchSessionTraceQuery {
  workspaceId: string;
  projectId?: string;
  sessionRef?: string;
  since?: string;
  limit?: number;
}

export interface BenchSessionSource {
  listBenchTraces(query: BenchSessionTraceQuery): Promise<BenchTraceRecord[]>;
  /** All retrieval-usage records in scope; buildSessionBundle filters to the window. */
  retrievalUsage(): RetrievalUsageRecord[];
  /** All skill-usage records in scope. */
  skillUsage(): SkillUsageRecord[];
  /** All tool-call receipts in scope. */
  receipts(): ToolCallReceipt[];
}

export interface BuildSessionBundleQuery {
  workspaceId: string;
  projectId?: string;
  sessionRef: string;
  /** Outer window bounds; when omitted the window is the session's own trace span. */
  since?: string;
  until?: string;
}

function ms(value: string | undefined): number {
  return value ? Date.parse(value) : Number.NaN;
}

function within(at: string | undefined, startMs: number, endMs: number): boolean {
  const time = ms(at);
  return Number.isFinite(time) && time >= startMs && time <= endMs;
}

export async function buildSessionBundle(
  source: BenchSessionSource,
  query: BuildSessionBundleQuery
): Promise<BenchSessionBundle> {
  const traces = (
    await source.listBenchTraces({
      workspaceId: query.workspaceId,
      projectId: query.projectId,
      sessionRef: query.sessionRef,
      since: query.since
    })
  ).filter((trace) => trace.sessionRef === query.sessionRef);

  const traceTimes = traces.map((trace) => ms(trace.at)).filter((value) => Number.isFinite(value));

  // A session with no matching traces and no explicit bounds has no span to scope
  // against. Falling through would set startMs=-Infinity and endMs=+Infinity — an open
  // window that admits every finite-timestamped usage/skill/receipt record in scope into
  // a bundle for a session that produced no traces. Return an empty bundle instead.
  // (Explicit since/until are still honored even when no trace matched — they keep one
  // bound finite below, so the dangerous double-Infinity window only arises here.)
  if (traceTimes.length === 0 && !query.since && !query.until) {
    return { sessionRef: query.sessionRef, traces, retrievalUsage: [], skillUsage: [], receipts: [] };
  }

  const startMs = query.since ? ms(query.since) : traceTimes.length ? Math.min(...traceTimes) : Number.NEGATIVE_INFINITY;
  const endMs = query.until ? ms(query.until) : traceTimes.length ? Math.max(...traceTimes) : Number.POSITIVE_INFINITY;

  return {
    sessionRef: query.sessionRef,
    traces,
    retrievalUsage: source.retrievalUsage().filter((record) => within(record.lastUsedAt, startMs, endMs)),
    skillUsage: source.skillUsage().filter((record) => within(record.lastUsedAt, startMs, endMs)),
    receipts: source.receipts().filter((record) => within(record.completedAt ?? record.startedAt, startMs, endMs))
  };
}
