import "../src/scheduler-runners.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeLifecycleExecutionReadout,
  buildJanitorStepExecutionEvidence,
  lifecycleExecutionRuntimeFromStore,
  lifecycleTerminalEffects,
  lifecycleSqlAffectedRows,
  LIFECYCLE_RUNTIME_ROWS_METRIC
} from "../src/data-lifecycle/execution-readout.js";
import { computeLifecycleHealth, recordLifecycleHealthOnStore } from "../src/data-lifecycle/health.js";
import { applyJanitorPlanOnStore, planJanitorOnStore, runJanitorOnStore } from "../src/janitor.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { runWorkflowScheduleNowViaStore } from "../src/scheduler.js";
import { encryptPayload } from "../src/encryption.js";
import { appendMetricSnapshots } from "../src/metric-snapshots.js";
import { appendLifecycleExecution, appendLifecyclePlan, assertCurrentLifecyclePlan, buildLifecyclePlan } from "../src/data-lifecycle/plan.js";
import { DATA_LIFECYCLE_POLICY_HASH, DATA_LIFECYCLE_POLICY_VERSION } from "../src/data-lifecycle/policy.js";
import { createReceipt } from "../src/receipt.js";

const NOW = "2026-10-09T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const WORKSPACE = { ...SCOPE, projectId: undefined };

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
afterEach(() => vi.useRealTimers());

function read(store: InMemoryHubStore, now = NOW) {
  return computeLifecycleHealth(store.snapshot(), SCOPE, {
    now, executionRuntime: lifecycleExecutionRuntimeFromStore(store)
  }).executionReadout!;
}

function relation(store: InMemoryHubStore, id: string, now = NOW) {
  return read(store, now).relations.find((entry) => entry.registryId === id)!;
}

describe("lifecycle terminal execution readout", () => {
  it("joins policy, hosted growth and local loaded state without writing or planning", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "readout-plan-only" });
    appendMetricSnapshots(store, SCOPE, [
      { metricKey: "lifecycle.entry.rows", dims: { registryId: "table:bench_latency_spans" }, value: 900_000, window: "point", recordedAt: NOW },
      { metricKey: "lifecycle.entry.logical_bytes", dims: { registryId: "table:bench_latency_spans" }, value: 400_000_000, window: "point", recordedAt: NOW },
      { metricKey: "lifecycle.entry.seven_day_growth_pct", dims: { registryId: "table:bench_latency_spans" }, value: 20, window: "7d", recordedAt: NOW }
    ]);
    const before = structuredClone(store.snapshot());
    const result = read(store);
    expect(store.snapshot()).toEqual(before);
    const telemetry = result.relations.find((entry) => entry.registryId === "table:bench_latency_spans")!;
    expect(telemetry.growth).toMatchObject({ storagePlane: "hosted-postgres", rows: 900_000, logicalBytes: 400_000_000, freshness: "fresh" });
    expect(telemetry.localRuntime).toMatchObject({ storagePlane: "local-runtime", loadedRows: 0, logicalBytes: null });
    expect(telemetry.paths).toEqual(expect.arrayContaining([expect.objectContaining({
      lastPlan: expect.any(Object), terminalFreshness: "missing", availability: "unavailable", lastTerminal: undefined
    })]));
    const retained = result.relations.find((entry) => entry.registryId === "table:tool_call_receipts")!;
    expect(retained.disposition).toBe("retained-by-class");
    expect(retained.paths).toEqual([]);
    expect(retained.localRuntime!.loadedRows).toBeGreaterThan(0);
    expect(result.evidenceCoverage.completeHistory).toBe(false);
  });

  it("records real queue settlement separately and never treats a dry-run reap or absent SQL as reclaim", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().approvals.length;
    await runJanitorOnStore(store, { ...SCOPE, now: NOW, dryRun: false });
    const result = read(store);
    const approvals = relation(store, "table:approval_requests").paths[0]!;
    expect(approvals.lastTerminal).toMatchObject({
      provenance: "janitor-step-receipt", mode: "apply", outcome: "succeeded",
      storagePlane: "local-runtime", removedRows: 0, settledRows: expect.any(Number), estimatedReusableBytes: 0
    });
    expect(approvals.lastTerminal!.settledRows).toBeGreaterThan(0);
    expect(store.snapshot().approvals).toHaveLength(before);
    const policy = relation(store, "table:policy_decision_events").paths[0]!;
    expect(policy).toMatchObject({ availability: "unavailable", terminalFreshness: "missing", lastTerminal: undefined,
      lastAttempt: { outcome: "unavailable", terminalAttempted: false, removedRows: 0, reason: "backend-has-no-sql" } });
    expect(relation(store, "table:runs").paths[0]!.lastTerminal).toBeUndefined();
    expect(result.summary.removedRows).toBe(0);
    expect(result.summary.byStoragePlane["local-runtime"].settledRows).toBeGreaterThan(0);
    expect(result.summary.byStoragePlane["hosted-postgres"].removedRows).toBe(0);
  });

  it("dry-run step receipts and fresh plans cannot renew terminal freshness", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await runJanitorOnStore(store, { ...SCOPE, now: NOW, dryRun: true });
    expect(relation(store, "table:approval_requests").paths[0]!.lastTerminal).toBeUndefined();
    await runJanitorOnStore(store, { ...SCOPE, now: NOW, dryRun: false });
    const later = "2026-10-12T12:00:00.000Z";
    vi.setSystemTime(new Date(later));
    await planJanitorOnStore(store, { ...SCOPE, now: later, idempotencyKey: "fresh-paperwork" });
    expect(relation(store, "table:approval_requests", later).paths[0]).toMatchObject({
      terminalFreshness: "stale", lastPlan: { createdAt: later }, lastTerminal: { observedAt: NOW }
    });
  });

  it("orders sub-millisecond terminal outcomes by exact instant before receipt sequence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // Canonical receipt fixtures for the reader: the later failure is deliberately loaded first
    // and has the smaller ledger sequence. Millisecond truncation used to hide it behind success.
    const outcomes = [
      { id: "readout-later-failure", at: "2026-10-09T12:00:00.000900000Z", status: "failed" as const },
      { id: "readout-earlier-success", at: "2026-10-09T13:00:00.000100000+01:00", status: "succeeded" as const }
    ];
    for (const outcome of outcomes) {
      store.appendReceipt(createReceipt({ ...SCOPE, id: outcome.id, toolName: "hub_janitor_approvals",
        riskLevel: "write", status: outcome.status === "failed" ? "failed" : "executed", input: {},
        metadata: { janitorStep: "approvals", dryRun: false,
          policyVersion: DATA_LIFECYCLE_POLICY_VERSION, policyHash: DATA_LIFECYCLE_POLICY_HASH,
          lifecycleExecutionEvidence: buildJanitorStepExecutionEvidence({
            step: "approvals", result: { expired: 1 }, status: outcome.status, dryRun: false,
            backendKind: "in-memory", observedAt: outcome.at
          }) } }));
    }
    for (const receipts of [store.snapshot().receipts, [...store.snapshot().receipts].reverse()]) {
      const result = computeLifecycleExecutionReadout({ ...store.snapshot(), receipts }, SCOPE, {
        now: "2026-10-09T12:00:00.001Z", runtime: lifecycleExecutionRuntimeFromStore(store)
      });
      const path = result.relations.find((entry) => entry.registryId === "table:approval_requests")!.paths[0]!;
      expect(path.lastAttempt).toMatchObject({ receiptId: "readout-later-failure", outcome: "failed" });
      expect(path.lastTerminal).toMatchObject({ receiptId: "readout-later-failure", outcome: "failed" });
    }
  });

  it("breaks equal-instant outcome ties by append sequence and then stable receipt identity", () => {
    for (const sequenced of [true, false]) {
      const store = new InMemoryHubStore(createDemoDataset());
      for (const outcome of [
        { id: sequenced ? "readout-z-success" : "readout-a-success", at: "2026-10-09T12:00:00.000100000Z", status: "succeeded" as const },
        { id: sequenced ? "readout-a-failure" : "readout-z-failure", at: "2026-10-09T13:00:00.0001+01:00", status: "failed" as const }
      ]) {
        const receipt = createReceipt({ ...SCOPE, id: outcome.id, toolName: "hub_janitor_approvals",
          riskLevel: "write", status: outcome.status === "failed" ? "failed" : "executed", input: {},
          metadata: { janitorStep: "approvals", dryRun: false,
            policyVersion: DATA_LIFECYCLE_POLICY_VERSION, policyHash: DATA_LIFECYCLE_POLICY_HASH,
            lifecycleExecutionEvidence: buildJanitorStepExecutionEvidence({
              step: "approvals", result: { expired: 1 }, status: outcome.status, dryRun: false,
              backendKind: "in-memory", observedAt: outcome.at
            }) } });
        if (sequenced) store.appendReceipt(receipt);
        else store.snapshot().receipts.push(receipt);
      }
      for (const receipts of [store.snapshot().receipts, [...store.snapshot().receipts].reverse()]) {
        const result = computeLifecycleExecutionReadout({ ...store.snapshot(), receipts }, SCOPE, {
          now: "2026-10-09T12:00:00.001Z", runtime: lifecycleExecutionRuntimeFromStore(store)
        });
        const path = result.relations.find((entry) => entry.registryId === "table:approval_requests")!.paths[0]!;
        expect(path.lastAttempt?.outcome).toBe("failed");
        expect(path.lastTerminal?.outcome).toBe("failed");
      }
    }
  });

  it("keeps a stale storage capture stale when fresh eligible-row metrics arrive", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { metricKey: "lifecycle.entry.logical_bytes", dims: { registryId: "table:hook_events" }, value: 100_000, window: "point", recordedAt: "2026-10-01T00:00:00Z" },
      { metricKey: "lifecycle.entry.eligible_rows", dims: { registryId: "table:hook_events" }, value: 10, window: "plan", recordedAt: NOW }
    ]);
    expect(relation(store, "table:hook_events").growth).toMatchObject({ freshness: "stale", costRecordedAt: "2026-10-01T00:00:00.000Z" });
  });

  it("the actual SQLite janitor reports hosted maintenance unavailable while local terminal effects remain local", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-lifecycle-readout-"));
    const store = new SqliteHubStore(createDemoDataset(), join(directory, "store.sqlite"));
    try {
      const planned = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "sqlite-readout" });
      await applyJanitorPlanOnStore(store, { ...SCOPE, now: NOW, planId: planned.plan.id, planHash: planned.plan.hash });
      const result = computeLifecycleExecutionReadout(store.snapshot(), SCOPE, { now: NOW, runtime: lifecycleExecutionRuntimeFromStore(store) });
      expect(result.runtime).toEqual({ backendKind: "sqlite", hostedSql: "unavailable", benchSpanRetention: "unavailable" });
      expect(result.relations.find((entry) => entry.registryId === "table:policy_decision_events")!.paths[0]).toMatchObject({
        availability: "unavailable", terminalFreshness: "missing", lastAttempt: { outcome: "unavailable", terminalAttempted: false }
      });
      expect(result.relations.find((entry) => entry.registryId === "table:approval_requests")!.paths[0]!.lastTerminal).toMatchObject({ backendKind: "sqlite", storagePlane: "local-runtime" });
      expect(result.summary.byStoragePlane["hosted-postgres"].removedRows).toBe(0);
      expect(store.snapshot().approvals.length).toBe(createDemoDataset().approvals.length);
    } finally {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports an actual frozen payload removal and preserves settlement and repair accounting", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    vi.setSystemTime(new Date("2026-09-01T00:00:00Z"));
    const payload = encryptPayload({ ...SCOPE, resourceType: "provider-response", plaintext: "offline fixture payload",
      keyRecord: store.snapshot().keyRecords.find((key) => key.id === "key_project_serai")!, expiresAt: "2026-10-01T00:00:00Z" });
    store.appendEncryptedPayload(payload);
    vi.setSystemTime(new Date(NOW));
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "readout-removal" });
    const result = await applyJanitorPlanOnStore(store, { ...SCOPE, now: NOW, planId: plan.id, planHash: plan.hash });
    expect(store.snapshot().encryptedPayloads.some((row) => row.id === payload.id)).toBe(false);
    expect(relation(store, "table:encrypted_payloads").paths[0]!.lastTerminal).toMatchObject({
      provenance: "item-receipt", executionId: result.execution.id, removedRows: 1, settledRows: 0, repairedRows: 0, estimatedReusableBytes: 4096
    });
    expect(read(store).summary.removedRows).toBe(1);
    expect(lifecycleTerminalEffects({ registryId: "table:workflow_tasks", operation: "repair-orphan-task-creation-receipts" }, {
      deleted: 0, compacted: 9, estimatedReusableBytes: 0
    })).toEqual({ removedRows: 0, settledRows: 0, repairedRows: 9, estimatedReusableBytes: 0 });
  });

  it("anchors scheduled outcomes to their real apply receipt and leaves an evicted receipt missing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({ ...WORKSPACE, name: "Fixture maintenance", targetKind: "janitor",
      intervalMinutes: 1440, nextRunAt: NOW }).schedule;
    const run = await runWorkflowScheduleNowViaStore(store, { ...WORKSPACE, scheduleId: schedule.id, now: NOW });
    const result = computeLifecycleExecutionReadout(store.snapshot(), WORKSPACE, { now: NOW, runtime: lifecycleExecutionRuntimeFromStore(store) });
    expect(result.schedules).toContainEqual(expect.objectContaining({ scheduleId: schedule.id,
      executionId: run.lifecycleExecution!.id, receiptId: run.receipt!.id, status: "partial" }));
    store.snapshot().receipts = store.snapshot().receipts.filter((receipt) => receipt.id !== run.receipt!.id);
    expect(computeLifecycleExecutionReadout(store.snapshot(), WORKSPACE, { now: NOW }).schedules[0]!.status).toBe("missing");
  });

  it("caps local observation work, never persists a truncated baseline, and keeps backend histories apart", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    recordLifecycleHealthOnStore(store, { ...SCOPE, now: "2026-10-08T12:00:00Z" });
    expect(store.snapshot().metricSnapshots.some((metric) => metric.metricKey === LIFECYCLE_RUNTIME_ROWS_METRIC)).toBe(true);
    const complete = read(store).relations.find((entry) => entry.registryId === "table:tool_call_receipts")!.localRuntime!;
    expect(complete.loadedRowChange).toBeGreaterThan(0);
    const limited = computeLifecycleExecutionReadout(store.snapshot(), SCOPE, { now: NOW, runtime: lifecycleExecutionRuntimeFromStore(store), localRowLimit: 1 });
    const receipts = limited.relations.find((entry) => entry.registryId === "table:tool_call_receipts")!.localRuntime!;
    expect(receipts).toMatchObject({ coverage: "truncated", scannedRows: 1, logicalBytes: null });
    expect(receipts.loadedRowChange).toBeUndefined();
    const otherBackend = computeLifecycleExecutionReadout(store.snapshot(), SCOPE, { now: NOW,
      runtime: { backendKind: "sqlite", hostedSql: "unavailable", benchSpanRetention: "unavailable" } });
    expect(otherBackend.relations.find((entry) => entry.registryId === "table:tool_call_receipts")!.localRuntime!.loadedRowChange).toBeUndefined();
  });

  it("keeps foreign-scope terminal receipts outside both relation and aggregate outcomes", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await runJanitorOnStore(store, { ...SCOPE, now: NOW, dryRun: false });
    const result = computeLifecycleExecutionReadout(store.snapshot(), WORKSPACE, { now: NOW, runtime: lifecycleExecutionRuntimeFromStore(store) });
    expect(result.summary.settledRows).toBe(0);
    expect(result.relations.find((entry) => entry.registryId === "table:approval_requests")!.paths[0]!.lastTerminal).toBeUndefined();
  });

  it("prices only the affected relation count from SQL apply summaries", () => {
    expect(lifecycleSqlAffectedRows("bench", { bench_latency_spans: 40, rollup_rows: 16,
      error_sample_rows: 3, net_row_delta: -24, invalid_rows: 7 })).toBe(40);
    expect(lifecycleSqlAffectedRows("events", { hook_events: 4, war_room_events: 2 })).toBe(4);
    expect(() => lifecycleSqlAffectedRows("bench", { rollup_rows: 16, eligible_rows: 40 })).toThrow(/did not report/);
    expect(() => lifecycleSqlAffectedRows("bench", -1)).toThrow(/did not report/);
  });

  it("exposes an instrumentation gap for every executable selector not covered by this reader", () => {
    const result = read(new InMemoryHubStore(createDemoDataset()));
    for (const entry of result.relations.filter((candidate) => candidate.disposition === "executable")) {
      expect(entry.executionCoverage === "instrumented" || entry.uncoveredSelectors.length > 0).toBe(true);
      if (entry.executionCoverage === "instrumented") expect(entry.paths.length).toBeGreaterThan(0);
    }
    expect(result.summary.uninstrumentedRelations).toBe(result.relations.filter((entry) => entry.executionCoverage === "missing-instrumentation").length);
  });

  it("does not attribute an imported in-memory terminal receipt to SQLite", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await runJanitorOnStore(store, { ...SCOPE, now: NOW, dryRun: false });
    const result = computeLifecycleExecutionReadout(store.snapshot(), SCOPE, { now: NOW,
      runtime: { backendKind: "sqlite", hostedSql: "unavailable", benchSpanRetention: "unavailable" } });
    const approval = result.relations.find((entry) => entry.registryId === "table:approval_requests")!.paths[0]!;
    expect(approval.lastAttempt!.backendKind).toBe("in-memory");
    expect(approval.lastTerminal).toBeUndefined();
    expect(approval.terminalFreshness).toBe("missing");
  });

  it("requires terminal SQL evidence for the accumulating system relation, not another successful SQL item", async () => {
    // These are canonical receipt fixtures for the pure read model, not a SQL executor double.
    for (const successfulRegistryId of ["table:policy_decision_events", "table:agent_enrollments"]) {
      const store = new InMemoryHubStore(createDemoDataset());
      const base = (await planJanitorOnStore(store, { ...WORKSPACE, now: NOW,
        authority: { kind: "system-maintenance", authorityId: `system-maintenance:${SCOPE.actorId}` },
        trustedSystemMaintenanceActorId: SCOPE.actorId, idempotencyKey: `source-${successfulRegistryId}` })).plan;
      assertCurrentLifecyclePlan(base);
      const plan = buildLifecyclePlan({ ...base, planId: `fixture-${successfulRegistryId}`,
        idempotencyKey: `terminal-${successfulRegistryId}`,
        items: base.items.map((item) => ({ ...item, applyEnabled: item.registryId === successfulRegistryId })) });
      appendLifecyclePlan(store, plan);
      appendLifecycleExecution(store, {
        id: `execution-${successfulRegistryId}`, planId: plan.id, planHash: plan.hash,
        policyVersion: plan.policyVersion, policyHash: plan.policyHash,
        scope: plan.scope, actorId: SCOPE.actorId, status: "succeeded", startedAt: NOW, completedAt: NOW,
        items: plan.items.map((item) => ({ planItemId: item.id, registryId: item.registryId,
          deleted: 0, compacted: 0, skipped: 0, blocked: 0, failed: 0, estimatedReusableBytes: 0 })),
        totals: { deleted: 0, compacted: 0, skipped: 0, blocked: 0, failed: 0, estimatedReusableBytes: 0 }
      });
      expect(computeLifecycleHealth(store.snapshot(), WORKSPACE, { now: NOW,
        entryHealth: [{ registryId: "table:agent_enrollments", rows: 100, recordedAt: NOW }] }).outcome!.systemMaintenanceCadence)
        .toBe(successfulRegistryId === "table:agent_enrollments" ? "observed" : "stale");
    }
  });
});
