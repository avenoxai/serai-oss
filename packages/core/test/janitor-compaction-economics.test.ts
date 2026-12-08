import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { planJanitorOnStore, runJanitorOnStore, type JanitorStore, type RunJanitorDatabaseStepInput } from "../src/janitor.js";
import { BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES, BENCH_COMPACTION_PREVIEW_MAX_SPANS } from "../src/data-lifecycle/compaction-economics.js";
import { compactionEconomicsSpan, highCardinalityCompactionFixture } from "./fixtures/bench-compaction-economics.js";

const NOW = "2026-10-09T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const SYSTEM_INPUT = { authority: { kind: "system-maintenance" as const, authorityId: `system-maintenance:${SCOPE.actorId}` },
  trustedSystemMaintenanceActorId: SCOPE.actorId };

function sqlStore(spans: ReturnType<typeof highCardinalityCompactionFixture>) {
  const dataset = createDemoDataset();
  dataset.benchLatencySpans = spans;
  const calls: RunJanitorDatabaseStepInput[] = [];
  const store = Object.assign(new InMemoryHubStore(dataset), {
    // An injected backend RPC seam, with real store authorization and receipts.
    async runJanitorRpc(input: RunJanitorDatabaseStepInput): Promise<number | Record<string, number | string | boolean>> {
      calls.push(input);
      return input.dryRun
        ? { eligible_rows: spans.length, blocked_rows: 0, rollup_groups: 2, coverage_hash: "a".repeat(64) }
        : input.step === "bench" ? { bench_latency_spans: spans.length } : 1;
    }
  });
  Object.defineProperty(store, "capabilities", { value: { ...store.capabilities, backendKind: "supabase" } });
  return { store: store satisfies JanitorStore, calls };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
afterEach(() => vi.useRealTimers());

describe("janitor compaction economics integration", () => {
  const refusedWindows = [
    { name: "byte-growing cohort", refusal: "compaction-payload-not-reducing", spans: () =>
      highCardinalityCompactionFixture(1) },
    { name: "span-budget overflow", refusal: "compaction-preview-unavailable", spans: () =>
      Array.from({ length: BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1 }, (_, index) => compactionEconomicsSpan(index + 1)) },
    { name: "payload-budget overflow", refusal: "compaction-preview-unavailable", spans: () =>
      [compactionEconomicsSpan(1, { metadata: { detail: "x".repeat(BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES + 1) } })] }
  ];

  for (const dryRun of [true, false]) {
    it.each(refusedWindows)(`refuses $name in the direct runner (dryRun=${dryRun}) before any bench RPC`, async ({ refusal, spans }) => {
      const { store, calls } = sqlStore(spans());
      const options = { workspaceId: SCOPE.workspaceId, actorId: SCOPE.actorId, ...SYSTEM_INPUT, now: NOW, benchPurge: "coverage-gated" as const };
      const { plan } = await planJanitorOnStore(store, { ...options, idempotencyKey: `refused-window-${refusal}-${dryRun}` });
      expect(plan.items.find(item => item.operation === "compact-raw-bench")!.metadata?.compactionPlanningVeto).toBe(refusal);
      expect(calls.filter(call => call.step === "bench")).toEqual([]);
      calls.length = 0;
      const result = await runJanitorOnStore(store, { ...options, dryRun });
      expect(result.steps.find(step => step.step === "bench")).toMatchObject({
        status: "skipped", reason: refusal, result: { skipped: refusal }
      });
      expect(calls.filter(call => call.step === "bench")).toEqual([]);
      // The veto is per step; unrelated maintenance still receives its planning call.
      expect(calls.filter(call => call.dryRun).map(call => call.step)).toEqual(["policy", "events", "enrollments"]);
    });
  }

  it("freezes row and byte economics into a real plan without changing the operator's blocked posture", async () => {
    const dataset = createDemoDataset();
    dataset.benchLatencySpans = highCardinalityCompactionFixture(1).map((span) => ({ ...span,
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }));
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(dataset.benchLatencySpans);
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "compaction-cost-evidence" });
    const item = plan.items.find((candidate) => candidate.operation === "compact-raw-bench")!;
    expect(item.applyEnabled).toBe(false);
    expect(item.metadata?.compactionEconomics).toMatchObject({
      status: "available", inputRows: 17, netRowDelta: -1, verdict: "payload-growth",
      payloadNonReducingCohorts: 1, hostedByteEnforcement: "unverified", physicalReclaimedBytes: null,
      warning: expect.stringContaining("hosted SQL enforces rows only")
    });
    expect(item.metadata?.compactionPlanningVeto).toBe("compaction-payload-not-reducing");
    expect(item.blockedCandidateIds).toEqual(item.candidateIds);
    expect(store.snapshot().benchLatencySpans).toEqual(before);
  });

  it("vetoes the whole frozen candidate set when dense savings hide a byte-growing cohort", async () => {
    const dataset = createDemoDataset();
    const thin = highCardinalityCompactionFixture(1).map((span) => ({ ...span,
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }));
    const dense = Array.from({ length: 1_000 }, (_, index) => compactionEconomicsSpan(index + 101, {
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, surface: "claude-code", metadata: { detail: "x".repeat(128) }
    }));
    dataset.benchLatencySpans = [...thin, ...dense];
    const store = new InMemoryHubStore(dataset);
    const input = { ...SCOPE, now: NOW, benchPurge: "coverage-gated" as const, idempotencyKey: "compaction-mixed-veto" };
    const { plan } = await planJanitorOnStore(store, input);
    const item = plan.items.find((candidate) => candidate.operation === "compact-raw-bench")!;
    expect(item).toMatchObject({ applyEnabled: false, metadata: {
      result: { skipped: "backend-has-no-sql" },
      applyBlock: "compaction-payload-not-reducing", compactionPlanningVeto: "compaction-payload-not-reducing",
      compactionEconomics: { status: "available", payloadNonReducingCohorts: 1, hostedByteEnforcement: "unverified" }
    } });
    expect((item.metadata?.compactionEconomics as { netPayloadByteDelta: number }).netPayloadByteDelta).toBeLessThan(0);
    expect(item.candidateIds).toHaveLength(thin.length + dense.length);
    expect(item.blockedCandidateIds).toEqual(item.candidateIds);
    expect(store.snapshot().benchLatencySpans).toHaveLength(thin.length + dense.length);
    // An idempotent replay retains the reviewed refusal and entire frozen set as the input grows.
    store.snapshot().benchLatencySpans.push(compactionEconomicsSpan(2_000, {
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId
    }));
    const replay = await planJanitorOnStore(store, input);
    expect(replay.existing).toBe(true);
    expect(replay.plan).toEqual(plan);
  });

  it("leaves a dense beneficial preview behind the existing runtime authority fence", async () => {
    const dataset = createDemoDataset();
    dataset.benchLatencySpans = Array.from({ length: 1_000 }, (_, index) => compactionEconomicsSpan(index + 1, {
      workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId
    }));
    const store = new InMemoryHubStore(dataset);
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW,
      benchPurge: "coverage-gated", idempotencyKey: "compaction-dense-authority" });
    const item = plan.items.find((candidate) => candidate.operation === "compact-raw-bench")!;
    expect(item.metadata?.compactionPlanningVeto).toBeUndefined();
    expect(item.metadata?.compactionEconomics).toMatchObject({
      status: "available", payloadNonReducingCohorts: 0, hostedByteEnforcement: "unverified"
    });
    expect(item.metadata?.result).toEqual({ skipped: "backend-has-no-sql" });
    expect(item.applyEnabled).toBe(false);
  });

  it("refuses an oversized cohort window explicitly instead of freezing a successful empty compaction", async () => {
    const dataset = createDemoDataset();
    dataset.benchLatencySpans = Array.from({ length: BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1 }, (_, index) =>
      compactionEconomicsSpan(index + 1, { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }));
    const store = new InMemoryHubStore(dataset);
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, benchPurge: "coverage-gated", idempotencyKey: "compaction-window-refused" });
    const item = plan.items.find((candidate) => candidate.operation === "compact-raw-bench")!;
    expect(item).toMatchObject({ applyEnabled: false, estimateStatus: "unavailable", estimatedBytes: null,
      metadata: { applyBlock: "compaction-preview-unavailable", compactionEconomics: {
        status: "unavailable", reason: "span-limit", inputRows: BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1
      } } });
    expect(plan.totals.refusedItems).toEqual(expect.arrayContaining([expect.objectContaining({
      itemId: item.id, reason: "compaction-preview-unavailable"
    })]));
    expect(store.snapshot().benchLatencySpans).toHaveLength(BENCH_COMPACTION_PREVIEW_MAX_SPANS + 1);
  });
});
