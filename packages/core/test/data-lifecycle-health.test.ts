import { describe, expect, it, vi } from "vitest";
import {
  buildLifecycleCostSnapshotMetrics,
  computeLifecycleHealth,
  recordLifecycleHealthOnStore,
  transitionLifecycleAlerts,
  type LifecycleEntryHealth
} from "../src/data-lifecycle/health.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "../src/data-lifecycle/policy.js";
import { dataLifecycleRegistry } from "../src/data-lifecycle/registry.js";
import type { LifecyclePlan } from "../src/data-lifecycle/plan.js";
import { appendMetricSnapshots } from "../src/metric-snapshots.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset } from "../src/types.js";
import { planJanitorOnStore } from "../src/janitor.js";
import { encryptPayload } from "../src/encryption.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

/** System-maintenance authority refuses a project scope, so its cadence is a workspace question. */
const WORKSPACE_SCOPE = { workspaceId: SCOPE.workspaceId, projectId: undefined };

const NOW = "2026-07-24T00:00:00.000Z";

function entry(registryId: string, overrides: Partial<LifecycleEntryHealth> = {}): LifecycleEntryHealth {
  return { registryId, recordedAt: "2026-07-23T23:00:00.000Z", ...overrides };
}

/** A plan frozen through the real janitor, so the eligible-row totals are not hand-waved. */
async function freezeExpiredPlan(store: InMemoryHubStore, idempotencyKey: string): Promise<LifecyclePlan> {
  addExpiredPayload(store);
  const planned = await planJanitorOnStore(store, {
    ...SCOPE,
    now: "2026-07-23T20:00:00.000Z",
    expiresInMinutes: 15,
    idempotencyKey
  });
  return planned.plan;
}

/** A real row-removal candidate. Expiring an approval leaves its row in place. */
function addExpiredPayload(store: InMemoryHubStore): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
  try {
    store.appendEncryptedPayload(encryptPayload({
      ...SCOPE, resourceType: "provider-response", plaintext: "offline lifecycle fixture",
      keyRecord: store.snapshot().keyRecords.find((key) => key.id === "key_project_serai")!,
      expiresAt: "2026-07-08T00:00:00.000Z"
    }));
  } finally {
    vi.useRealTimers();
  }
}

/**
 * A terminal apply receipt for a frozen plan. `reclaimed` is what actually moved — the point of
 * these tests is that a receipt with zero reclaim does not buy health back.
 */
function appendApplyReceipt(dataset: HubDataset, plan: LifecyclePlan, reclaimed: number, id: string): void {
  // Counts land on an enabled physical-removal candidate, not an unavailable SQL item.
  const items = plan.items.map((item) => ({
    planItemId: item.id,
    registryId: item.registryId,
    deleted: item.registryId === "table:encrypted_payloads" ? reclaimed : 0,
    compacted: 0,
    skipped: 0,
    blocked: 0,
    failed: 0,
    estimatedReusableBytes: 0
  }));
  const totals = {
    deleted: items.reduce((sum, item) => sum + item.deleted, 0),
    compacted: 0,
    skipped: 0,
    blocked: 0,
    failed: 0,
    estimatedReusableBytes: 0
  };
  const identity = {
    policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
    policyHash: DATA_LIFECYCLE_POLICY_HASH
  };
  dataset.receipts.push(createReceipt({
    id,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: SCOPE.actorId,
    toolName: "hub_lifecycle_apply",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: `lifecycle-apply:${plan.id}:${plan.hash}`,
    outputHash: sha256(totals),
    input: { planId: plan.id, planHash: plan.hash, ...identity },
    metadata: {
      planId: plan.id,
      planHash: plan.hash,
      ...identity,
      lifecycleExecution: {
        id,
        planId: plan.id,
        planHash: plan.hash,
        ...identity,
        scope: plan.scope,
        actorId: SCOPE.actorId,
        status: "succeeded" as const,
        startedAt: "2026-07-23T20:30:00.000Z",
        completedAt: "2026-07-23T20:31:00.000Z",
        items,
        totals
      }
    }
  }));
}

describe("lifecycle health read model", () => {
  it("surfaces missed schedules, expired plans, host blocks, DLQ, and growth budgets", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    addExpiredPayload(store);
    store.snapshot().workflowSchedules.push({
      id: "schedule_lifecycle",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      name: "Lifecycle",
      actorId: SCOPE.actorId,
      surface: "cli",
      status: "active",
      targetKind: "janitor",
      intervalMinutes: 60,
      nextRunAt: "2026-07-23T20:00:00.000Z",
      createdBy: SCOPE.actorId,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-23T20:00:00.000Z"
    });
    await planJanitorOnStore(store, {
      ...SCOPE,
      now: "2026-07-23T20:00:00.000Z",
      expiresInMinutes: 15,
      idempotencyKey: "health-expired-plan"
    });
    expect(store.snapshot().metricSnapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metricKey: "lifecycle.entry.eligible_rows",
        dims: { registryId: "table:approval_requests" },
        window: "plan"
      }),
      expect.objectContaining({
        metricKey: "lifecycle.entry.eligible_bytes",
        dims: { registryId: "table:approval_requests" },
        window: "plan"
      })
    ]));
    const projection = computeLifecycleHealth(store.snapshot(), SCOPE, {
      now: "2026-07-24T00:00:00.000Z",
      hostHealth: {
        totalBytes: 20_000,
        budgetBytes: 10_000,
        eligibleBytes: 5_000,
        blockedBytes: 3_000,
        unresolvedDlq: 2,
        recordedAt: "2026-07-23T23:55:00.000Z"
      },
      // table:hook_events is a real registry relation, so this pins the growth alarm on a
      // CLASSIFIED entry rather than accidentally also tripping the unbound-writer alert.
      entryHealth: [{
        registryId: "table:hook_events",
        sevenDayGrowthPct: 25,
        growthBudgetPct: 10,
        recordedAt: "2026-07-23T23:00:00.000Z"
      }]
    });
    expect(projection.status).toBe("critical");
    expect(projection.alerts.map((alert) => alert.id)).toEqual(expect.arrayContaining([
      "schedule-missed:schedule_lifecycle",
      "expired-unapplied-plans",
      "host-cache-over-budget-blocked",
      "host-dlq-unresolved",
      "growth-budget:table:hook_events",
      // Outcome, not paperwork: the frozen plan named eligible rows, its window closed, and
      // nothing was deleted or compacted.
      "reclaim-stalled"
    ]));
    // Growth beyond budget is a storage-outcome failure, so it carries the same weight as a
    // missed cadence rather than reading as advisory.
    expect(projection.alerts).toContainEqual(expect.objectContaining({
      id: "growth-budget:table:hook_events",
      severity: "critical"
    }));
    expect(projection.alerts).toContainEqual(expect.objectContaining({
      id: "reclaim-stalled",
      severity: "critical"
    }));
    expect(projection.summary).toMatchObject({
      activeAlerts: 6,
      criticalAlerts: 3,
      plans: 1
    });
    expect(projection.outcome).toMatchObject({
      relationsOverGrowthBudget: ["table:hook_events"],
      unboundWriters: [],
      reclaimedRows: 0
    });
    expect(projection.outcome!.stalledReclaimPlans).toBe(1);
    expect(projection.outcome!.stalledEligibleRows).toBeGreaterThan(0);
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "storage-within-growth-budget",
      met: false
    }));
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "reclaim-clears-eligible-rows",
      met: false
    }));
  });

  it("keeps an empty healthy scope honest by warning when no cadence exists", () => {
    const dataset = createDemoDataset();
    dataset.workflowSchedules = dataset.workflowSchedules.filter((schedule) =>
      schedule.targetKind !== "janitor" ||
      schedule.workspaceId !== SCOPE.workspaceId ||
      schedule.projectId !== SCOPE.projectId
    );
    const projection = computeLifecycleHealth(dataset, SCOPE, {
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(projection.status).toBe("degraded");
    expect(projection.alerts).toMatchObject([{
      id: "schedule-missing",
      severity: "warning"
    }]);
    expect(projection.registry.coverageComplete).toBe(true);
    expect(projection.registry).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
  });

  it("keeps executed and failed destructive evidence visible while rejecting spoofed current identity", () => {
    const dataset = createDemoDataset();
    const appendApply = (
      id: string,
      identity: { policyVersion?: string; policyHash?: string },
      status: "executed" | "failed" = "executed",
      spoofInput = false
    ) => {
      const planId = `plan_${id}`;
      const planHash = id.repeat(64).slice(0, 64);
      const totals = {
        deleted: 0,
        compacted: 0,
        skipped: 0,
        blocked: 0,
        failed: status === "failed" ? 1 : 0,
        estimatedReusableBytes: status === "failed" ? null : 0
      };
      const execution = {
        id,
        planId,
        planHash,
        ...identity,
        scope: { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, level: "project" as const },
        actorId: SCOPE.actorId,
        status: status === "failed" ? "failed" as const : "succeeded" as const,
        startedAt: "2026-07-23T23:00:00.000Z",
        completedAt: "2026-07-23T23:01:00.000Z",
        items: status === "failed"
          ? [{
              planItemId: `item_${id}`,
              registryId: "table:approval_requests",
              deleted: 0,
              compacted: 0,
              skipped: 0,
              blocked: 0,
              failed: 1,
              estimatedReusableBytes: null
            }]
          : [],
        totals
      };
      dataset.receipts.push(createReceipt({
        id,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolName: "hub_lifecycle_apply",
        riskLevel: "write",
        status,
        idempotencyKey: `lifecycle-apply:${planId}:${planHash}`,
        outputHash: sha256(totals),
        input: spoofInput ? { planId, planHash } : { planId, planHash, ...identity },
        metadata: { planId, planHash, ...identity, lifecycleExecution: execution }
      }));
    };
    appendApply("a", {});
    appendApply("b", { policyVersion: "data-lifecycle.v1", policyHash: "f".repeat(64) });
    appendApply("c", {
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    appendApply("d", {
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    }, "executed", true);
    appendApply("e", {}, "failed");
    dataset.receipts.push(createReceipt({
      id: "f",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "hub_lifecycle_apply",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply:plan_f:${"f".repeat(64)}`,
      input: { planId: "plan_f", planHash: "f".repeat(64) },
      metadata: {
        planId: "plan_f",
        planHash: "f".repeat(64),
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH
      }
    }));

    const projection = computeLifecycleHealth(dataset, SCOPE, {
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(projection.summary).toMatchObject({
      unboundDestructiveApplies: 2,
      mismatchedDestructiveApplies: 3
    });
    expect(projection.alerts.map((alert) => alert.id)).toEqual(expect.arrayContaining([
      "destructive-apply-policy-identity-missing",
      "destructive-apply-policy-identity-mismatched"
    ]));
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "current-policy-identity",
      met: false,
      detail: expect.stringMatching(/2 missing.*3 mismatched/i)
    }));
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "frozen-plan-hash",
      met: false
    }));
  });

  it("does not alias an empty project id into workspace-scoped destructive evidence", () => {
    const dataset = createDemoDataset();
    dataset.receipts.push(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: "",
      actorId: SCOPE.actorId,
      toolName: "hub_lifecycle_apply",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply:plan_empty_project:${"a".repeat(64)}`,
      input: { planId: "plan_empty_project", planHash: "a".repeat(64) },
      metadata: { planId: "plan_empty_project", planHash: "a".repeat(64) }
    }));

    const projection = computeLifecycleHealth(dataset, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined
    }, { now: "2026-07-24T00:00:00.000Z" });
    expect(projection.summary).toMatchObject({
      unboundDestructiveApplies: 0,
      mismatchedDestructiveApplies: 0
    });
  });

  it("keeps the newest value for each entry metric when collection clocks are skewed", () => {
    const dataset = createDemoDataset();
    dataset.metricSnapshots.push(
      {
        id: "metric_lifecycle_rows_new",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        metricKey: "lifecycle.entry.rows",
        value: 42,
        dims: { registryId: "table:hook_events" },
        window: "point",
        source: "projection",
        recordedAt: "2026-07-24T00:10:00.000Z"
      },
      {
        id: "metric_lifecycle_bytes_old",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        metricKey: "lifecycle.entry.logical_bytes",
        value: 2048,
        dims: { registryId: "table:hook_events" },
        window: "point",
        source: "projection",
        recordedAt: "2026-07-24T00:05:00.000Z"
      }
    );
    const projection = computeLifecycleHealth(dataset, SCOPE, {
      now: "2026-07-24T00:15:00.000Z"
    });
    expect(projection.entryHealth).toContainEqual(expect.objectContaining({
      registryId: "table:hook_events",
      rows: 42,
      logicalBytes: 2048,
      recordedAt: "2026-07-24T00:10:00.000Z"
    }));
  });

  it("drops an older derived metric when the latest emission cohort omits it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const older = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 100,
        total_bytes: 134_000_000
      }],
      capturedAt: "2026-07-17T00:00:00.000Z",
      priorSamples: [
        {
          registryId: "table:hook_events",
          logicalBytes: 130_000_000,
          recordedAt: "2026-07-16T00:00:00.000Z"
        },
        {
          registryId: "table:hook_events",
          logicalBytes: 100_000_000,
          recordedAt: "2026-07-10T00:00:00.000Z"
        }
      ]
    });
    const latest = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 101,
        total_bytes: 135_000_000
      }],
      capturedAt: "2026-07-24T00:00:00.000Z"
    });
    appendMetricSnapshots(store, SCOPE, older.rows);
    appendMetricSnapshots(store, SCOPE, latest.rows);

    expect(older.rows.map((row) => row.metricKey)).toEqual(expect.arrayContaining([
      "lifecycle.entry.daily_growth_pct",
      "lifecycle.entry.seven_day_growth_pct"
    ]));
    expect(latest.rows.map((row) => row.metricKey)).not.toEqual(expect.arrayContaining([
      "lifecycle.entry.daily_growth_pct",
      "lifecycle.entry.seven_day_growth_pct"
    ]));

    const entryHealth = computeLifecycleHealth(store.snapshot(), SCOPE, {
      now: "2026-07-24T00:10:00.000Z"
    }).entryHealth.find((entry) => entry.registryId === "table:hook_events");

    expect(entryHealth).toMatchObject({
      rows: 101,
      logicalBytes: 135_000_000,
      recordedAt: "2026-07-24T00:00:00.000Z"
    });
    expect(entryHealth?.dailyGrowthPct).toBeUndefined();
    expect(entryHealth?.sevenDayGrowthPct).toBeUndefined();
  });

  it("fails closed for distinct cost-snapshot cohorts at the same timestamp in either input order", () => {
    const capturedAt = "2026-07-24T00:00:00.000Z";
    const withDerivative = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 100,
        total_bytes: 134_000_000
      }],
      capturedAt,
      runRef: "cost-snapshot-with-derivative",
      priorSamples: [{
        registryId: "table:hook_events",
        logicalBytes: 100_000_000,
        recordedAt: "2026-07-17T00:00:00.000Z"
      }]
    });
    const withoutDerivative = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 101,
        total_bytes: 135_000_000
      }],
      capturedAt,
      runRef: "cost-snapshot-without-derivative"
    });
    const project = (batches: readonly (typeof withDerivative)[]): LifecycleEntryHealth | undefined => {
      const store = new InMemoryHubStore(createDemoDataset());
      for (const batch of batches) appendMetricSnapshots(store, SCOPE, batch.rows);
      return computeLifecycleHealth(store.snapshot(), SCOPE, {
        now: "2026-07-24T00:10:00.000Z"
      }).entryHealth.find((entry) => entry.registryId === "table:hook_events");
    };

    const derivativeFirst = project([withDerivative, withoutDerivative]);
    const derivativeLast = project([withoutDerivative, withDerivative]);

    expect([
      derivativeFirst?.sevenDayGrowthPct,
      derivativeLast?.sevenDayGrowthPct
    ]).toEqual([undefined, undefined]);
    expect(derivativeFirst).toEqual(derivativeLast);
    expect(derivativeFirst).toMatchObject({
      registryId: "table:hook_events",
      growthBudgetPct: 5,
      recordedAt: capturedAt
    });
    expect(derivativeFirst?.rows).toBeUndefined();
    expect(derivativeFirst?.logicalBytes).toBeUndefined();
  });

  it.each([
    ["a named and whitespace-only run ref", "cost-snapshot-with-derivative", "   "],
    ["two absent run refs", undefined, undefined]
  ] as const)("fails closed for %s at the same timestamp in either input order", (
    _case,
    derivativeRunRef,
    omittedRunRef
  ) => {
    const capturedAt = "2026-07-24T00:00:00.000Z";
    const withDerivative = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 100,
        total_bytes: 134_000_000
      }],
      capturedAt,
      ...(derivativeRunRef === undefined ? {} : { runRef: derivativeRunRef }),
      priorSamples: [{
        registryId: "table:hook_events",
        logicalBytes: 100_000_000,
        recordedAt: "2026-07-17T00:00:00.000Z"
      }]
    });
    const withoutDerivative = buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 101,
        total_bytes: 135_000_000
      }],
      capturedAt,
      ...(omittedRunRef === undefined ? {} : { runRef: omittedRunRef })
    });
    const project = (batches: readonly (typeof withDerivative)[]): LifecycleEntryHealth | undefined => {
      const store = new InMemoryHubStore(createDemoDataset());
      for (const batch of batches) appendMetricSnapshots(store, SCOPE, batch.rows);
      return computeLifecycleHealth(store.snapshot(), SCOPE, {
        now: "2026-07-24T00:10:00.000Z"
      }).entryHealth.find((entry) => entry.registryId === "table:hook_events");
    };

    const derivativeFirst = project([withDerivative, withoutDerivative]);
    const derivativeLast = project([withoutDerivative, withDerivative]);

    expect([
      derivativeFirst?.sevenDayGrowthPct,
      derivativeLast?.sevenDayGrowthPct
    ]).toEqual([undefined, undefined]);
    expect(derivativeFirst).toEqual(derivativeLast);
    expect(derivativeFirst).toMatchObject({
      registryId: "table:hook_events",
      growthBudgetPct: 5,
      recordedAt: capturedAt
    });
    expect(derivativeFirst?.rows).toBeUndefined();
    expect(derivativeFirst?.logicalBytes).toBeUndefined();
  });

  it("records opened, ongoing, and resolved alert transitions deterministically", () => {
    const transitions = transitionLifecycleAlerts(
      ["old", "same"],
      [
        { id: "same", severity: "warning", title: "same", detail: "same", source: "test" },
        { id: "new", severity: "critical", title: "new", detail: "new", source: "test" }
      ],
      "2026-07-24T00:00:00.000Z"
    );
    expect(transitions).toEqual([
      { alertId: "new", transition: "opened", at: "2026-07-24T00:00:00.000Z" },
      { alertId: "old", transition: "resolved", at: "2026-07-24T00:00:00.000Z" },
      { alertId: "same", transition: "ongoing", at: "2026-07-24T00:00:00.000Z" }
    ]);
  });

  it("persists safe alert snapshots and lifecycle health metrics for scheduler history", () => {
    const dataset = createDemoDataset();
    dataset.workflowSchedules = dataset.workflowSchedules.filter((schedule) =>
      schedule.targetKind !== "janitor" ||
      schedule.workspaceId !== SCOPE.workspaceId ||
      schedule.projectId !== SCOPE.projectId
    );
    const store = new InMemoryHubStore(dataset);
    const first = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(first.projection.alertTransitions).toContainEqual({
      alertId: "schedule-missing",
      transition: "opened",
      at: "2026-07-24T00:00:00.000Z"
    });
    const second = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: "2026-07-24T00:05:00.000Z"
    });
    expect(second.projection.alertTransitions).toContainEqual({
      alertId: "schedule-missing",
      transition: "ongoing",
      at: "2026-07-24T00:05:00.000Z"
    });
    expect(store.snapshot().metricSnapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricKey: "lifecycle.health.active_alerts" }),
      expect.objectContaining({ metricKey: "lifecycle.health.critical_alerts" }),
      expect.objectContaining({ metricKey: "lifecycle.health.due_rows" })
    ]));
    expect(second.receipt.metadata).toMatchObject({
      lifecycleActiveAlertIds: ["schedule-missing"],
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(second.receipt.inputHash).toBe(sha256({
      surface: undefined,
      computedAt: "2026-07-24T00:05:00.000Z",
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    }));
  });

  it("fails on malformed clocks instead of silently hiding stale state", () => {
    expect(() => computeLifecycleHealth(createDemoDataset(), SCOPE, { now: "not-a-date" }))
      .toThrow(/must be an ISO timestamp/);
  });
});

describe("lifecycle health depends on the storage outcome, not only on control-plane integrity", () => {
  it("goes critical when a live relation is bound by nothing in the registry", () => {
    const projection = computeLifecycleHealth(createDemoDataset(), SCOPE, {
      now: NOW,
      entryHealth: [entry("table:zz_shadow_ledger", { rows: 9_100, logicalBytes: 3_145_728 })]
    });
    expect(projection.status).toBe("critical");
    expect(projection.alerts).toContainEqual(expect.objectContaining({
      id: "registry-unbound-writers",
      severity: "critical",
      detail: expect.stringContaining("table:zz_shadow_ledger")
    }));
    expect(projection.outcome).toMatchObject({ unboundWriters: ["table:zz_shadow_ledger"] });
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "registry-binds-live-writers",
      met: false
    }));
  });

  it("does not call a classified relation unbound", () => {
    const projection = computeLifecycleHealth(createDemoDataset(), SCOPE, {
      now: NOW,
      entryHealth: [entry("table:hook_events", { rows: 412_000, logicalBytes: 106_225_664 })]
    });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("registry-unbound-writers");
    expect(projection.outcome).toMatchObject({ unboundWriters: [] });
  });

  it("refuses to claim live coverage when nothing observed the relations", () => {
    const projection = computeLifecycleHealth(createDemoDataset(), SCOPE, { now: NOW });
    // The checked-in registry still matches the checked-in relation list...
    expect(projection.registry.coverageComplete).toBe(true);
    // ...but that is a statement about two files, not about the live database.
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "registry-binds-live-writers",
      met: false,
      detail: expect.stringMatching(/unproven/i)
    }));
    expect(projection.outcome).toMatchObject({ observedRelations: 0 });
  });

  it("keeps deliberate retention visible without accusing it of a missing executor", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = await freezeExpiredPlan(store, "health-inert-writer");
    const planned = new Set(plan.items.map((item) => item.registryId));
    const inertId = dataLifecycleRegistry
      .filter((registryEntry) => registryEntry.storeKind === "supabase-table" && registryEntry.terminalPath.kind === "retain-explicit")
      .map((registryEntry) => registryEntry.id)
      .find((id) => !planned.has(id))!;
    expect(inertId).toBeDefined();

    const projection = computeLifecycleHealth(store.snapshot(), SCOPE, {
      now: NOW,
      entryHealth: [entry(inertId, { rows: 250_000, logicalBytes: 50_000_000 })]
    });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("registry-inert-writers");
    expect(projection.outcome).toMatchObject({ inertWriters: [] });
    expect(projection.executionReadout!.relations.find((entry) => entry.registryId === inertId)).toMatchObject({
      disposition: "retained-by-decision", terminalPath: { kind: "retain-explicit", costDriver: expect.any(String), reviewCadence: expect.any(String) }
    });
  });

  it("keeps a relation's terminal evidence gap visible with or without a recent plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = await freezeExpiredPlan(store, "health-planned-writer");
    const plannedId = plan.items[0]!.registryId;
    const planned = computeLifecycleHealth(store.snapshot(), SCOPE, {
      now: NOW,
      entryHealth: [entry(plannedId, { rows: 10 })]
    });
    expect(planned.outcome).toMatchObject({ inertWriters: [plannedId] });

    // The read model explains the specific observed relation even when no plan is visible.
    const unplanned = computeLifecycleHealth(createDemoDataset(), SCOPE, {
      now: NOW,
      entryHealth: [entry(plannedId, { rows: 10 })]
    });
    expect(unplanned.outcome).toMatchObject({ inertWriters: [plannedId] });
    expect(unplanned.alerts.map((alert) => alert.id)).toContain("registry-inert-writers");
  });

  it("goes critical when system-global relations accumulate with no system-maintenance cadence", () => {
    const projection = computeLifecycleHealth(createDemoDataset(), WORKSPACE_SCOPE, {
      now: NOW,
      entryHealth: [entry("table:agent_enrollments", { rows: 44_000, logicalBytes: 12_000_000 })]
    });
    expect(projection.status).toBe("critical");
    expect(projection.alerts).toContainEqual(expect.objectContaining({
      id: "system-maintenance-cadence-missing",
      severity: "critical",
      detail: expect.stringContaining("table:agent_enrollments")
    }));
    expect(projection.outcome).toMatchObject({ systemMaintenanceCadence: "stale" });
  });

  it("calls the system-maintenance cadence unproven, not healthy, without a live observation", () => {
    const projection = computeLifecycleHealth(createDemoDataset(), WORKSPACE_SCOPE, { now: NOW });
    expect(projection.outcome).toMatchObject({ systemMaintenanceCadence: "unproven" });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("system-maintenance-cadence-missing");
  });

  it("does not raise a system-maintenance alarm a project scope could never clear", () => {
    // planJanitorOnStore refuses system-maintenance authority with a project scope, so a
    // project-scoped alarm about system-global relations would be permanently unclearable.
    const projection = computeLifecycleHealth(createDemoDataset(), SCOPE, {
      now: NOW,
      entryHealth: [entry("table:agent_enrollments", { rows: 44_000 })]
    });
    expect(projection.outcome).toMatchObject({ systemMaintenanceCadence: "not-required" });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("system-maintenance-cadence-missing");
  });

  it("does not clear the system-maintenance alert for a recent plan with no terminal SQL outcome", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      authority: { kind: "system-maintenance", authorityId: `system-maintenance:${SCOPE.actorId}` },
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: "2026-07-23T20:00:00.000Z",
      expiresInMinutes: 15,
      idempotencyKey: "health-system-maintenance-plan"
    });
    const projection = computeLifecycleHealth(store.snapshot(), WORKSPACE_SCOPE, {
      now: NOW,
      entryHealth: [entry("table:agent_enrollments", { rows: 44_000 })]
    });
    expect(projection.outcome).toMatchObject({ systemMaintenanceCadence: "stale" });
    expect(projection.alerts.map((alert) => alert.id)).toContain("system-maintenance-cadence-missing");

    // Eight days later the same paperwork still proves no terminal execution.
    const stale = computeLifecycleHealth(store.snapshot(), WORKSPACE_SCOPE, {
      now: "2026-07-31T20:01:00.000Z",
      systemMaintenanceCadenceHours: 168,
      entryHealth: [entry("table:agent_enrollments", { rows: 44_000 })]
    });
    expect(stale.outcome).toMatchObject({ systemMaintenanceCadence: "stale" });
    expect(stale.alerts).toContainEqual(expect.objectContaining({
      id: "system-maintenance-cadence-missing",
      severity: "critical"
    }));
  });

  it("stays critical while reclaim moves nothing, even though a terminal apply receipt exists", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = await freezeExpiredPlan(store, "health-zero-reclaim");
    expect(plan.totals.eligibleRows).toBeGreaterThan(0);

    const stalled = computeLifecycleHealth(store.snapshot(), SCOPE, { now: NOW });
    expect(stalled.status).toBe("critical");
    expect(stalled.alerts).toContainEqual(expect.objectContaining({
      id: "reclaim-stalled",
      severity: "critical"
    }));

    // A successful, receipted apply that deleted and compacted nothing is exactly the state this
    // read model used to call healthy. The cause has not cleared, so neither does the alert.
    appendApplyReceipt(store.snapshot(), plan, 0, "exec_zero_reclaim");
    const receiptedButEmpty = computeLifecycleHealth(store.snapshot(), SCOPE, { now: NOW });
    expect(receiptedButEmpty.summary.executions).toBe(1);
    expect(receiptedButEmpty.status).toBe("critical");
    expect(receiptedButEmpty.alerts).toContainEqual(expect.objectContaining({ id: "reclaim-stalled" }));
    expect(receiptedButEmpty.outcome).toMatchObject({ stalledReclaimPlans: 1, reclaimedRows: 0 });
    expect(receiptedButEmpty.slos).toContainEqual(expect.objectContaining({
      id: "reclaim-clears-eligible-rows",
      met: false
    }));
  });

  it("clears the reclaim alert only when rows actually move", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = await freezeExpiredPlan(store, "health-real-reclaim");
    const removableRows = plan.items.find((item) => item.registryId === "table:encrypted_payloads")!.eligibleRows;
    appendApplyReceipt(store.snapshot(), plan, removableRows, "exec_real_reclaim");

    const projection = computeLifecycleHealth(store.snapshot(), SCOPE, { now: NOW });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("reclaim-stalled");
    expect(projection.outcome).toMatchObject({
      stalledReclaimPlans: 0,
      reclaimedRows: removableRows
    });
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "reclaim-clears-eligible-rows",
      met: true
    }));
  });

  it("keeps an open reclaim window out of the alarm", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await freezeExpiredPlan(store, "health-open-window");
    // The plan expires at 20:15Z; at 20:05Z its window is still open.
    const projection = computeLifecycleHealth(store.snapshot(), SCOPE, { now: "2026-07-23T20:05:00.000Z" });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("reclaim-stalled");
    expect(projection.outcome).toMatchObject({ stalledReclaimPlans: 0 });
  });

  it.each([
    { label: "exactly at budget", growth: 10, alerted: false },
    { label: "a hair over budget", growth: 10.0001, alerted: true },
    { label: "shrinking below a zero budget", growth: -12, budget: 0, alerted: false },
    { label: "flat at a zero budget", growth: 0, budget: 0, alerted: false },
    { label: "growing past a zero budget", growth: 0.5, budget: 0, alerted: true }
  ])("treats $label as alerted=$alerted", ({ growth, budget = 10, alerted }) => {
    const projection = computeLifecycleHealth(createDemoDataset(), SCOPE, {
      now: NOW,
      entryHealth: [entry("table:hook_events", {
        rows: 10,
        sevenDayGrowthPct: growth,
        growthBudgetPct: budget
      })]
    });
    const ids = projection.alerts.map((alert) => alert.id);
    expect(ids.includes("growth-budget:table:hook_events")).toBe(alerted);
    expect(projection.outcome!.relationsOverGrowthBudget).toEqual(alerted ? ["table:hook_events"] : []);
    if (alerted) expect(projection.status).toBe("critical");
  });

  it("leaves the growth alarm silent when the derivative was never measured", () => {
    const projection = computeLifecycleHealth(createDemoDataset(), SCOPE, {
      now: NOW,
      // An unmeasured derivative is absent, never a zero. Absent means unproven, not fine.
      entryHealth: [entry("table:hook_events", { rows: 10, growthBudgetPct: 5 })]
    });
    expect(projection.alerts.map((alert) => alert.id)).not.toContain("growth-budget:table:hook_events");
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "storage-within-growth-budget",
      met: false,
      detail: expect.stringMatching(/unproven/i)
    }));
  });

  it("turns a real cost snapshot into a critical growth alarm with no plan receipt involved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const week1 = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 100, total_bytes: 100_000_000 }],
      capturedAt: "2026-07-17T00:00:00.000Z"
    });
    appendMetricSnapshots(store, SCOPE, week1.rows);
    const week2 = buildLifecycleCostSnapshotMetrics({
      rows: [{ relation_name: "hook_events", relation_schema: "public", relation_kind: "r", n_live_tup: 140, total_bytes: 134_000_000 }],
      capturedAt: "2026-07-24T00:00:00.000Z",
      priorSamples: [{
        registryId: "table:hook_events",
        logicalBytes: 100_000_000,
        recordedAt: "2026-07-17T00:00:00.000Z"
      }]
    });
    appendMetricSnapshots(store, SCOPE, week2.rows);

    const projection = computeLifecycleHealth(store.snapshot(), SCOPE, { now: NOW });
    expect(projection.entryHealth).toContainEqual(expect.objectContaining({
      registryId: "table:hook_events",
      rows: 140,
      logicalBytes: 134_000_000,
      sevenDayGrowthPct: 34,
      growthBudgetPct: 5
    }));
    expect(projection.status).toBe("critical");
    expect(projection.alerts).toContainEqual(expect.objectContaining({
      id: "growth-budget:table:hook_events",
      severity: "critical",
      detail: expect.stringContaining("34%")
    }));
    expect(projection.summary.plans).toBe(0);
  });

  it("records the outcome half of health for scheduler history and honours injected observations", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { projection, receipt } = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: NOW,
      entryHealth: [entry("table:zz_shadow_ledger", { rows: 5, logicalBytes: 4_096 })]
    });
    expect(projection.status).toBe("critical");
    expect(projection.outcome).toMatchObject({ unboundWriters: ["table:zz_shadow_ledger"] });
    expect(store.snapshot().metricSnapshots).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricKey: "lifecycle.health.unbound_writers", value: 1 }),
      expect.objectContaining({ metricKey: "lifecycle.health.stalled_reclaim_plans", value: 0 }),
      expect.objectContaining({ metricKey: "lifecycle.health.reclaimed_rows", value: 0 }),
      expect.objectContaining({ metricKey: "lifecycle.health.relations_over_growth_budget", value: 0 })
    ]));
    expect(receipt.metadata?.lifecycleActiveAlertIds).toContain("registry-unbound-writers");
    expect((receipt.metadata?.lifecycleHealthSnapshot as { outcome?: unknown }).outcome)
      .toMatchObject({ unboundWriters: ["table:zz_shadow_ledger"] });
  });

  it("makes an incomplete relation capture critical and leaves its coverage SLO unmet", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { projection, receipt } = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: NOW,
      entryHealth: [],
      relationCostCoverage: {
        observedRows: 100,
        observedRelations: 100,
        totalRelations: 127,
        complete: false
      }
    });

    expect(projection.status).toBe("critical");
    expect(projection.alerts).toContainEqual(expect.objectContaining({
      id: "relation-cost-capture-incomplete",
      severity: "critical"
    }));
    expect(projection.slos).toContainEqual(expect.objectContaining({
      id: "relation-cost-capture-complete",
      met: false
    }));
    expect(receipt.metadata?.lifecycleActiveAlertIds).toContain("relation-cost-capture-incomplete");
    expect((receipt.metadata?.lifecycleHealthSnapshot as { relationCostCoverage?: unknown }).relationCostCoverage)
      .toMatchObject({ observedRows: 100, totalRelations: 127, complete: false });
  });

  it("keeps incomplete relation coverage ongoing until a later complete capture resolves it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const incomplete = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: "2026-07-24T00:00:00.000Z",
      entryHealth: [],
      relationCostCoverage: {
        observedRows: 100,
        observedRelations: 100,
        totalRelations: 127,
        complete: false
      }
    });
    expect(incomplete.projection.alertTransitions).toContainEqual({
      alertId: "relation-cost-capture-incomplete",
      transition: "opened",
      at: "2026-07-24T00:00:00.000Z"
    });

    const unrelated = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: "2026-07-24T00:05:00.000Z"
    });
    expect(unrelated.projection.alerts).toContainEqual(expect.objectContaining({
      id: "relation-cost-capture-incomplete"
    }));
    expect(unrelated.projection.alertTransitions).toContainEqual({
      alertId: "relation-cost-capture-incomplete",
      transition: "ongoing",
      at: "2026-07-24T00:05:00.000Z"
    });
    expect(unrelated.projection.slos).toContainEqual(expect.objectContaining({
      id: "relation-cost-capture-complete",
      met: false
    }));

    const complete = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: "2026-07-24T00:10:00.000Z",
      entryHealth: [],
      relationCostCoverage: {
        observedRows: 127,
        observedRelations: 127,
        totalRelations: 127,
        complete: true
      }
    });
    expect(complete.projection.alerts.map((alert) => alert.id))
      .not.toContain("relation-cost-capture-incomplete");
    expect(complete.projection.alertTransitions).toContainEqual({
      alertId: "relation-cost-capture-incomplete",
      transition: "resolved",
      at: "2026-07-24T00:10:00.000Z"
    });
    expect(complete.projection.slos).toContainEqual(expect.objectContaining({
      id: "relation-cost-capture-complete",
      met: true
    }));
  });
});

describe("the recorded health snapshot consumes the produced lifecycle.entry.* series", () => {
  /**
   * The closing link of the cost-snapshot loop.
   *
   * `recordLifecycleHealthOnStore` falls back to `latestLifecycleEntryMetrics` whenever the caller
   * injects no observation — which is what the janitor's own plan/apply health snapshots do
   * (`janitor.ts`). So once ANY producer writes the `lifecycle.entry.*` series, every later health
   * snapshot in that scope must see it, with no second cost-snapshot fetch and no injected input.
   */
  function costSnapshotAt(capturedAt: string, totalBytes: number, priorBytes?: { at: string; bytes: number }) {
    return buildLifecycleCostSnapshotMetrics({
      rows: [{
        relation_name: "hook_events",
        relation_schema: "public",
        relation_kind: "r",
        n_live_tup: 100,
        total_bytes: totalBytes
      }],
      capturedAt,
      ...(priorBytes
        ? { priorSamples: [{ registryId: "table:hook_events", logicalBytes: priorBytes.bytes, recordedAt: priorBytes.at }] }
        : {})
    });
  }

  it("opens the growth alarm from stored metrics alone and clears it when growth returns inside budget", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, costSnapshotAt("2026-07-10T00:00:00.000Z", 100_000_000).rows);
    appendMetricSnapshots(store, SCOPE, costSnapshotAt("2026-07-17T00:00:00.000Z", 134_000_000, {
      at: "2026-07-10T00:00:00.000Z",
      bytes: 100_000_000
    }).rows);

    // No `entryHealth` and no `hostHealth`: everything below is read back out of metric_snapshots.
    const breached = recordLifecycleHealthOnStore(store, { ...SCOPE, now: "2026-07-17T00:10:00.000Z" });

    expect(breached.projection.entryHealth).toContainEqual(expect.objectContaining({
      registryId: "table:hook_events",
      rows: 100,
      logicalBytes: 134_000_000,
      sevenDayGrowthPct: 34,
      growthBudgetPct: 5
    }));
    expect(breached.projection.status).toBe("critical");
    expect(breached.projection.outcome!.relationsOverGrowthBudget).toEqual(["table:hook_events"]);
    expect(breached.receipt.metadata?.lifecycleActiveAlertIds).toContain("growth-budget:table:hook_events");
    expect(store.snapshot().metricSnapshots).toContainEqual(expect.objectContaining({
      metricKey: "lifecycle.health.relations_over_growth_budget",
      value: 1
    }));

    // Reclaim lands: the next observation is flat week over week, so the alarm resolves on the
    // CAUSE clearing rather than on anyone acknowledging it.
    appendMetricSnapshots(store, SCOPE, costSnapshotAt("2026-07-24T00:00:00.000Z", 135_000_000, {
      at: "2026-07-17T00:00:00.000Z",
      bytes: 134_000_000
    }).rows);
    const recovered = recordLifecycleHealthOnStore(store, { ...SCOPE, now: "2026-07-24T00:10:00.000Z" });

    expect(recovered.projection.entryHealth).toContainEqual(expect.objectContaining({
      registryId: "table:hook_events",
      sevenDayGrowthPct: 0.7463
    }));
    expect(recovered.projection.outcome!.relationsOverGrowthBudget).toEqual([]);
    expect(recovered.projection.alerts.map((alert) => alert.id))
      .not.toContain("growth-budget:table:hook_events");
    expect(recovered.projection.alertTransitions).toContainEqual({
      alertId: "growth-budget:table:hook_events",
      transition: "resolved",
      at: "2026-07-24T00:10:00.000Z"
    });
    expect(recovered.projection.slos).toContainEqual(expect.objectContaining({
      id: "storage-within-growth-budget",
      met: true
    }));
  });

  it("still prefers a freshly observed snapshot over the stored series when one is injected", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, costSnapshotAt("2026-07-10T00:00:00.000Z", 100_000_000).rows);
    appendMetricSnapshots(store, SCOPE, costSnapshotAt("2026-07-17T00:00:00.000Z", 134_000_000, {
      at: "2026-07-10T00:00:00.000Z",
      bytes: 100_000_000
    }).rows);

    const injected = recordLifecycleHealthOnStore(store, {
      ...SCOPE,
      now: "2026-07-17T00:10:00.000Z",
      // A host caller that just fetched a cost snapshot computes health on THAT observation, so the
      // alarm and the snapshot that caused it can never disagree.
      entryHealth: [entry("table:hook_events", {
        rows: 100,
        logicalBytes: 101_000_000,
        sevenDayGrowthPct: 1,
        growthBudgetPct: 5
      })]
    });

    expect(injected.projection.outcome!.relationsOverGrowthBudget).toEqual([]);
    expect(injected.projection.entryHealth).toEqual([expect.objectContaining({ logicalBytes: 101_000_000 })]);
  });
});
