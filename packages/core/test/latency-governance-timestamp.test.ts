import { describe, expect, it } from "vitest";
import { resolveProductionLatencyCaptureDecision } from "../src/latency/index.js";
import { handleUpsertPolicyRule } from "../src/graph-mutations/handlers-governance.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store/in-memory.js";
import type { MetricSnapshot } from "../src/metric-snapshots.js";
import type { PolicyBundleRecord } from "../src/policy-authoring.js";
import type { GraphMutationInput } from "../src/types.js";

describe("Latency and governance timestamp ordering across timezone offsets", () => {
  const workspaceId = "00000000-0000-4000-8000-000000000001";
  const actorId = "00000000-0000-4000-8000-000000000002";
  const projectId = "00000000-0000-4000-8000-000000000003";

  it("resolveProductionLatencyCaptureDecision picks the true latest metric snapshot across timezone offsets", () => {
    // Snapshot A: 12:00:00 UTC, written as 15:00:00+03:00 (value = 100, within budget)
    // Snapshot B: 13:00:00 UTC, written as 13:00:00Z (value = 2000, EXCEEDS budget, recorded LATER than A)
    const snapshotA: MetricSnapshot = {
      id: "00000000-0000-4000-8000-000000000100",
      workspaceId,
      metricKey: "lifecycle.entry.rows",
      dims: { registryId: "table:bench_latency_spans" },
      value: 100,
      window: "day",
      source: "bench",
      recordedAt: "2026-06-12T15:00:00+03:00"
    };

    const snapshotB: MetricSnapshot = {
      id: "00000000-0000-4000-8000-000000000101",
      workspaceId,
      metricKey: "lifecycle.entry.rows",
      dims: { registryId: "table:bench_latency_spans" },
      value: 2000,
      window: "day",
      source: "bench",
      recordedAt: "2026-06-12T13:00:00Z"
    };

    const dataset = {
      metricSnapshots: [snapshotA, snapshotB],
      benchLatencySpans: []
    };

    const decision = resolveProductionLatencyCaptureDecision({
      dataset,
      workspaceId,
      durableRuntime: true,
      env: { SERAI_LATENCY_BUDGET_ROWS: "1334", SERAI_BENCH_TRACE: "1" }
    });

    // Since Snapshot B (value 2000) is the latest instant, budget must be stopped.
    // If Snapshot A (value 100) is erroneously picked as latest via localeCompare, tier would be "full".
    expect(decision?.tier).toBe("stopped");
  });

  it("handleUpsertPolicyRule selects the latest draft policy bundle across timezone offsets", () => {
    const dataset = createEmptyDataset();

    // Draft bundle A: 12:00:00 UTC ("15:00:00+03:00"), older
    const bundleA: PolicyBundleRecord = {
      id: "00000000-0000-4000-8000-000000000201",
      workspaceId,
      scope: "global",
      bundleKey: "bundle-a",
      namespace: "Vegrun",
      name: "Draft Bundle A",
      status: "draft",
      version: "1.0.0",
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T15:00:00+03:00"
    };

    // Draft bundle B: 13:00:00 UTC ("13:00:00Z"), newer
    const bundleB: PolicyBundleRecord = {
      id: "00000000-0000-4000-8000-000000000202",
      workspaceId,
      scope: "global",
      bundleKey: "bundle-b",
      namespace: "Vegrun",
      name: "Draft Bundle B",
      status: "draft",
      version: "1.0.0",
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T13:00:00Z"
    };

    dataset.policyBundles = [bundleA, bundleB];
    const store = new InMemoryHubStore(dataset);

    const input: GraphMutationInput = {
      mutationType: "upsert_policy_rule",
      workspaceId,
      projectId,
      actorId,
      params: {
        name: "test rule",
        policyText: 'permit(principal, action == Vegrun::Action::"read", resource);',
        effect: "permit",
        resourceKind: "*",
        actionFamily: "*"
      }
    };
    const scope = { workspaceId, projectId, actorId, dataset: store.snapshot() };

    const outcome = handleUpsertPolicyRule(store, input, scope);

    // Must attach to bundleB (the latest draft bundle)
    expect(outcome.receipt.metadata?.policyBundleId).toBe(bundleB.id);
  });
});
