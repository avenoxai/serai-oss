import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "@serai/core";
import { buildLifecyclePlan, type LifecyclePlan } from "@serai/core";
import { getLifecycleDashboard, type LifecycleDashboard } from "../lib/dao/dashboard";
import { LifecycleDashboardView, refusedPlanOnlyNote } from "../app/app/lifecycle/page-client";

function dashboard(): LifecycleDashboard {
  return {
    source: "demo",
    computedAt: "2026-07-24T00:00:00.000Z",
    status: "degraded",
    registry: {
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      durableTables: 123,
      localArtifacts: 14,
      coverageComplete: true
    },
    summary: {
      activeAlerts: 1,
      criticalAlerts: 0,
      dueRows: 12,
      blockedRows: 2,
      estimatedBytes: 4096,
      activeHolds: 1,
      plans: 1,
      executions: 0,
      coldManifests: 1,
      verifiedRestores: 1,
      failedColdOperations: 0,
      unboundDestructiveApplies: 1,
      mismatchedDestructiveApplies: 0
    },
    alerts: [{
      id: "expired-unapplied-plans",
      severity: "warning",
      title: "Lifecycle plans expired without apply",
      detail: "One plan expired.",
      source: "tool_call_receipts"
    }],
    alertTransitions: [],
    slos: [{
      id: "cold-drop-restore",
      label: "Cold partition drops have verified restore evidence",
      target: "100%",
      met: true,
      detail: "No gap."
    }],
    entryHealth: [],
    recentPlans: [],
    recentExecutions: [],
    activeHolds: [],
    coldManifests: [{
      id: "manifest_a",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      format: "serai-cold-evidence.v1",
      schemaVersion: "tool_call_receipts.v1",
      storageProvider: "supabase-storage",
      encryption: "provider-managed-at-rest",
      bucket: "serai-lifecycle-cold",
      objectPath: "safe/path.json",
      objectUri: "supabase://serai-lifecycle-cold/safe/path.json",
      rowCount: 100,
      bytes: 4096,
      minOccurredAt: "2025-01-01T00:00:00.000Z",
      maxOccurredAt: "2025-01-31T00:00:00.000Z",
      contentHash: "a".repeat(64),
      merkleRoot: "b".repeat(64),
      rowIdsHash: "c".repeat(64),
      manifestHash: "d".repeat(64),
      sourceReceiptIds: ["receipt_a"],
      status: "restore-verified",
      sealedAt: "2026-07-24T00:00:00.000Z",
      uploadVerifiedAt: "2026-07-24T00:00:00.000Z",
      lastRestore: {
        targetId: "isolated:drill",
        status: "verified",
        rowCount: 100,
        verifiedAt: "2026-07-24T00:05:00.000Z"
      }
    }]
  };
}

// A plan that refused a whole relation SQL-globally: it froze no per-row candidate ids, so
// `totals.blockedRows` is 0 even though the plan will apply nothing for that relation.
function planRefusingBenchOutright(): LifecyclePlan {
  return buildLifecyclePlan({
    planId: "plan_refusal",
    authority: { kind: "system-maintenance", authorityId: "janitor" },
    scope: { workspaceId: "ws_demo", level: "system" },
    actorId: "agent_codex",
    surface: "codex",
    createdAt: "2026-07-24T00:00:00.000Z",
    expiresAt: "2026-07-24T00:15:00.000Z",
    idempotencyKey: "lifecycle-panel-fixture",
    requestFingerprintVersion: "janitor-plan-request.v1",
    requestFingerprint: "a".repeat(64),
    items: [{
      id: "item_bench",
      registryId: "table:bench_latency_spans",
      operation: "compact-raw-bench",
      cutoff: "2026-07-24T00:00:00.000Z",
      queryId: "janitor-bench-retention-v1",
      candidateIds: [],
      eligibleRows: 40,
      estimatedBytes: null,
      estimateStatus: "unavailable",
      applyEnabled: false,
      blockedCandidateIds: [],
      holdIds: [],
      metadata: { applyBlock: "hourly-and-daily-rollup-coverage-required", databaseStep: "bench" }
    }]
  });
}

describe("refusedPlanOnlyNote", () => {
  it("names the refusal and its reason for a plan that reports zero blocked rows", () => {
    const plan = planRefusingBenchOutright();
    expect(plan.totals.blockedRows).toBe(0);
    const note = refusedPlanOnlyNote({ ...dashboard(), recentPlans: [plan] });
    expect(note).toContain("Refused (plan-only): 1");
    expect(note).toContain("table:bench_latency_spans");
    expect(note).toContain("hourly-and-daily-rollup-coverage-required");
    expect(note).toContain("40 row(s)");
  });

  it("reports zero refusals for a plan that refused nothing", () => {
    const plan = planRefusingBenchOutright();
    const clean: LifecyclePlan = { ...plan, totals: { ...plan.totals, refusedItems: [] } };
    expect(refusedPlanOnlyNote({ ...dashboard(), recentPlans: [clean] })).toBe("Refused (plan-only): 0");
  });

  it("says a legacy plan never recorded refusals instead of claiming zero", () => {
    const plan = planRefusingBenchOutright();
    const { refusedItems: _refusedItems, ...totals } = plan.totals;
    const legacy: LifecyclePlan = { ...plan, totals };
    expect(refusedPlanOnlyNote({ ...dashboard(), recentPlans: [legacy] }))
      .toBe("Refused (plan-only): unrecorded on this plan");
  });

  it("says so when no frozen plan is in scope", () => {
    expect(refusedPlanOnlyNote({ ...dashboard(), recentPlans: [] })).toBe("No frozen plan in scope");
  });

  it("reads the latest plan, not an older one", () => {
    const latest = planRefusingBenchOutright();
    const older: LifecyclePlan = { ...latest, id: "plan_older", totals: { ...latest.totals, refusedItems: [] } };
    expect(refusedPlanOnlyNote({ ...dashboard(), recentPlans: [latest, older] })).toContain("Refused (plan-only): 1");
  });
});

describe("lifecycle health page", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves the current policy identity and destructive-evidence diagnostics through the web DAO", async () => {
    vi.stubEnv("SERAI_FORCE_DEMO", "1");
    const result = await getLifecycleDashboard();
    expect(result).toHaveProperty("data.registry", {
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      durableTables: expect.any(Number),
      localArtifacts: expect.any(Number),
      coverageComplete: true
    });
    expect(result).toHaveProperty("data.summary.unboundDestructiveApplies", 0);
    expect(result).toHaveProperty("data.summary.mismatchedDestructiveApplies", 0);
  });

  it("renders safe health, alert, SLO, and restore evidence without apply controls", () => {
    const html = renderToStaticMarkup(createElement(LifecycleDashboardView, { data: dashboard() }));
    expect(html).toContain("Data lifecycle");
    expect(html).toContain("Lifecycle plans expired without apply");
    expect(html).toContain("Cold partition drops have verified restore evidence");
    expect(html).toContain("table:tool_call_receipts");
    expect(html).toContain("restore-verified");
    expect(html).not.toContain("Apply now");
    expect(html).not.toContain("ciphertext");
  });

  it("never leaves a SQL-global refusal reading as a bare zero blocked-row count", () => {
    const data: LifecycleDashboard = { ...dashboard(), recentPlans: [planRefusingBenchOutright()] };
    const html = renderToStaticMarkup(createElement(LifecycleDashboardView, { data }));
    expect(html).toContain("Blocked rows");
    expect(html).toContain("Refused (plan-only): 1");
    expect(html).toContain("hourly-and-daily-rollup-coverage-required");
  });

  it("still renders the refusal line when no plan is in scope", () => {
    const html = renderToStaticMarkup(createElement(LifecycleDashboardView, { data: dashboard() }));
    expect(html).toContain("No frozen plan in scope");
  });
});
