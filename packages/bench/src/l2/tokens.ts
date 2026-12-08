import type { BenchTraceRecord } from "@serai/core";
import type { L2ArmId, L2CacheAttribution } from "./types.js";

export interface L2TokenTraceStore {
  listBenchTraces(query: {
    workspaceId: string;
    projectId?: string;
    sessionRef?: string;
    decisionKind?: "retrieval.rank" | "frame.compile" | "hints.skills" | "hints.tools" | "hook.decision" | "context.output";
    since?: string;
    limit?: number;
  }): Promise<BenchTraceRecord[]>;
}

export interface L2TokenAccountingInput {
  store: L2TokenTraceStore;
  arm: L2ArmId;
  workspaceId: string;
  projectId?: string;
  sessionRef?: string;
  since: string;
  until: string;
}

export interface L2TokenAccountingResult {
  /** Payload content hashes seen for the FIRST time inside the measurement window. */
  ktokInjectedFirstSeen?: number;
  /** Payload content hashes that REPEATED inside the measurement window. */
  ktokInjectedRepeated?: number;
  /**
   * Derived alias of `ktokInjectedFirstSeen`, byte-identical.
   *
   * Kept so the frozen U arithmetic (`1.0 x uncached + 0.1 x cached`, `L2_U_WEIGHTS`) and
   * every downstream reader are unchanged by the rename. "uncached" is the historical
   * spelling of "first-seen"; it never meant a provider cache miss.
   */
  ktokInjectedUncached?: number;
  /**
   * Derived alias of `ktokInjectedRepeated`, byte-identical.
   *
   * "cached" is the historical spelling of "repeated". This module reads no provider
   * cache-read signal, so a value here is a repetition proxy — see `cacheAttribution`.
   */
  ktokInjectedCached?: number;
  /**
   * Honesty label on the split above. Always `repetition-proxy` today: the classification
   * is by content-hash repetition, never by observed provider cache reads. `unknown` when
   * nothing was priced at all.
   */
  cacheAttribution: L2CacheAttribution;
  tokenGap: boolean;
  /**
   * How the U denominator was priced, so honesty is auditable per cell/run:
   * - "delivered": from `context.output` traces (the exact serialized payload the
   *   agent received — agent-neutral across wide bootstrap and narrow pull).
   * - "estimate": fallback from `frame.compile`/`retrieval.rank` estimates (a session
   *   captured before context.output landed, or a path that emits no output trace).
   * - "none": no priced traces at all → tokenGap.
   */
  tokenSource: "delivered" | "estimate" | "none";
  traceRefs: string[];
  /**
   * Present when delivered `context.output` traces can separate the runner's
   * session-start bootstrap from later agent-initiated context pulls.
   */
  deliveredBreakdown?: {
    bootstrap: L2DeliveredTokenBucket;
    postBootstrap: L2DeliveredTokenBucket;
    /** First-seen/repeated classification for each bootstrap output, in trace order. */
    bootstrapRepetitionDisposition: Array<"first-seen" | "repeated">;
    /** Derived alias of `bootstrapRepetitionDisposition`, element-for-element. */
    bootstrapCacheDisposition: Array<"uncached" | "cached">;
  };
}

export interface L2DeliveredTokenBucket {
  ktokInjectedFirstSeen?: number;
  ktokInjectedRepeated?: number;
  /** Derived alias of `ktokInjectedFirstSeen`. */
  ktokInjectedUncached?: number;
  /** Derived alias of `ktokInjectedRepeated`. */
  ktokInjectedCached?: number;
  outputCount: number;
  complete: boolean;
  traceRefs: string[];
}

/**
 * Attach the historical `uncached`/`cached` spellings to a first-seen/repeated split.
 *
 * The aliases carry the SAME numbers, so renaming the classification cannot move U by a
 * single token. They exist only so downstream readers (the orchestrator cell join, the
 * contrast, the frozen U equation) keep working unchanged.
 */
function withRepetitionAliases(split: { firstSeen?: number; repeated?: number }): {
  ktokInjectedFirstSeen?: number;
  ktokInjectedRepeated?: number;
  ktokInjectedUncached?: number;
  ktokInjectedCached?: number;
} {
  return {
    ktokInjectedFirstSeen: split.firstSeen,
    ktokInjectedRepeated: split.repeated,
    ktokInjectedUncached: split.firstSeen,
    ktokInjectedCached: split.repeated
  };
}

function inWindow(trace: BenchTraceRecord, since: string, until: string): boolean {
  return trace.at >= since && trace.at <= until;
}

function tokenK(tokens: number): number {
  return tokens / 1000;
}

const TRANSIENT_STORE_ERROR = /TimeoutError|store_hydration_failed|fetch failed|ECONNRESET|ETIMEDOUT/i;
const TRACE_SELECT_ATTEMPTS = 3;
const TRACE_SELECT_BACKOFF_MS = 500;

/**
 * Token accounting is the diagnostic U denominator, never the primary score. A
 * transient Supabase blip on this per-cell select must not discard the whole
 * run's agent spend (live-hit 2026-07-18: one 60s bench_traces timeout killed a
 * 240-cell sweep ~19 minutes in). Retry through the transient class, then
 * degrade to the existing tokenGap path; non-transient errors still throw.
 */
async function listTracesWithTransientRetry(
  input: L2TokenAccountingInput,
  sleep: (ms: number) => Promise<void>
): Promise<BenchTraceRecord[] | undefined> {
  let lastError: unknown;
  for (let attempt = 0; attempt < TRACE_SELECT_ATTEMPTS; attempt += 1) {
    try {
      return await input.store.listBenchTraces({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        sessionRef: input.sessionRef,
        since: input.since,
        limit: 10_000
      });
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!TRANSIENT_STORE_ERROR.test(message)) throw error;
      if (attempt < TRACE_SELECT_ATTEMPTS - 1) await sleep(TRACE_SELECT_BACKOFF_MS * (attempt + 1));
    }
  }
  void lastError;
  return undefined;
}

export async function computeL2TokenAccounting(
  input: L2TokenAccountingInput,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
): Promise<L2TokenAccountingResult> {
  if (input.arm === "hub-off") {
    // No hub content is injected at all, so the split is trivially 0/0 — but it is still
    // this module's repetition classification, never an observed provider cache read.
    return {
      ...withRepetitionAliases({ firstSeen: 0, repeated: 0 }),
      cacheAttribution: "repetition-proxy",
      tokenGap: false,
      tokenSource: "delivered",
      traceRefs: []
    };
  }

  const fetched = await listTracesWithTransientRetry(input, sleep);
  if (fetched === undefined) return { tokenGap: true, tokenSource: "none", cacheAttribution: "unknown", traceRefs: [] };
  const traces = fetched.filter((trace) => inWindow(trace, input.since, input.until));

  if (traces.length === 0) return { tokenGap: true, tokenSource: "none", cacheAttribution: "unknown", traceRefs: [] };

  const traceRefs = traces.map((trace) => trace.id);
  const outputs = traces.filter((trace) => trace.payload.kind === "context.output");

  // Option B (token-accounting-coverage.md): when the delivered-payload trace exists,
  // price U on what the agent actually received. This is agent-neutral — a Codex wide
  // bootstrap and an Opus narrow pull both produce a context.output — and it must NOT
  // also sum the inner frame.compile/retrieval.rank estimates, or shared content would
  // double-count.
  //
  // The split is by exact delivered-payload hash: a hash seen before in this window is
  // REPEATED content. That is not a provider cache hit — no cache-read count is read
  // anywhere here — so the result is labelled `repetition-proxy` (W-37-6).
  if (outputs.length > 0) {
    let firstSeen = 0;
    let repeated = 0;
    let tokenGap = false;
    const seenOutputHashes = new Set<string>();
    const sortedOutputs = [...outputs].sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id));
    const bootstrap = { firstSeen: 0, repeated: 0, gap: false, traceRefs: [] as string[] };
    const postBootstrap = { firstSeen: 0, repeated: 0, gap: false, traceRefs: [] as string[] };
    const bootstrapRepetitionDisposition: Array<"first-seen" | "repeated"> = [];
    for (const trace of sortedOutputs) {
      if (trace.payload.kind !== "context.output") continue;
      const total = trace.payload.estimatedTokens?.total;
      const hash = trace.payload.outputHash;
      const isBootstrap = trace.payload.command === "session-start" || trace.payload.outputKind === "session-start";
      const bucket = isBootstrap ? bootstrap : postBootstrap;
      bucket.traceRefs.push(trace.id);
      if (typeof total !== "number" || !hash) {
        tokenGap = true;
        bucket.gap = true;
        continue;
      }
      if (seenOutputHashes.has(hash)) {
        repeated += total;
        bucket.repeated += total;
        if (isBootstrap) bootstrapRepetitionDisposition.push("repeated");
      }
      else {
        firstSeen += total;
        bucket.firstSeen += total;
        seenOutputHashes.add(hash);
        if (isBootstrap) bootstrapRepetitionDisposition.push("first-seen");
      }
    }
    return {
      ...withRepetitionAliases({
        firstSeen: tokenGap ? undefined : tokenK(firstSeen),
        repeated: tokenGap ? undefined : tokenK(repeated)
      }),
      cacheAttribution: "repetition-proxy",
      tokenGap,
      tokenSource: "delivered",
      traceRefs,
      deliveredBreakdown: {
        bootstrap: {
          ...withRepetitionAliases({
            firstSeen: bootstrap.gap ? undefined : tokenK(bootstrap.firstSeen),
            repeated: bootstrap.gap ? undefined : tokenK(bootstrap.repeated)
          }),
          outputCount: bootstrap.traceRefs.length,
          complete: !bootstrap.gap,
          traceRefs: bootstrap.traceRefs
        },
        postBootstrap: {
          ...withRepetitionAliases({
            firstSeen: postBootstrap.gap ? undefined : tokenK(postBootstrap.firstSeen),
            repeated: postBootstrap.gap ? undefined : tokenK(postBootstrap.repeated)
          }),
          outputCount: postBootstrap.traceRefs.length,
          complete: !postBootstrap.gap,
          traceRefs: postBootstrap.traceRefs
        },
        bootstrapRepetitionDisposition,
        // Derived alias: the orchestrator bootstrap join still reads this spelling.
        bootstrapCacheDisposition: bootstrapRepetitionDisposition.map(
          (disposition) => (disposition === "repeated" ? "cached" : "uncached")
        )
      }
    };
  }

  // Fallback: estimate from inner decision traces (sessions captured before
  // context.output, or surfaces not yet emitting it). Kept for backward compatibility;
  // tokenSource:"estimate" flags that this cell's U is priced on a heuristic, not bytes.
  let firstSeen = 0;
  let repeated = 0;
  let tokenGap = false;
  const seenFrameHashes = new Set<string>();

  for (const trace of traces) {
    if (trace.payload.kind === "frame.compile") {
      const total = trace.payload.estimatedTokens?.total;
      const hash = trace.payload.renderedFrameHash;
      if (typeof total !== "number" || !hash) {
        tokenGap = true;
        continue;
      }
      if (seenFrameHashes.has(hash)) repeated += total;
      else {
        firstSeen += total;
        seenFrameHashes.add(hash);
      }
    }
    if (trace.payload.kind === "retrieval.rank") {
      for (const candidate of trace.payload.candidates) {
        if (!candidate.selected) continue;
        if (typeof candidate.estimatedTokens !== "number") {
          tokenGap = true;
          continue;
        }
        firstSeen += candidate.estimatedTokens;
      }
    }
  }

  return {
    ...withRepetitionAliases({
      firstSeen: tokenGap ? undefined : tokenK(firstSeen),
      repeated: tokenGap ? undefined : tokenK(repeated)
    }),
    cacheAttribution: "repetition-proxy",
    tokenGap,
    tokenSource: "estimate",
    traceRefs
  };
}
