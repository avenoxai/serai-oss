import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SupabaseHubStore,
  createBufferingLatencyTracer,
  createDemoDataset,
  hydrationSectionsForCliCommand,
  runWithLatencyTracer
} from "@serai/core";
import type { LatencySpanRecord } from "@serai/core";
import { collectContextMetrics } from "../../../src/system-eval/perf/collectors/context.js";
import { collectPerfEvidence } from "../../../src/system-eval/perf/collectors/index.js";
import { createPerfCapture } from "../../../src/system-eval/perf/capture.js";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import { readPerfGoal } from "../../../src/system-eval/perf/goal.js";
import {
  PERF_RUNTIME_EVIDENCE_PROFILES,
  PERF_WEB_METRIC_KEY,
  perfProfileRequiresRuntimeEvidence,
  type PerfCapture,
  type PerfGoal
} from "../../../src/system-eval/perf/types.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const v2Path = fileURLToPath(new URL("../../../goals/serai-perf.v2.json", import.meta.url));
const HYDRATION_READS = "context.mcp.hydration_reads";
const HYDRATION_READS_STRUCTURAL = "context.mcp.hydration_reads_structural";

// Use the real PostgREST builders with an in-memory HTTP transport. Record requests when
// dispatched, not when constructed: scoped RPC reads discard an unawaited base table builder.
// This exercises RPC projection/filter/abort chaining without network or core-internal mocks.
function makeReadRecorder() {
  const reads: string[] = [];
  const client = createClient("http://127.0.0.1:1", ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const name = url.pathname.split("/").at(-1)!;
        reads.push(url.pathname.includes("/rpc/") ? `rpc:${name}` : name);
        const data = name === "workspaces" ? [{ id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }] : [];
        return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
      }
    }
  });
  return { client, reads };
}

function freshSupabaseStore(client: SupabaseClient): SupabaseHubStore {
  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client
  });
}

describe("SupabaseHubStore real per-trace read counter", () => {
  it("dispatches a projected RPC once and leaves an unawaited table builder unread", async () => {
    const { client, reads } = makeReadRecorder();
    client.from("retrieval_receipts").select("id,created_at");
    expect(reads).toEqual([]);
    const result = await client.rpc("read_retrieval_receipt_window", { p_workspace_id: "ws_demo", p_limit: 5 }, { get: true })
      .select("id,created_at").order("created_at", { ascending: false }).order("id", { ascending: false })
      .limit(5).abortSignal(new AbortController().signal);
    expect(result.error).toBeNull();
    expect(result.data).toEqual([]);
    expect(reads).toEqual(["rpc:read_retrieval_receipt_window"]);
  });

  it("increments the counter exactly once per physical .from()/.select() read", async () => {
    const { client } = makeReadRecorder();
    const store = freshSupabaseStore(client);
    expect(store.readCount).toBe(0);

    // resolveScope issues one workspaces read (ws_demo has no project ref here).
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["workspace"] });
    expect(store.readCount).toBeGreaterThanOrEqual(1);

    const afterFirst = store.readCount;
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["workspace"] });
    // A second identical refresh issues at least one more physical read (scope re-resolve +
    // workspace section), so the counter strictly grows — it is not a constant proxy.
    expect(store.readCount).toBeGreaterThan(afterFirst);
  });

  it("drains the counter back to zero", async () => {
    const { client } = makeReadRecorder();
    const store = freshSupabaseStore(client);
    await store.refresh({ workspaceId: "ws_demo" }, { sections: ["workspace"] });
    const drained = store.drainStoreReadCount();
    expect(drained).toBeGreaterThanOrEqual(1);
    expect(store.readCount).toBe(0);
  });

  it("counts every physical read without emitting a durable span per read", async () => {
    const { client, reads } = makeReadRecorder();
    const store = freshSupabaseStore(client);
    const tracer = createBufferingLatencyTracer({
      workspaceId: "00000000-0000-0000-0000-000000000001",
      surface: "mcp",
      unitKind: "request",
      unitName: "mcp.hub_session_start"
    });

    await runWithLatencyTracer(tracer, () =>
      store.refresh({ workspaceId: "ws_demo" }, { sections: hydrationSectionsForCliCommand("context") })
    );

    const spans = tracer.drain();
    const storeSpans = spans.filter((span: LatencySpanRecord) => span.unitKind === "store");

    // The real fan-out: every physical read is counted and matches the fake client's recorded
    // dispatched HTTP requests — no source-string heuristic involved. This is the guard that
    // keeps `hydration_reads` a LIVE measurement rather than the old structural 1-or-2 proxy.
    expect(store.readCount).toBe(reads.length);
    expect(reads).toContain("rpc:read_retrieval_receipt_window");
    expect(reads).not.toContain("retrieval_receipts");

    // Reads deliberately emit NO `store`-kind span. Each one used to become a durable
    // `bench_latency_spans` row inside a sampled request root, which made per-read tracing the
    // largest row-growth source in the database. The counter above is the live signal; the
    // request-level `store.hydrate` / `store.flush` spans carry a request's store cost.
    expect(storeSpans).toEqual([]);
  });
});

describe("context collector consumes the LIVE measured read count for hydration_reads", () => {
  it("reports the real per-trace read count, not the 1-or-2 structural proxy", async () => {
    const { client } = makeReadRecorder();
    const store = freshSupabaseStore(client);
    const tracer = createBufferingLatencyTracer({
      workspaceId: "00000000-0000-0000-0000-000000000001",
      surface: "mcp",
      unitKind: "request",
      unitName: "mcp.hub_session_start"
    });

    // Run a real session-start-shaped context hydration against a fresh demo dataset.
    await runWithLatencyTracer(tracer, () =>
      store.refresh({ workspaceId: "ws_demo" }, { sections: hydrationSectionsForCliCommand("context") })
    );
    const measuredReadCount = store.drainStoreReadCount();

    // The exact fan-out is intentionally not pinned: selected hydration tables evolve, and
    // environment-specific providers may issue additional reads. The contract is that this
    // value comes from the live store counter and is materially richer than the structural
    // 1-or-2 fallback below.

    expect(measuredReadCount).toBeGreaterThan(2);

    const measured = collectContextMetrics(repoRoot, { measuredReadCount });
    const structuralOnly = collectContextMetrics(repoRoot);

    const measuredPrimary = measured.metrics["context.mcp.hydration_reads"] ?? -1;
    const measuredStructural = measured.metrics["context.mcp.hydration_reads_structural"] ?? -1;
    const fallbackPrimary = structuralOnly.metrics["context.mcp.hydration_reads"] ?? -1;
    const fallbackStructural = structuralOnly.metrics["context.mcp.hydration_reads_structural"] ?? -1;

    // PRIMARY metric now reflects the live count...
    expect(measuredPrimary).toBe(measuredReadCount);
    // ...while the demoted structural smoke signal still returns the old 1-or-2 estimate,
    // proving the proxy was replaced rather than merely renamed.
    expect(measuredStructural).toBeLessThanOrEqual(2);
    expect(measuredPrimary).toBeGreaterThan(measuredStructural);

    // Without a captured trace, the collector falls back to the structural estimate so the
    // repo-root structural sweep stays self-contained (collectPerfEvidence path).
    expect(fallbackPrimary).toBe(fallbackStructural);
    expect(fallbackPrimary).toBeLessThanOrEqual(2);
  });
});


/**
 * The live v2 goal minus the certified web metric, which needs a real Next.js build and a
 * trusted certification context (certification.test.ts owns that path).
 */
function collectorGoal(): PerfGoal {
  const v2 = readPerfGoal(v2Path);
  return { ...v2, metrics: v2.metrics.filter((metric) => metric.key !== PERF_WEB_METRIC_KEY) };
}

/** l2_delta_success_pp is a periodic truth-run floor, injected rather than collected. */
const injectedTruthFloor = { floors: { l2_delta_success_pp: 8 }, signals: { l2_delta_success_pp: 8 } };

/** One real capture per profile/trace combination; variants are cloned from it. */
const captureCache = new Map<string, PerfCapture>();
function liveCapture(goal: PerfGoal, profile: string, measuredReadCount?: number): PerfCapture {
  const key = `${profile}:${measuredReadCount ?? "none"}`;
  let cached = captureCache.get(key);
  if (!cached) {
    cached = createPerfCapture({
      goal,
      ref: "captured",
      profile,
      root: repoRoot,
      quality: injectedTruthFloor,
      ...(measuredReadCount === undefined ? {} : { measuredReadCount })
    });
    captureCache.set(key, cached);
  }
  return structuredClone(cached);
}

async function tracedReadCount(): Promise<number> {
  const { client } = makeReadRecorder();
  const store = freshSupabaseStore(client);
  const tracer = createBufferingLatencyTracer({
    workspaceId: "00000000-0000-0000-0000-000000000001",
    surface: "mcp",
    unitKind: "request",
    unitName: "mcp.hub_session_start"
  });
  await runWithLatencyTracer(tracer, () =>
    store.refresh({ workspaceId: "ws_demo" }, { sections: hydrationSectionsForCliCommand("context") })
  );
  return store.drainStoreReadCount();
}

describe("capture path threads the live read count, or fails (W-36-4)", () => {
  it.each([
    ["fast", false],
    ["standard", true],
    ["truth", true]
  ] as const)("profile %s requires runtime evidence: %s", (profile, required) => {
    expect(perfProfileRequiresRuntimeEvidence(profile)).toBe(required);
    expect(PERF_RUNTIME_EVIDENCE_PROFILES.includes(profile as never)).toBe(required);
  });

  it("forwards measuredReadCount from collectPerfEvidence to the context collector", () => {
    const evidence = collectPerfEvidence(repoRoot, { measuredReadCount: 17 });
    expect(evidence.metrics[HYDRATION_READS]).toBe(17);
    expect(evidence.metricProvenance[HYDRATION_READS]).toBe("measured");
    // The demoted structural twin is unaffected and still reports the 1-or-2 estimate.
    expect(evidence.metrics[HYDRATION_READS_STRUCTURAL]).toBeLessThanOrEqual(2);
  });

  it("omits the primary metric entirely when a runtime-evidence profile has no trace", () => {
    const evidence = collectPerfEvidence(repoRoot, { requireMeasuredRuntimeEvidence: true });
    expect(evidence.metrics).not.toHaveProperty(HYDRATION_READS);
    expect(evidence.metricProvenance).not.toHaveProperty(HYDRATION_READS);
    expect(evidence.metrics[HYDRATION_READS_STRUCTURAL]).toBeLessThanOrEqual(2);
    expect(evidence.collectors.context?.reason).toBe(
      "hydration_reads omitted: profile requires a live trace and none was supplied"
    );
  });

  it("reports the traced number in a capture built with a live trace", async () => {
    const measuredReadCount = await tracedReadCount();
    expect(measuredReadCount).toBeGreaterThan(2);

    const capture = liveCapture(collectorGoal(), "truth", measuredReadCount);
    expect(capture.metrics[HYDRATION_READS]).toBe(measuredReadCount);
    expect(capture.metricProvenance?.[HYDRATION_READS]).toBe("measured");
    expect(capture.metrics[HYDRATION_READS_STRUCTURAL]).toBeLessThanOrEqual(2);
  });

  it("leaves the primary key absent in a truth capture with no trace, and that comparison is INVALID", () => {
    const goal = collectorGoal();
    const capture = liveCapture(goal, "truth");
    expect(capture.metrics).not.toHaveProperty(HYDRATION_READS);
    expect(capture.metrics[HYDRATION_READS_STRUCTURAL]).toBeLessThanOrEqual(2);

    const verdict = comparePerfCaptures(goal, capture, liveCapture(goal, "truth"));
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toEqual(expect.arrayContaining([
      { path: `baseline.metrics.${HYDRATION_READS}`, reason: "required metric missing; capture a traced baseline with --profile truth --measurements <path> containing measuredReadCount from a live hydration trace" },
      { path: `candidate.metrics.${HYDRATION_READS}`, reason: "required metric missing; capture a traced candidate with --profile truth --measurements <path> containing measuredReadCount from a live hydration trace" }
    ]));
  });

  it("makes the same capture pair valid once a traced count is supplied", async () => {
    const goal = collectorGoal();
    const measuredReadCount = await tracedReadCount();
    const baseline = liveCapture(goal, "truth", measuredReadCount);
    const candidate = liveCapture(goal, "truth", measuredReadCount);
    // A genuine improvement on the traced count, not a re-labelled heuristic.
    candidate.ref = "candidate";
    candidate.metrics[HYDRATION_READS] = measuredReadCount - 1;

    const verdict = comparePerfCaptures(goal, baseline, candidate);
    expect(verdict.missingEvidence).toEqual([]);
    expect(verdict.evidenceComplete).toBe(true);
    expect(verdict.outcome).toBe("IMPROVEMENT");
  });
});
