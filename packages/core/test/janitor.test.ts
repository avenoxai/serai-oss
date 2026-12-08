import "../src/scheduler-runners.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import {
  createLifecycleHold,
  listLifecycleExecutions,
  releaseLifecycleHold,
  type LifecycleExecution,
  type LifecyclePlan
} from "../src/data-lifecycle/plan.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "../src/data-lifecycle/policy.js";
import {
  applyJanitorPlanOnStore,
  planJanitorOnStore,
  runJanitorOnStore,
  SYSTEM_MAINTENANCE_ACTOR_ENV,
  trustedSystemMaintenanceAuthority,
  type RunJanitorDatabaseStepInput
} from "../src/janitor.js";
import { createDemoDataset } from "../src/fixtures.js";
import { encryptPayload } from "../src/encryption.js";
import { createReceipt, hashReceipt, sha256 } from "../src/receipt.js";
import { runDueWorkflowSchedulesViaStore, runWorkflowScheduleNowViaStore } from "../src/scheduler.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HubDataset, ToolCallReceipt } from "../src/types.js";

const NOW = "2026-07-11T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const REQUEST_FINGERPRINT_VERSION = "janitor-plan-request.v1";
const SYSTEM_AUTHORITY = {
  authority: {
    kind: "system-maintenance" as const,
    authorityId: `system-maintenance:${SCOPE.actorId}`
  },
  trustedSystemMaintenanceActorId: SCOPE.actorId
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function storeWithExpiredSweepCandidates(
  open?: (dataset: HubDataset) => InMemoryHubStore
): InMemoryHubStore {
  const dataset = createDemoDataset();
  // Mint the approval under a backdated clock so its ttl-derived expiresAt
  // (2026-07-10T11:00Z) is already past when the janitor runs at NOW.
  vi.setSystemTime(new Date("2026-07-10T10:00:00.000Z"));
  const plan = createApprovalPlan({
    ...SCOPE,
    toolName: "github.delete_branch",
    reason: "Operator requested a bounded cleanup.",
    riskLevel: "destructive",
    input: { branch: "fixture-branch" },
    ttlMinutes: 60
  });
  vi.setSystemTime(new Date(NOW));
  let store: InMemoryHubStore;
  if (open) {
    // A file-backed store enforces the approval's references, which this bare plan does not carry;
    // it gets only the delegation candidates below.
    store = open(dataset);
  } else {
    dataset.approvals.push(plan.approval);
    store = new InMemoryHubStore(dataset);
  }
  const delegated = store.delegateTask({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: "agent_claude_code",
    surface: "claude-code",
    instructions: "Exercise the janitor delegation expiry path.",
    source: "janitor-test",
    assignedActorId: SCOPE.actorId,
    assignedSurface: SCOPE.surface,
    now: "2026-07-10T10:00:00.000Z"
  });
  store.askDelegationQuestion({
    ...SCOPE,
    taskId: delegated.task.id,
    body: "Which bounded cleanup mode should the fixture use?",
    options: ["bounded", "skip"],
    proposedDefault: "bounded",
    ttlMinutes: 5,
    now: "2026-07-10T10:00:00.000Z"
  });
  return store;
}

function rpcPlanningStore(dataset: HubDataset) {
  const store = new InMemoryHubStore(dataset) as InMemoryHubStore & {
    capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
    runJanitorRpc: ReturnType<typeof vi.fn>;
  };
  Object.defineProperty(store, "capabilities", {
    value: {
      backendKind: "supabase",
      approvalReservationAtomicity: "durable-global-linearizable",
      workflowClaimAtomicity: "durable-global-linearizable",
      triggerDispatchAtomicity: "durable-global-linearizable"
    }
  });
  store.runJanitorRpc = vi.fn(async (input: { step: string }) => ({
    eligible_rows: 0,
    blocked_rows: 0,
    rollup_groups: input.step === "bench" ? 1 : 0,
    coverage_hash: ({ policy: "a", bench: "b", events: "c", enrollments: "d" } as Record<string, string>)[input.step]!.repeat(64)
  }));
  return store;
}

function rebindStoredPlanIdentity(
  store: InMemoryHubStore,
  plan: LifecyclePlan,
  identity: { policyVersion?: string; policyHash?: string }
): LifecyclePlan {
  const {
    hash: _hash,
    policyVersion: _policyVersion,
    policyHash: _policyHash,
    requestFingerprintVersion: _requestFingerprintVersion,
    requestFingerprint: _requestFingerprint,
    ...rest
  } = plan;
  const requestBinding = identity.policyHash === undefined ? {} : {
    requestFingerprintVersion: plan.requestFingerprintVersion,
    requestFingerprint: plan.requestFingerprint
  };
  const payload = { ...rest, ...identity, ...requestBinding };
  const rebound = { ...payload, hash: sha256(payload) } as LifecyclePlan;
  replaceStoredPlanReceipt(store, plan.id, rebound);
  return rebound;
}

function replaceStoredPlanReceipt(store: InMemoryHubStore, priorPlanId: string, plan: LifecyclePlan): ToolCallReceipt {
  const requestBound = plan as LifecyclePlan & {
    requestFingerprintVersion?: string;
    requestFingerprint?: string;
  };
  const hasRequestBinding = typeof requestBound.requestFingerprintVersion === "string" &&
    typeof requestBound.requestFingerprint === "string";
  const replacement = createReceipt({
    id: plan.id,
    workspaceId: plan.scope.workspaceId,
    projectId: plan.scope.projectId,
    actorId: plan.actorId,
    toolName: "hub_lifecycle_plan",
    riskLevel: "read",
    status: "planned",
    idempotencyKey: plan.idempotencyKey,
    outputHash: plan.hash,
    input: {
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      ...(hasRequestBinding ? {
        requestFingerprintVersion: requestBound.requestFingerprintVersion,
        requestFingerprint: requestBound.requestFingerprint
      } : {}),
      authority: plan.authority.kind,
      scope: plan.scope,
      itemSelectorHashes: plan.items.map((item) => item.selectorHash)
    },
    metadata: {
      lifecyclePlan: plan,
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      ...(hasRequestBinding ? {
        requestFingerprintVersion: requestBound.requestFingerprintVersion,
        requestFingerprint: requestBound.requestFingerprint
      } : {})
    }
  });
  const receiptIndex = store.snapshot().receipts.findIndex((candidate) => candidate.id === priorPlanId);
  store.snapshot().receipts[receiptIndex] = replacement;
  return replacement;
}

class KeyHydratingStore extends InMemoryHubStore {
  readonly keyedLoads: Array<{
    workspaceId: string;
    projectId?: string;
    actorId: string;
    sessionId?: string;
    idempotencyKey: string;
  }> = [];

  constructor(dataset: HubDataset, private readonly hydratedReceipts: Map<string, ToolCallReceipt>) {
    super(dataset);
  }

  async ensureReceiptLoadedByIdempotencyKey(scope: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    sessionId?: string;
    idempotencyKey: string;
  }): Promise<ToolCallReceipt | undefined> {
    this.keyedLoads.push(scope);
    return this.hydratedReceipts.get(scope.idempotencyKey);
  }
}

describe("runJanitorOnStore", () => {
  it("isolates a failed database step and reports its failure without suppressing later steps", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc(input: { step: string; dryRun: boolean }): Promise<Record<string, number | string | boolean>>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    const called: string[] = [];
    store.runJanitorRpc = async ({ step }) => {
      called.push(step);
      if (step === "policy") throw new Error("policy plan exploded");
      return {
        eligible_rows: 0,
        blocked_rows: 0,
        rollup_groups: step === "bench" ? 1 : 0,
        coverage_hash: step.repeat(64).slice(0, 64)
      };
    };

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      projectId: undefined,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated",
      dryRun: true,
      now: NOW
    });

    expect(called).toEqual(["policy", "bench", "events", "enrollments"]);
    expect(result.steps[0]).toMatchObject({
      step: "policy",
      status: "failed",
      reason: "policy plan exploded",
      result: { failed: "database-step-failed", reason: "policy plan exploded" },
      receipt: { status: "failed", metadata: { janitorStepStatus: "failed" } }
    });
    expect(result.steps.slice(1, 4).map((step) => step.status)).toEqual([
      "succeeded", "succeeded", "succeeded"
    ]);
  });

  it("freezes the same dry-run candidates before every dryRun:false database apply", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc(input: {
        step: "policy" | "bench" | "events" | "enrollments";
        dryRun: boolean;
        cutoff?: string;
        observedThrough?: string;
        selectorHash?: string;
        coverageHash?: string;
      }): Promise<number | Record<string, number | string | boolean>>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    const calls: Array<{
      step: "policy" | "bench" | "events" | "enrollments";
      dryRun: boolean;
      cutoff?: string;
      observedThrough?: string;
      selectorHash?: string;
      coverageHash?: string;
    }> = [];
    const hashes = {
      policy: "a".repeat(64),
      bench: "b".repeat(64),
      events: "c".repeat(64),
      enrollments: "d".repeat(64)
    };
    store.runJanitorRpc = async (input) => {
      calls.push(input);
      if (!input.dryRun) {
        if (!input.cutoff || !input.observedThrough || !input.selectorHash || !input.coverageHash) {
          throw new Error("apply received an unfrozen selector");
        }
        return 1;
      }
      return {
        eligible_rows: 1,
        blocked_rows: 0,
        rollup_groups: input.step === "bench" ? 1 : 0,
        coverage_hash: hashes[input.step]
      };
    };

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      projectId: undefined,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated",
      dryRun: false,
      now: NOW
    });

    const plans = calls.filter((call) => call.dryRun);
    const applies = calls.filter((call) => !call.dryRun);
    expect(plans.map((call) => call.step)).toEqual(["policy", "bench", "events", "enrollments"]);
    expect(applies.map((call) => call.step)).toEqual(["policy", "bench", "events", "enrollments"]);
    expect(applies.every((call) =>
      call.observedThrough === NOW &&
      call.coverageHash === hashes[call.step] &&
      call.selectorHash?.length === 64 &&
      Boolean(call.cutoff)
    )).toBe(true);
    expect(result.steps.slice(0, 4).map((step) => step.status)).toEqual([
      "succeeded", "succeeded", "succeeded", "succeeded"
    ]);
  });

  it("derives system authority only from explicit intent plus the exact trusted actor", () => {
    expect(trustedSystemMaintenanceAuthority(
      SCOPE.actorId,
      SCOPE.actorId,
      false
    )).toBeUndefined();
    expect(() => trustedSystemMaintenanceAuthority(
      SCOPE.actorId,
      "agent_someone_else",
      true
    )).toThrow(new RegExp(SYSTEM_MAINTENANCE_ACTOR_ENV));
    expect(trustedSystemMaintenanceAuthority(
      SCOPE.actorId,
      SCOPE.actorId,
      true
    )).toEqual(SYSTEM_AUTHORITY);
  });

  it("defaults to dry-run, skips SQL honestly, preserves domain state, and receipts every step", async () => {
    const store = storeWithExpiredSweepCandidates();
    const before = store.snapshot().approvals.map((item) => ({ id: item.id, status: item.status }));
    const beforeMessages = store.snapshot().delegationMessages.map((item) => ({ id: item.id, status: item.status }));

    const result = await runJanitorOnStore(store, { ...SCOPE, now: NOW });

    expect(result).toMatchObject({
      dryRun: true,
      benchRetentionDays: 14,
      eventRetentionDays: 90,
      enrollmentGraceMinutes: 1440
    });
    expect(result.steps.map((step) => step.step)).toEqual([
      "policy", "bench", "events", "enrollments", "approvals", "delegations", "fleet-reap"
    ]);
    expect(result.steps.slice(0, 4).map((step) => step.result)).toEqual(
      Array.from({ length: 4 }, () => ({ skipped: "backend-has-no-sql" }))
    );
    // Two expired-approval candidates: the demo dataset ships one stale pending approval
    // and the fixture mints a second (backdated, ttl-expired) — both must be counted.
    expect(result.steps.find((step) => step.step === "approvals")?.result).toEqual({ candidates: 2 });
    expect(result.steps.find((step) => step.step === "delegations")?.result).toEqual({ candidates: 1 });
    expect(store.snapshot().approvals.map((item) => ({ id: item.id, status: item.status }))).toEqual(before);
    expect(store.snapshot().delegationMessages.map((item) => ({ id: item.id, status: item.status }))).toEqual(beforeMessages);
    expect(result.steps.every((step, index) =>
      index === 0 || step.receipt.metadata?.previousStepReceiptId === result.steps[index - 1]!.receipt.id
    )).toBe(true);
    expect(result.steps.every((step) => step.receipt.riskLevel === "read")).toBe(true);
  });

  it("applies the existing approval sweep while keeping fleet reap report-only", async () => {
    const store = storeWithExpiredSweepCandidates();
    const result = await runJanitorOnStore(store, { ...SCOPE, dryRun: false, now: NOW });

    expect(store.snapshot().approvals.some((item) => item.status === "expired")).toBe(true);
    expect(result.steps.find((step) => step.step === "approvals")?.result).toMatchObject({ expired: 2 });
    expect(result.steps.find((step) => step.step === "delegations")?.result).toMatchObject({ expired: 1 });
    expect(store.snapshot().delegationMessages.some((item) => item.status === "expired")).toBe(true);
    expect(result.fleetReap.dryRun).toBe(true);
    expect(result.steps.every((step) => step.receipt.riskLevel === "write")).toBe(true);
  });

  it("isolates a throwing approval sweep from the delegation and fleet-reap steps", async () => {
    const store = storeWithExpiredSweepCandidates();
    // expireApproval is reached ONLY by the approval sweep, so this fails exactly one step.
    Object.defineProperty(store, "expireApproval", {
      configurable: true,
      value: () => {
        throw new Error("approval expiry exploded");
      }
    });

    const result = await runJanitorOnStore(store, { ...SCOPE, dryRun: false, now: NOW });

    expect(result.steps.find((step) => step.step === "approvals")).toMatchObject({
      status: "failed",
      reason: "approval expiry exploded",
      result: { failed: "approval-sweep-failed", reason: "approval expiry exploded" },
      receipt: { status: "failed", metadata: { janitorStep: "approvals", janitorStepStatus: "failed" } }
    });
    // The later lanes still ran and still did their work.
    expect(result.steps.find((step) => step.step === "delegations")).toMatchObject({
      status: "succeeded",
      result: { expired: 1 }
    });
    expect(store.snapshot().delegationMessages.some((item) => item.status === "expired")).toBe(true);
    expect(result.steps.find((step) => step.step === "fleet-reap")?.status).toBe("succeeded");
    expect(result.fleetReap.dryRun).toBe(true);
    expect(result.steps.map((step) => step.step)).toEqual([
      "policy", "bench", "events", "enrollments", "approvals", "delegations", "fleet-reap"
    ]);
    // The receipt chain stays unbroken across the failed step.
    expect(result.steps.every((step, index) =>
      index === 0 || step.receipt.metadata?.previousStepReceiptId === result.steps[index - 1]!.receipt.id
    )).toBe(true);
  });

  it("isolates a throwing delegation sweep from the fleet-reap step", async () => {
    const store = storeWithExpiredSweepCandidates();
    // appendDelegationMessage is reached ONLY by the delegation-question finalize path.
    Object.defineProperty(store, "appendDelegationMessage", {
      configurable: true,
      value: () => {
        throw new Error("delegation expiry exploded");
      }
    });

    const result = await runJanitorOnStore(store, { ...SCOPE, dryRun: false, now: NOW });

    expect(result.steps.find((step) => step.step === "approvals")).toMatchObject({
      status: "succeeded",
      result: { expired: 2 }
    });
    expect(result.steps.find((step) => step.step === "delegations")).toMatchObject({
      status: "failed",
      reason: "delegation expiry exploded",
      result: { failed: "delegation-sweep-failed", reason: "delegation expiry exploded" },
      receipt: { status: "failed", metadata: { janitorStep: "delegations", janitorStepStatus: "failed" } }
    });
    expect(result.steps.find((step) => step.step === "fleet-reap")?.status).toBe("succeeded");
    expect(result.fleetReap.scanned).toBeGreaterThanOrEqual(0);
  });

  it("reports a throwing fleet reap as a failed step with an empty, non-fabricated aggregate", async () => {
    const store = storeWithExpiredSweepCandidates();
    const realSnapshot = store.snapshot.bind(store);
    const realAppendReceipt = store.appendReceipt.bind(store);
    // The report-only reap is the only snapshot reader left once the delegations step receipt
    // has landed, so arming there fails exactly the fleet-reap step.
    let armed = false;
    Object.defineProperty(store, "appendReceipt", {
      configurable: true,
      value: (receipt: ToolCallReceipt) => {
        const appended = realAppendReceipt(receipt);
        if (receipt.metadata?.janitorStep === "delegations") armed = true;
        return appended;
      }
    });
    Object.defineProperty(store, "snapshot", {
      configurable: true,
      value: () => {
        if (armed) throw new Error("fleet reap snapshot exploded");
        return realSnapshot();
      }
    });

    const result = await runJanitorOnStore(store, { ...SCOPE, dryRun: false, now: NOW });

    expect(result.steps.slice(4, 6).map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    expect(result.steps.find((step) => step.step === "fleet-reap")).toMatchObject({
      status: "failed",
      reason: "fleet reap snapshot exploded",
      result: { failed: "fleet-reap-failed", reason: "fleet reap snapshot exploded" },
      receipt: { status: "failed", metadata: { janitorStep: "fleet-reap", janitorStepStatus: "failed" } }
    });
    // Nothing was scanned, so nothing is claimed — the failure is not dressed up as a clean run.
    expect(result.fleetReap).toMatchObject({
      dryRun: true,
      scanned: 0,
      reapable: 0,
      reaped: 0,
      ids: [],
      candidates: [],
      settlements: [],
      abandonable: [],
      abandonedTaskIds: [],
      held: 0
    });
  });

  it("rejects invalid retention knobs before minting a receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;
    await expect(runJanitorOnStore(store, { ...SCOPE, benchRetentionDays: -1 })).rejects.toThrow(/benchRetentionDays/);
    await expect(runJanitorOnStore(store, { ...SCOPE, eventRetentionDays: 0 })).rejects.toThrow(/zero-day/);
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  describe("numeric boundaries", () => {
    const retentionFields = ["benchRetentionDays", "eventRetentionDays", "enrollmentGraceMinutes"] as const;

    it.each(retentionFields.flatMap((field) =>
      [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER].flatMap((value) =>
        [true, false].map((dryRun) => ({ field, value, dryRun })))
    ))("rejects run $field=$value (dryRun=$dryRun) before any mutation", async ({ field, value, dryRun }) => {
      const store = storeWithExpiredSweepCandidates();
      const before = structuredClone(store.snapshot());
      const error = await runJanitorOnStore(store, { ...SCOPE, projectId: undefined, ...SYSTEM_AUTHORITY, now: NOW, dryRun, [field]: value })
        .then(() => undefined, (caught: unknown) => caught);
      expect(store.snapshot()).toEqual(before);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RangeError);
      expect((error as Error).message).toContain(field);
    });

    it.each([...retentionFields, "expiresInMinutes" as const].flatMap((field) =>
      [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER].map((value) => ({ field, value }))
    ))("rejects plan $field=$value with a named validation error before any mutation", async ({ field, value }) => {
      const store = storeWithExpiredSweepCandidates();
      const before = structuredClone(store.snapshot());
      const error = await planJanitorOnStore(store, { ...SCOPE, now: NOW, [field]: value })
        .then(() => undefined, (caught: unknown) => caught);
      expect(store.snapshot()).toEqual(before);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RangeError);
      expect((error as Error).message).toContain(field);
    });

    it.each([...retentionFields, "expiresInMinutes" as const])("preserves zero rejection for %s", async (field) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = structuredClone(store.snapshot());
      await expect(planJanitorOnStore(store, { ...SCOPE, now: NOW, [field]: 0 })).rejects.toThrow(/zero-day/);
      expect(store.snapshot()).toEqual(before);
    });

    it.each([
      ["benchRetentionDays", 86_400_000],
      ["eventRetentionDays", 86_400_000],
      ["enrollmentGraceMinutes", 60_000]
    ] as const)("accepts the last representable %s and rejects one unit more", async (field, unitMs) => {
      const max = Math.floor((Date.parse(NOW) + 8_640_000_000_000_000) / unitMs);
      const store = new InMemoryHubStore(createDemoDataset());
      const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, [field]: max });
      expect(plan.expiresAt).toBe("2026-07-11T12:15:00.000Z");
      const before = structuredClone(store.snapshot());
      await expect(planJanitorOnStore(store, { ...SCOPE, now: NOW, [field]: max + 1 }))
        .rejects.toThrow(`${field} must produce a representable date`);
      expect(store.snapshot()).toEqual(before);
    });

    it("validates expiry at the date boundary relative to the requested clock", async () => {
      const max = (8_640_000_000_000_000 - Date.parse(NOW)) / 60_000;
      const store = new InMemoryHubStore(createDemoDataset());
      const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, expiresInMinutes: max });
      expect(plan.expiresAt).toBe("+275760-09-13T00:00:00.000Z");
      const before = structuredClone(store.snapshot());
      for (const options of [
        { now: NOW, expiresInMinutes: max + 1 },
        { now: "2026-07-11T12:01:00.000Z", expiresInMinutes: max }
      ]) {
        await expect(planJanitorOnStore(store, { ...SCOPE, ...options }))
          .rejects.toThrow("expiresInMinutes must produce a representable date");
        expect(store.snapshot()).toEqual(before);
      }
    });

    it("preserves representable values above 100000 without a policy cap", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const options = { ...SCOPE, now: NOW, benchRetentionDays: 100001, eventRetentionDays: 100001, enrollmentGraceMinutes: 100001 };
      const run = await runJanitorOnStore(store, options);
      expect(run.benchRetentionDays).toBe(100001);
      const { plan } = await planJanitorOnStore(store, { ...options, expiresInMinutes: 100001 });
      expect(plan.expiresAt).toBe(new Date(Date.parse(NOW) + 100001 * 60_000).toISOString());
    });
  });

  it.each([
    ["2026-10-05T10:00:00Z", "2026-10-05T10:00:00.000Z"],
    ["2026-10-05T13:00:00+03:00", "2026-10-05T10:00:00.000Z"],
    ["2026-10-05T05:00:00.125-05:00", "2026-10-05T10:00:00.125Z"],
    ["2026-10-05T13:00:00+0300", "2026-10-05T10:00:00.000Z"],
    ["2026-10-05t10:00z", "2026-10-05T10:00:00.000Z"],
    ["2026-10-05T10:00:00.123456789Z", "2026-10-05T10:00:00.123Z"]
  ])("accepts zoned ISO janitor clock %s and canonicalizes it", async (input, canonical) => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await runJanitorOnStore(store, { ...SCOPE, now: input });

    expect(result.now).toBe(canonical);
    expect(result.steps).not.toHaveLength(0);
    for (const step of result.steps) {
      expect(step.receipt.startedAt).toBe(new Date(step.receipt.startedAt).toISOString());
    }
  });

  it.each([
    "yesterday",
    "2026-10-05",
    "1700000000000",
    "Mon Oct 05 2026",
    "2026-02-30T10:00:00Z",
    "2026-10-05 10:00:00Z",
    "2026-10-05T10:00:00",
    "2026-10-05T24:00:00Z",
    "2026-10-05T10:00:00+24:00",
    " 2026-10-05T10:00:00Z",
    ""
  ])("rejects invalid janitor clock %s before minting receipts", async (now) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;

    await expect(runJanitorOnStore(store, { ...SCOPE, now })).rejects.toThrow(/Invalid janitor clock/);
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  it("blocks tenant authority from every global database step and receipts the authority boundary", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc(input: unknown): Promise<number>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    let calls = 0;
    store.runJanitorRpc = async () => {
      calls += 1;
      return 1;
    };

    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      authority: { kind: "tenant-lifecycle" }
    });

    expect(calls).toBe(0);
    expect(result.steps.slice(0, 4).map((step) => step.result)).toEqual(
      Array.from({ length: 4 }, () => ({ blocked: "system-maintenance-authority-required" }))
    );
    expect(result.steps.every((step) =>
      step.receipt.metadata?.lifecycleAuthority === "tenant-lifecycle" &&
      step.receipt.metadata?.lifecyclePolicyVersion === "data-lifecycle.v2"
    )).toBe(true);
  });

  it("allows an explicit workspace-global system authority and rejects project scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc(input: unknown): Promise<number>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    let calls = 0;
    store.runJanitorRpc = async () => {
      calls += 1;
      return 1;
    };

    // Subject is the authority boundary — that system-maintenance unlocks all four SQL-global
    // steps. Bench defaults to `blocked` now, so the mode is stated explicitly here; otherwise
    // this would silently degrade into a three-step assertion and stop covering bench at all.
    const result = await runJanitorOnStore(store, {
      ...SCOPE,
      projectId: undefined,
      benchPurge: "coverage-gated",
      ...SYSTEM_AUTHORITY
    });
    expect(calls).toBe(4);
    expect(result.steps[0]?.receipt.metadata).toMatchObject({
      lifecycleAuthority: "system-maintenance",
      lifecycleAuthorityId: `system-maintenance:${SCOPE.actorId}`,
      lifecycleScope: "workspace"
    });

    await expect(runJanitorOnStore(store, {
      ...SCOPE,
      ...SYSTEM_AUTHORITY
    })).rejects.toThrow(/cannot run with project scope/);
  });

  it("requires exact trusted runtime configuration instead of tenant role or fabricated authority", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      authority: SYSTEM_AUTHORITY.authority,
      now: NOW
    })).rejects.toThrow(/Tenant roles cannot grant global maintenance authority/);
    await expect(planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      authority: {
        kind: "system-maintenance",
        authorityId: "system-maintenance:fabricated"
      },
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      now: NOW
    })).rejects.toThrow(/must be derived from trusted runtime configuration/);

    const configuredViewer = "agent_readonly";
    await expect(planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: configuredViewer,
      authority: {
        kind: "system-maintenance",
        authorityId: `system-maintenance:${configuredViewer}`
      },
      trustedSystemMaintenanceActorId: configuredViewer,
      now: NOW,
      idempotencyKey: "configured-system-operator"
    })).resolves.toMatchObject({
      plan: {
        authority: {
          kind: "system-maintenance",
          authorityId: `system-maintenance:${configuredViewer}`
        },
        scope: { level: "system" }
      }
    });
  });
});

describe("frozen janitor plan/apply", () => {
  it("persists rows, byte estimates, selectors, scope, and the plan hash", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan, receipt } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-plan-fixture"
    });

    expect(plan).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      authority: { kind: "tenant-lifecycle" },
      scope: { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, level: "project" },
      totals: { eligibleRows: expect.any(Number), estimatedBytes: expect.any(Number) }
    });
    // Assert the composition, not just the count: a bare length pins nothing about WHICH
    // registry ids the frozen plan covers, and rots the moment the plan gains an item.
    expect([...new Set(plan.items.map((item) => item.registryId))].sort()).toEqual([
      "table:agent_enrollments",
      "table:approval_requests",
      "table:bench_latency_spans",
      "table:delegation_messages",
      "table:encrypted_payloads",
      "table:hook_events",
      "table:policy_decision_events",
      "table:runs",
      "table:workflow_tasks"
    ]);
    // Ten, not nine: table:bench_latency_spans carries two items since HUBREV-P9, the refused SQL
    // compactor and the bounded raw-span retention valve (off by default).
    expect(plan.items).toHaveLength(10);
    expect(plan.items.filter((item) => item.registryId === "table:bench_latency_spans").map((item) => item.operation).sort())
      .toEqual(["compact-raw-bench", "expire-raw-bench-window"]);
    expect(plan.items.every((item) =>
      item.selectorHash.length === 64 &&
      item.estimatedBytes !== null &&
      item.estimateStatus === "estimated"
    )).toBe(true);
    expect(plan.items.find((item) => item.registryId === "table:approval_requests")?.candidateIds)
      .toHaveLength(2);
    expect(receipt).toMatchObject({
      id: plan.id,
      toolName: "hub_lifecycle_plan",
      outputHash: plan.hash,
      status: "planned"
    });
    expect(receipt.inputHash).toBe(sha256({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: (plan as LifecyclePlan & { requestFingerprint: string }).requestFingerprint,
      authority: plan.authority.kind,
      scope: plan.scope,
      itemSelectorHashes: plan.items.map((item) => item.selectorHash)
    }));
    expect(receipt.metadata).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: (plan as LifecyclePlan & { requestFingerprint: string }).requestFingerprint
    });
    const lifecycleMetrics = store.snapshot().metricSnapshots.filter((snapshot) =>
      snapshot.runRef === plan.id && snapshot.metricKey.startsWith("lifecycle.entry.")
    );
    // Three per item, except the HUBREV-P9 retention item: `lifecycle.entry.*` is keyed by registry
    // id alone and the SQL compactor item already owns the bench_latency_spans series, so the
    // retention item reports under its own key instead.
    expect(lifecycleMetrics).toHaveLength((plan.items.length - 1) * 3);
    expect(store.snapshot().metricSnapshots.filter((snapshot) =>
      snapshot.runRef === plan.id && snapshot.metricKey === "lifecycle.bench_span_retention.eligible_rows"
    )).toHaveLength(1);
    const planMetricCount = store.snapshot().metricSnapshots.filter((snapshot) => snapshot.runRef === plan.id).length;
    expect(lifecycleMetrics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metricKey: "lifecycle.entry.eligible_rows",
        dims: { registryId: "table:approval_requests" },
        window: "plan"
      }),
      expect.objectContaining({
        metricKey: "lifecycle.entry.eligible_bytes",
        dims: { registryId: "table:approval_requests" },
        window: "plan"
      }),
      expect.objectContaining({
        metricKey: "lifecycle.entry.blocked_rows",
        dims: { registryId: "table:approval_requests" },
        window: "plan"
      })
    ]));
    const replay = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-plan-fixture"
    });
    expect(replay.existing).toBe(true);
    // A replay appends no metric at all.
    expect(store.snapshot().metricSnapshots.filter((snapshot) => snapshot.runRef === plan.id))
      .toHaveLength(planMetricCount);
  });

  it("point-loads an exact durable plan idempotency receipt before recomputing the plan", async () => {
    const source = storeWithExpiredSweepCandidates();
    const idempotencyKey = "janitor-durable-plan-replay";
    const original = await planJanitorOnStore(source, { ...SCOPE, now: NOW, idempotencyKey });
    const target = new KeyHydratingStore(
      createDemoDataset(),
      new Map([[idempotencyKey, original.receipt]])
    );
    const receiptCount = target.snapshot().receipts.length;

    const replay = await planJanitorOnStore(target, { ...SCOPE, now: NOW, idempotencyKey });

    expect(replay).toMatchObject({ existing: true, plan: { id: original.plan.id, hash: original.plan.hash } });
    expect(replay.receipt.id).toBe(original.receipt.id);
    expect(target.keyedLoads).toEqual([{
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: undefined,
      idempotencyKey
    }]);
    expect(target.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("replays an identical normalized request after dataset drift without replanning", async () => {
    const options = {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated" as const,
      benchRetentionDays: 14,
      eventRetentionDays: 90,
      enrollmentGraceMinutes: 1440,
      expiresInMinutes: 15,
      now: NOW,
      idempotencyKey: "janitor-request-fingerprint-drift"
    };
    const store = rpcPlanningStore(createDemoDataset());
    const original = await planJanitorOnStore(store, options);

    vi.setSystemTime(new Date("2026-07-10T10:00:00.000Z"));
    const driftedApproval = createApprovalPlan({
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      toolName: "github.delete_branch",
      reason: "Created after the frozen lifecycle request.",
      riskLevel: "destructive",
      input: { branch: "drifted-fixture" },
      ttlMinutes: 60
    }).approval;
    vi.setSystemTime(new Date(NOW));
    store.snapshot().approvals.push(driftedApproval);
    store.runJanitorRpc.mockClear();
    const before = {
      receipts: store.snapshot().receipts.length,
      metrics: store.snapshot().metricSnapshots.length,
      health: store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_lifecycle_health").length
    };

    const replay = await planJanitorOnStore(store, options);

    expect(replay).toMatchObject({
      existing: true,
      plan: { id: original.plan.id, hash: original.plan.hash },
      receipt: { id: original.receipt.id }
    });
    expect(store.runJanitorRpc).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(before.receipts);
    expect(store.snapshot().metricSnapshots).toHaveLength(before.metrics);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_lifecycle_health"))
      .toHaveLength(before.health);

    const freshDataset = createDemoDataset();
    freshDataset.approvals.push(structuredClone(driftedApproval));
    const fresh = await planJanitorOnStore(rpcPlanningStore(freshDataset), options);
    const originalApproval = original.plan.items.find((item) => item.registryId === "table:approval_requests")!;
    const freshApproval = fresh.plan.items.find((item) => item.registryId === "table:approval_requests")!;
    expect(freshApproval.candidateIds).not.toEqual(originalApproval.candidateIds);
    expect(freshApproval.selectorHash).not.toBe(originalApproval.selectorHash);
    expect(fresh.plan).toMatchObject({
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: (original.plan as LifecyclePlan & { requestFingerprint: string }).requestFingerprint
    });
  });

  it.each([
    ["benchPurge", { benchPurge: "coverage-gated" as const }],
    ["benchRetentionDays", { benchRetentionDays: 15 }],
    ["eventRetentionDays", { eventRetentionDays: 1 }],
    ["enrollmentGraceMinutes", { enrollmentGraceMinutes: 60 }]
  ])("rejects changed %s under the same key before planning or reuse", async (_label, changed) => {
    const store = rpcPlanningStore(createDemoDataset());
    const baseline = {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      benchPurge: "blocked" as const,
      benchRetentionDays: 14,
      eventRetentionDays: 90,
      enrollmentGraceMinutes: 1440,
      expiresInMinutes: 15,
      now: NOW,
      idempotencyKey: `janitor-request-change-${_label}`
    };
    const original = await planJanitorOnStore(store, baseline);
    store.runJanitorRpc.mockClear();
    const before = {
      receipts: store.snapshot().receipts.length,
      metrics: store.snapshot().metricSnapshots.length,
      planHash: original.plan.hash
    };

    await expect(planJanitorOnStore(store, { ...baseline, ...changed }))
      .rejects.toThrow(/request fingerprint|idempotency collision|re-plan required/i);
    expect(store.runJanitorRpc).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(before.receipts);
    expect(store.snapshot().metricSnapshots).toHaveLength(before.metrics);
    expect(store.snapshot().receipts.find((receipt) => receipt.id === original.plan.id)?.outputHash)
      .toBe(before.planHash);
  });

  it.each(["malformed", "different-session", "empty-session", "foreign-actor", "foreign-scope", "stale"] as const)(
    "fails closed on a %s point-loaded plan idempotency receipt before planning side effects",
    async (variant) => {
      const source = storeWithExpiredSweepCandidates();
      const idempotencyKey = `janitor-point-load-${variant}`;
      const original = await planJanitorOnStore(source, { ...SCOPE, now: NOW, idempotencyKey });
      let hydrated: ToolCallReceipt;
      if (variant === "malformed") {
        hydrated = createReceipt({
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          actorId: SCOPE.actorId,
          toolName: "hub_record_receipt",
          riskLevel: "read",
          status: "executed",
          idempotencyKey,
          input: { collision: true }
        });
      } else if (variant === "different-session") {
        hydrated = { ...original.receipt, sessionId: "session_other" };
      } else if (variant === "empty-session") {
        hydrated = { ...original.receipt, sessionId: "" };
      } else if (variant === "foreign-actor") {
        hydrated = { ...original.receipt, actorId: "agent_other" };
      } else if (variant === "foreign-scope") {
        hydrated = { ...original.receipt, workspaceId: "ws_other", projectId: "proj_other" };
      } else {
        const stale = rebindStoredPlanIdentity(source, original.plan, {
          policyVersion: "data-lifecycle.v1",
          policyHash: "f".repeat(64)
        });
        hydrated = source.snapshot().receipts.find((receipt) => receipt.id === stale.id)!;
      }
      const target = new KeyHydratingStore(
        createDemoDataset(),
        new Map([[idempotencyKey, hydrated]])
      );
      const before = {
        receipts: target.snapshot().receipts.length,
        metrics: target.snapshot().metricSnapshots.length
      };

      await expect(planJanitorOnStore(target, { ...SCOPE, now: NOW, idempotencyKey }))
        .rejects.toThrow(/idempotency.*collision|session|principal|scope|re-plan required/i);
      expect(target.snapshot().receipts).toHaveLength(before.receipts);
      expect(target.snapshot().metricSnapshots).toHaveLength(before.metrics);
    }
  );

  it("rejects an empty project on a hydrated workspace-scoped plan receipt", async () => {
    const source = storeWithExpiredSweepCandidates();
    const idempotencyKey = "janitor-point-load-empty-project";
    const original = await planJanitorOnStore(source, {
      ...SCOPE,
      projectId: undefined,
      now: NOW,
      idempotencyKey
    });
    const target = new KeyHydratingStore(
      createDemoDataset(),
      new Map([[idempotencyKey, { ...original.receipt, projectId: "" }]])
    );

    await expect(planJanitorOnStore(target, {
      ...SCOPE,
      projectId: undefined,
      now: NOW,
      idempotencyKey
    })).rejects.toThrow(/different principal|scope|session/i);
  });

  it("never replays a system plan into a tenant request sharing the same principal and key", async () => {
    const source = storeWithExpiredSweepCandidates();
    const idempotencyKey = "janitor-point-load-authority-alias";
    const system = await planJanitorOnStore(source, {
      ...SCOPE,
      projectId: undefined,
      ...SYSTEM_AUTHORITY,
      now: NOW,
      idempotencyKey
    });
    const target = new KeyHydratingStore(
      createDemoDataset(),
      new Map([[idempotencyKey, system.receipt]])
    );

    await expect(planJanitorOnStore(target, {
      ...SCOPE,
      projectId: undefined,
      authority: { kind: "tenant-lifecycle" },
      now: NOW,
      idempotencyKey
    })).rejects.toThrow(/authority|scope level|idempotency collision/i);
  });

  it("applies only frozen IDs, ignores a concurrent eligible insert, and replays idempotently", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-race-fixture"
    });

    vi.setSystemTime(new Date("2026-07-10T09:00:00.000Z"));
    const late = createApprovalPlan({
      ...SCOPE,
      toolName: "github.delete_branch",
      reason: "Inserted after lifecycle planning.",
      riskLevel: "destructive",
      input: { branch: "late-fixture" },
      ttlMinutes: 30
    }).approval;
    store.appendApproval(late);
    vi.setSystemTime(new Date(NOW));

    const first = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });
    const receiptCount = store.snapshot().receipts.length;
    const replay = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });

    expect(first.existing).toBe(false);
    expect(first.execution).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(first.receipt.inputHash).toBe(sha256({
      planId: first.execution.planId,
      planHash: first.execution.planHash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    }));
    expect(first.receipt.metadata).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(store.snapshot().receipts.filter((candidate) =>
      candidate.toolName === "hub_lifecycle_apply_item" &&
      candidate.metadata?.planId === plan.id
    ).every((candidate) =>
      candidate.inputHash === sha256({
        planId: candidate.metadata?.planId,
        planHash: candidate.metadata?.planHash,
        policyVersion: candidate.metadata?.policyVersion,
        policyHash: candidate.metadata?.policyHash,
        planItemId: candidate.metadata?.planItemId,
        registryId: candidate.metadata?.registryId
      }) &&
      candidate.metadata?.policyVersion === DATA_LIFECYCLE_POLICY_VERSION &&
      candidate.metadata?.policyHash === DATA_LIFECYCLE_POLICY_HASH
    )).toBe(true);
    expect(first.execution.items.find((item) => item.registryId === "table:approval_requests"))
      .toMatchObject({ deleted: 2, skipped: 0, failed: 0 });
    expect(store.snapshot().approvals.find((approval) => approval.id === late.id)?.status).toBe("pending");
    expect(replay.existing).toBe(true);
    expect(replay.execution.id).toBe(first.execution.id);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      actorId: "agent_claude_code",
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/different actor/);
    vi.setSystemTime(new Date("2026-07-24T12:02:00.000Z"));
    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: "2026-07-24T12:02:00.000Z"
    })).rejects.toThrow(/expired/);
  });

  it("point-loads an exact durable execution before any replayed lifecycle mutation", async () => {
    const source = storeWithExpiredSweepCandidates();
    const { plan, receipt: planReceipt } = await planJanitorOnStore(source, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-durable-apply-plan"
    });
    const first = await applyJanitorPlanOnStore(source, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });
    const applyKey = `lifecycle-apply:${plan.id}:${plan.hash}`;
    // The first apply also landed its post-apply health observation; it is durable, not hydrated.
    const healthKey = `lifecycle-apply-health:${first.execution.id}`;
    const firstHealth = source.snapshot().receipts.find((receipt) => receipt.idempotencyKey === healthKey);
    expect(firstHealth).toMatchObject({ toolName: "hub_lifecycle_health_snapshot", metadata: { lifecycleExecutionId: first.execution.id } });
    const dataset = createDemoDataset();
    dataset.receipts.push(planReceipt);
    const target = new KeyHydratingStore(dataset, new Map([[applyKey, first.receipt], [healthKey, firstHealth!]]));
    const approvalsBefore = target.snapshot().approvals.map((approval) => approval.status);
    const receiptCount = target.snapshot().receipts.length;

    const replay = await applyJanitorPlanOnStore(target, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });

    expect(replay).toMatchObject({ existing: true, execution: { id: first.execution.id } });
    expect(target.keyedLoads).toContainEqual({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: undefined,
      idempotencyKey: applyKey
    });
    expect(target.keyedLoads).toContainEqual({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: undefined,
      idempotencyKey: healthKey
    });
    expect(target.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(target.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("resumes a durable execution's missing post-apply health exactly once, without replaying its mutations", async () => {
    const source = storeWithExpiredSweepCandidates();
    const { plan, receipt: planReceipt } = await planJanitorOnStore(source, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-durable-apply-health-missing"
    });
    const first = await applyJanitorPlanOnStore(source, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
    const applyKey = `lifecycle-apply:${plan.id}:${plan.hash}`;
    const dataset = createDemoDataset();
    dataset.receipts.push(planReceipt);
    // The execution is durable; its health observation never landed.
    const target = new KeyHydratingStore(dataset, new Map([[applyKey, first.receipt]]));
    const approvalsBefore = target.snapshot().approvals.map((approval) => approval.status);
    const healthOf = () => target.snapshot().receipts.filter((receipt) =>
      receipt.idempotencyKey === `lifecycle-apply-health:${first.execution.id}`
    );

    const replay = await applyJanitorPlanOnStore(target, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });

    expect(replay).toMatchObject({ existing: true, execution: { id: first.execution.id } });
    expect(target.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(healthOf()).toHaveLength(1);
    expect(healthOf()[0]).toMatchObject({ toolName: "hub_lifecycle_health_snapshot", completedAt: first.execution.completedAt });
    const afterResume = target.snapshot().receipts.length;
    await applyJanitorPlanOnStore(target, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
    expect(target.snapshot().receipts).toHaveLength(afterResume);
  });

  it("rejects a coherently bound but semantically impossible execution before mutation", async () => {
    const source = storeWithExpiredSweepCandidates();
    const { plan, receipt: planReceipt } = await planJanitorOnStore(source, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-malformed-execution-plan"
    });
    const malformed: LifecycleExecution = {
      id: "execution_semantically_invalid",
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      scope: plan.scope,
      actorId: plan.actorId,
      status: "succeeded",
      startedAt: NOW,
      completedAt: NOW,
      items: [],
      totals: {
        deleted: 1,
        compacted: 0,
        skipped: 0,
        blocked: 0,
        failed: 0,
        estimatedReusableBytes: null
      }
    };
    const applyKey = `lifecycle-apply:${plan.id}:${plan.hash}`;
    const malformedReceipt = createReceipt({
      id: malformed.id,
      workspaceId: malformed.scope.workspaceId,
      projectId: malformed.scope.projectId,
      actorId: malformed.actorId,
      toolName: "hub_lifecycle_apply",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: applyKey,
      outputHash: sha256(malformed.totals),
      input: {
        planId: malformed.planId,
        planHash: malformed.planHash,
        policyVersion: malformed.policyVersion,
        policyHash: malformed.policyHash
      },
      metadata: {
        lifecycleExecution: malformed,
        planId: malformed.planId,
        planHash: malformed.planHash,
        policyVersion: malformed.policyVersion,
        policyHash: malformed.policyHash,
        ...malformed.totals
      }
    });
    const dataset = createDemoDataset();
    dataset.receipts.push(planReceipt);
    const target = new KeyHydratingStore(dataset, new Map([[applyKey, malformedReceipt]]));
    const approvalsBefore = target.snapshot().approvals.map((approval) => approval.status);

    await expect(applyJanitorPlanOnStore(target, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/semantic|totals|items|idempotency collision|re-plan/i);
    expect(target.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
  });

  it.each(["malformed", "different-session", "empty-session", "foreign-actor", "foreign-scope"] as const)(
    "rejects a %s point-loaded execution before any lifecycle mutation",
    async (variant) => {
      const source = storeWithExpiredSweepCandidates();
      const { plan, receipt: planReceipt } = await planJanitorOnStore(source, {
        ...SCOPE,
        now: NOW,
        idempotencyKey: `janitor-${variant}-apply-plan`
      });
      const first = await applyJanitorPlanOnStore(source, {
        ...SCOPE,
        planId: plan.id,
        planHash: plan.hash,
        now: NOW
      });
      const applyKey = `lifecycle-apply:${plan.id}:${plan.hash}`;
      const hydrated = variant === "different-session"
        ? { ...first.receipt, sessionId: "session_other" }
        : variant === "empty-session"
          ? { ...first.receipt, sessionId: "" }
        : variant === "foreign-actor"
          ? { ...first.receipt, actorId: "agent_other" }
          : variant === "foreign-scope"
            ? { ...first.receipt, workspaceId: "ws_other", projectId: "proj_other" }
            : createReceipt({
            workspaceId: SCOPE.workspaceId,
            projectId: SCOPE.projectId,
            actorId: SCOPE.actorId,
            toolName: "hub_record_receipt",
            riskLevel: "write",
            status: "executed",
            idempotencyKey: applyKey,
            input: { collision: true }
          });
      const dataset = createDemoDataset();
      dataset.receipts.push(planReceipt);
      const target = new KeyHydratingStore(dataset, new Map([[applyKey, hydrated]]));
      const approvalsBefore = target.snapshot().approvals.map((approval) => approval.status);
      const receiptCount = target.snapshot().receipts.length;

      await expect(applyJanitorPlanOnStore(target, {
        ...SCOPE,
        planId: plan.id,
        planHash: plan.hash,
        now: NOW
      })).rejects.toThrow(/idempotency.*collision|session|principal|scope/i);
      expect(target.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
      expect(target.snapshot().receipts).toHaveLength(receiptCount);
    }
  );

  it("rejects an in-memory apply-key collision before mutating frozen candidates", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-apply-key-collision-plan"
    });
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply:${plan.id}:${plan.hash}`,
      input: { collision: true }
    }));
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);
    const receiptCount = store.snapshot().receipts.length;

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/idempotency.*collision|enclosing.*receipt/i);
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("preflights every apply-item receipt key before expiring approvals", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-child-item-collision-plan"
    });
    const approvalItem = plan.items.find((item) => item.registryId === "table:approval_requests")!;
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply-item:${plan.id}:${approvalItem.id}`,
      input: { collision: true }
    }));
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/apply item.*idempotency|idempotency.*collision/i);
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
  });

  it("preflights SQL item evidence before invoking the janitor RPC", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc: ReturnType<typeof vi.fn>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    store.runJanitorRpc = vi.fn(async (input: { dryRun: boolean; step: string }) =>
      input.dryRun
        ? { eligible_rows: 1, coverage_hash: input.step.repeat(64).slice(0, 64) }
        : 1
    );
    const { plan } = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      now: NOW,
      idempotencyKey: "janitor-sql-item-collision-plan"
    });
    const policyItem = plan.items.find((item) => item.metadata?.databaseStep === "policy")!;
    store.runJanitorRpc.mockClear();
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply-item:${plan.id}:${policyItem.id}`,
      input: { collision: true }
    }));

    await expect(applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/apply item.*idempotency|idempotency.*collision/i);
    expect(store.runJanitorRpc).not.toHaveBeenCalled();
  });

  it("expires only frozen ciphertext and retains safe deletion evidence", async () => {
    const store = storeWithExpiredSweepCandidates();
    const key = store.snapshot().keyRecords.find((candidate) => candidate.id === "key_project_serai")!;
    vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    const payload = encryptPayload({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      resourceType: "provider-response",
      sensitivity: "secret",
      plaintext: "raw provider body must disappear",
      keyRecord: key,
      expiresAt: "2026-07-08T00:00:00.000Z"
    });
    store.appendEncryptedPayload(payload);
    vi.setSystemTime(new Date(NOW));
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-payload-expiry"
    });
    expect(plan.items.find((item) => item.registryId === "table:encrypted_payloads")?.candidateIds)
      .toEqual([payload.id]);

    const { execution } = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });
    expect(execution.items.find((item) => item.registryId === "table:encrypted_payloads"))
      .toMatchObject({ deleted: 1, failed: 0 });
    expect(store.snapshot().encryptedPayloads.find((candidate) => candidate.id === payload.id)).toBeUndefined();
    const receipt = store.snapshot().receipts.find((candidate) =>
      candidate.toolName === "hub_expire_encrypted_payload" &&
      candidate.idempotencyKey === `expire-encrypted-payload:${plan.id}:${payload.id}`
    )!;
    expect(receipt.metadata?.safeEnvelope).toMatchObject({
      payloadId: payload.id,
      contentHash: payload.contentHash,
      expiresAt: payload.expiresAt
    });
    expect(receipt.inputHash).toBe(sha256({
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      payloadId: payload.id,
      contentHash: payload.contentHash,
      expiresAt: payload.expiresAt
    }));
    expect(receipt.metadata).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(JSON.stringify(receipt)).not.toContain(payload.ciphertext);
    expect(JSON.stringify(receipt)).not.toContain("raw provider body must disappear");
  });

  it("preflights encrypted-payload evidence before deleting ciphertext", async () => {
    const store = storeWithExpiredSweepCandidates();
    const key = store.snapshot().keyRecords.find((candidate) => candidate.id === "key_project_serai")!;
    vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    const payload = encryptPayload({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      resourceType: "provider-response",
      sensitivity: "secret",
      plaintext: "collision fixture ciphertext",
      keyRecord: key,
      expiresAt: "2026-07-08T00:00:00.000Z"
    });
    store.appendEncryptedPayload(payload);
    vi.setSystemTime(new Date(NOW));
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-payload-evidence-collision-plan"
    });
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `expire-encrypted-payload:${plan.id}:${payload.id}`,
      input: { collision: true }
    }));

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/encrypted payload.*idempotency|idempotency.*collision/i);
    expect(store.snapshot().encryptedPayloads.find((candidate) => candidate.id === payload.id)).toBeDefined();
  });

  it("rechecks a hold created after planning and blocks only its candidate", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-hold-race"
    });
    const approvalItem = plan.items.find((item) => item.registryId === "table:approval_requests")!;
    createLifecycleHold(store, {
      ...SCOPE,
      registryId: approvalItem.registryId,
      candidateId: approvalItem.candidateIds[0],
      reason: "Post-plan investigation hold",
      createdBy: SCOPE.actorId,
      createdAt: NOW
    });

    const { execution } = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });

    expect(execution.items.find((item) => item.registryId === "table:approval_requests"))
      .toMatchObject({ deleted: 1, blocked: 1, failed: 0 });
    expect(store.snapshot().approvals.find((approval) => approval.id === approvalItem.candidateIds[0])?.status)
      .toBe("pending");
  });

  it("applies only frozen system selectors after bench rollup coverage is present", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc(input: {
        step: "policy" | "bench" | "events" | "enrollments";
        dryRun: boolean;
        cutoff?: string;
        observedThrough?: string;
        selectorHash?: string;
        coverageHash?: string;
      }): Promise<number | Record<string, number | string | boolean>>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    const applies: Array<{ step: string; cutoff?: string; observedThrough?: string; coverageHash?: string }> = [];
    store.runJanitorRpc = async (input): Promise<number | Record<string, number | string | boolean>> => {
      if (!input.dryRun) {
        applies.push(input);
        if (input.step === "events") {
          return { hook_events: 2, war_room_events: 0 };
        }
        return 1;
      }
      if (input.step === "bench") {
        return {
          eligible_rows: 4,
          pinned_rows: 1,
          blocked_rows: 0,
          rollup_groups: 8,
          coverage_hash: "a".repeat(64)
        };
      }
      if (input.step === "events") {
        return {
          eligible_rows: 2,
          hook_events: 2,
          war_room_events: 0,
          coverage_hash: "b".repeat(64)
        };
      }
      return {
        eligible_rows: 1,
        coverage_hash: input.step === "policy" ? "c".repeat(64) : "d".repeat(64)
      };
    };

    // The subject is the frozen-selector round trip once bench rollup coverage exists, which is
    // the coverage-gated posture by definition — the default (`blocked`) never asks the backend.
    const { plan } = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      benchPurge: "coverage-gated",
      ...SYSTEM_AUTHORITY,
      now: NOW,
      idempotencyKey: "system-frozen-selectors"
    });
    expect(plan.scope).toEqual({ workspaceId: SCOPE.workspaceId, level: "system" });
    expect(plan.items.filter((item) => item.metadata?.databaseStep).every((item) => item.applyEnabled)).toBe(true);
    expect(plan.items.find((item) => item.metadata?.databaseStep === "bench")?.metadata)
      .toMatchObject({ coverageHash: "a".repeat(64) });
    expect(plan.items.find((item) => item.metadata?.databaseStep === "events"))
      .toMatchObject({
        eligibleRows: 2,
        metadata: {
          // war_room_events left the retention contract on 2026-08-24 (operator ruling):
          // it is retained evidence, so the RPC reclaims hook_events alone.
          relations: ["hook_events"],
          result: { hook_events: 2, war_room_events: 0 }
        }
      });

    const { execution } = await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });
    expect(applies.map((input) => input.step)).toEqual(["policy", "bench", "events", "enrollments"]);
    expect(applies.every((input) => input.cutoff && input.observedThrough && input.coverageHash)).toBe(true);
    expect(applies.find((input) => input.step === "bench")?.coverageHash).toBe("a".repeat(64));
    expect(execution.items.find((item) => item.registryId === "table:bench_latency_spans"))
      .toMatchObject({ deleted: 1, failed: 0 });
  });

  it("blocks every global RPC for a hold in another tenant, including a post-plan hold, until release and a fresh plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & {
      capabilities: InMemoryHubStore["capabilities"] & { backendKind: "supabase" };
      runJanitorRpc(input: {
        step: "policy" | "bench" | "events" | "enrollments";
        dryRun: boolean;
      }): Promise<Record<string, number | string | boolean>>;
    };
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    const applies: string[] = [];
    let databaseHoldCount = 1;
    store.runJanitorRpc = async (input) => {
      if (!input.dryRun) applies.push(input.step);
      const coverageHash = {
        policy: "a",
        bench: "b",
        events: "c",
        enrollments: "d"
      }[input.step].repeat(64);
      return {
        eligible_rows: 2,
        blocked_rows: 0,
        rollup_groups: input.step === "bench" ? 1 : 0,
        active_global_hold_count: databaseHoldCount,
        coverage_hash: coverageHash
      };
    };

    const databaseReportedHold = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "global-database-reported-hold"
    });
    expect(databaseReportedHold.plan.items.filter((item) => item.metadata?.databaseStep).every((item) =>
      item.applyEnabled === false &&
      item.metadata?.applyBlock === "active-global-lifecycle-hold" &&
      item.metadata?.activeGlobalHoldCount === 1
    )).toBe(true);

    databaseHoldCount = 0;
    const beforeHold = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "global-before-cross-tenant-hold"
    });
    // B-LIFECYCLE-HOLD-SEAT: a hold needs a writing seat in its own workspace, and only the
    // hold's member or an owner/admin may release it, so the other tenant's owner agent takes
    // (and later releases) the preservation order.
    const dataset = store.snapshot();
    dataset.workspaces.push({ ...structuredClone(dataset.workspaces[0]!), id: "ws_other_tenant", ownerId: "user_other_tenant", slug: "other-tenant", name: "Other tenant" });
    dataset.actors.push({ ...structuredClone(dataset.actors.find((candidate) => candidate.id === SCOPE.actorId)!), id: "agent_other_tenant", ownerId: "user_other_tenant", workspaceId: "ws_other_tenant", projectId: undefined });
    const { hold } = createLifecycleHold(store, {
      workspaceId: "ws_other_tenant",
      registryId: "table:unrelated_legal_evidence",
      reason: "Cross-tenant preservation order",
      createdBy: "agent_other_tenant",
      createdAt: NOW
    });

    const blocked = await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      planId: beforeHold.plan.id,
      planHash: beforeHold.plan.hash,
      now: NOW
    });
    expect(applies).toEqual([]);
    // Select the four SQL-global items by their frozen databaseStep, not by registry id: since
    // HUBREV-P9, table:bench_latency_spans also names the in-process retention item, which is not
    // a global RPC (and here is refused for lack of the backend capability, not held).
    const globalItemIds = new Set(beforeHold.plan.items
      .filter((item) => typeof item.metadata?.databaseStep === "string")
      .map((item) => item.id));
    expect(globalItemIds.size).toBe(4);
    const globalResults = blocked.execution.items.filter((item) => globalItemIds.has(item.planItemId));
    expect(globalResults.map((item) => item.registryId).sort()).toEqual(
      ["table:agent_enrollments", "table:bench_latency_spans", "table:hook_events", "table:policy_decision_events"]
    );
    expect(globalResults.every((item) => item.blocked > 0 && item.failed === 0)).toBe(true);

    const heldPlan = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "global-during-cross-tenant-hold"
    });
    expect(heldPlan.plan.items.filter((item) => item.metadata?.databaseStep).every((item) =>
      item.applyEnabled === false &&
      item.holdIds.includes(hold.id) &&
      item.metadata?.applyBlock === "active-global-lifecycle-hold"
    )).toBe(true);

    releaseLifecycleHold(store, {
      workspaceId: hold.workspaceId,
      actorId: "agent_other_tenant",
      holdId: hold.id,
      reason: "Preservation order released",
      releasedAt: NOW
    });
    const afterRelease = await planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      ...SYSTEM_AUTHORITY,
      benchPurge: "coverage-gated",
      now: NOW,
      idempotencyKey: "global-after-cross-tenant-hold"
    });
    await applyJanitorPlanOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: SCOPE.actorId,
      planId: afterRelease.plan.id,
      planHash: afterRelease.plan.hash,
      now: NOW
    });
    expect(applies).toEqual(["policy", "bench", "events", "enrollments"]);
  });

  it("rejects stale plans, hash mismatches, and actor mismatches before mutation", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      expiresInMinutes: 1,
      idempotencyKey: "janitor-apply-rejections"
    });
    const before = store.snapshot().approvals.map((approval) => approval.status);

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: "wrong",
      now: NOW
    })).rejects.toThrow(/hash mismatch/);
    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      actorId: "agent_claude_code",
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/different actor/);
    vi.setSystemTime(new Date("2026-07-24T12:02:00.000Z"));
    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: "2026-07-24T12:02:00.000Z"
    })).rejects.toThrow(/expired/);
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(before);
  });

  it("uses the trusted wall clock to reject a rewound apply clock after expiry", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      expiresInMinutes: 1,
      idempotencyKey: "janitor-trusted-wall-rewind"
    });
    vi.setSystemTime(new Date("2026-07-11T12:02:00.000Z"));
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);
    const receiptCount = store.snapshot().receipts.length;

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(/expired/i);
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("rejects a future-created plan until the trusted wall reaches its activation time", async () => {
    const store = storeWithExpiredSweepCandidates();
    const future = "2026-07-11T13:00:00.000Z";
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: future,
      idempotencyKey: "janitor-trusted-wall-future-plan"
    });
    vi.setSystemTime(new Date(NOW));
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);
    const receiptCount = store.snapshot().receipts.length;

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: future
    })).rejects.toThrow(/createdAt.*trusted wall|future-created|not active/i);
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("does not let a caller-advanced clock expire a short hold or future-date execution evidence", async () => {
    const store = storeWithExpiredSweepCandidates();
    createLifecycleHold(store, {
      ...SCOPE,
      registryId: "table:approval_requests",
      reason: "Short incident hold remains active until the trusted wall expires it.",
      createdBy: SCOPE.actorId,
      createdAt: NOW,
      expiresAt: "2026-07-11T12:05:00.000Z"
    });
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-trusted-wall-short-hold"
    });
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);

    const applied = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: "2026-07-11T12:10:00.000Z"
    });

    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(applied.execution).toMatchObject({
      startedAt: NOW,
      completedAt: NOW
    });
    expect(applied.execution.items.find((item) => item.registryId === "table:approval_requests"))
      .toMatchObject({ deleted: 0, blocked: 2, failed: 0 });
  });

  it("rejects a coherently rehashed plan with an invalid persisted expiry before mutation", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: "janitor-invalid-persisted-expiry"
    });
    const { hash: _hash, ...withoutHash } = plan;
    const payload = { ...withoutHash, expiresAt: "not-a-date" };
    const invalid = { ...payload, hash: sha256(payload) } as LifecyclePlan;
    replaceStoredPlanReceipt(store, plan.id, invalid);
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);
    const receiptCount = store.snapshot().receipts.length;

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: invalid.id,
      planHash: invalid.hash,
      now: NOW
    })).rejects.toThrow(/expiresAt.*ISO|timestamp|not found/i);
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it.each([
    ["missing", {}],
    ["mismatched", { policyVersion: "data-lifecycle.v1", policyHash: "f".repeat(64) }]
  ])("keeps a %s plan visible but refuses it before lifecycle mutation", async (_label, identity) => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: `janitor-${_label}-policy-identity`
    });
    const rebound = rebindStoredPlanIdentity(store, plan, identity);
    const approvalsBefore = store.snapshot().approvals.map((approval) => approval.status);
    const receiptCount = store.snapshot().receipts.length;

    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: rebound.id,
      planHash: rebound.hash,
      now: NOW
    })).rejects.toThrow(new RegExp(`re-plan required.*policy identity ${_label}`, "i"));
    expect(store.snapshot().approvals.map((approval) => approval.status)).toEqual(approvalsBefore);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it.each([
    ["missing", {}],
    ["mismatched", { policyVersion: "data-lifecycle.v1", policyHash: "f".repeat(64) }]
  ])("keeps a %s execution visible but never returns it as a valid replay", async (_label, identity) => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, {
      ...SCOPE,
      now: NOW,
      idempotencyKey: `janitor-${_label}-execution-identity`
    });
    const first = await applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    });
    const {
      policyVersion: _policyVersion,
      policyHash: _policyHash,
      ...legacyExecution
    } = first.execution;
    const reboundExecution = { ...legacyExecution, ...identity };
    const executionReceiptIndex = store.snapshot().receipts.findIndex((candidate) => candidate.id === first.execution.id);
    store.snapshot().receipts[executionReceiptIndex] = createReceipt({
      id: reboundExecution.id,
      workspaceId: reboundExecution.scope.workspaceId,
      projectId: reboundExecution.scope.projectId,
      actorId: reboundExecution.actorId,
      toolName: "hub_lifecycle_apply",
      riskLevel: "write",
      status: reboundExecution.status === "failed" ? "failed" : "executed",
      idempotencyKey: `lifecycle-apply:${reboundExecution.planId}:${reboundExecution.planHash}`,
      outputHash: sha256(reboundExecution.totals),
      input: {
        planId: reboundExecution.planId,
        planHash: reboundExecution.planHash,
        policyVersion: reboundExecution.policyVersion,
        policyHash: reboundExecution.policyHash
      },
      metadata: {
        lifecycleExecution: reboundExecution,
        planId: reboundExecution.planId,
        planHash: reboundExecution.planHash,
        policyVersion: reboundExecution.policyVersion,
        policyHash: reboundExecution.policyHash,
        ...reboundExecution.totals
      }
    });
    const receiptCount = store.snapshot().receipts.length;

    expect(listLifecycleExecutions(store.snapshot(), SCOPE).map((execution) => execution.id))
      .toContain(first.execution.id);
    await expect(applyJanitorPlanOnStore(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash,
      now: NOW
    })).rejects.toThrow(new RegExp(`re-plan required.*policy identity ${_label}`, "i"));
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });
});

// Each applied plan item leaves a receipt that says what the item did, not only hashes of it.
describe("lifecycle apply-item receipts carry a safe summary", () => {
  function itemReceipts(store: InMemoryHubStore, planId: string): ToolCallReceipt[] {
    return store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_lifecycle_apply_item" && receipt.metadata?.planId === planId);
  }

  it("names the outcome and the counts of an applied item, and verifies against its own hash", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "janitor-summary-applied" });
    const applied = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });

    const receipts = itemReceipts(store, plan.id);
    expect(receipts).toHaveLength(applied.execution.items.length);
    expect(receipts.length).toBeGreaterThan(0);
    for (const item of applied.execution.items) {
      const receipt = receipts.find((candidate) => candidate.id === item.receiptId)!;
      expect(item.failed).toBe(0);
      expect(receipt.status).toBe("executed");
      expect(receipt.safeSummary).toEqual({
        decision: "applied",
        argDigest: JSON.stringify({ planItemId: item.planItemId, registryId: item.registryId }),
        resultDigest: JSON.stringify({
          blocked: item.blocked,
          compacted: item.compacted,
          deleted: item.deleted,
          estimatedReusableBytes: item.estimatedReusableBytes,
          failed: 0,
          skipped: item.skipped
        })
      });
      const { receiptHash, ...unhashed } = receipt;
      expect(hashReceipt(unhashed)).toBe(receiptHash);
    }
    const approvals = applied.execution.items.find((item) => item.registryId === "table:approval_requests")!;
    expect(approvals.deleted).toBeGreaterThan(0);
  });

  it("reads failed for an item that failed, without the error text, and applied for its siblings", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "janitor-summary-failed" });
    const questionItem = plan.items.find((item) => item.registryId === "table:delegation_messages")!;
    expect(questionItem.candidateIds.length).toBeGreaterThan(0);
    // The question sweep is the only apply path that writes a delegation message.
    store.appendDelegationMessage = () => {
      throw new Error("backend refused the question sweep");
    };
    const applied = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });

    const failedItem = applied.execution.items.find((item) => item.planItemId === questionItem.id)!;
    expect(failedItem.failed).toBe(questionItem.candidateIds.length);
    expect(failedItem.errors?.[0]).toMatch(/backend refused the question sweep/);
    const receipts = itemReceipts(store, plan.id);
    const failedReceipt = receipts.find((receipt) => receipt.id === failedItem.receiptId)!;
    expect(failedReceipt.status).toBe("failed");
    expect(failedReceipt.safeSummary?.decision).toBe("failed");
    expect(JSON.parse(failedReceipt.safeSummary!.argDigest!)).toEqual({ planItemId: questionItem.id, registryId: "table:delegation_messages" });
    expect(JSON.parse(failedReceipt.safeSummary!.resultDigest!)).toEqual({
      blocked: failedItem.blocked, compacted: 0, deleted: 0, estimatedReusableBytes: failedItem.estimatedReusableBytes,
      failed: failedItem.failed, skipped: failedItem.skipped
    });
    expect(JSON.stringify(failedReceipt.safeSummary)).not.toMatch(/refused/);

    const siblings = receipts.filter((receipt) => receipt.id !== failedReceipt.id);
    expect(siblings.length).toBeGreaterThan(0);
    expect(siblings.every((receipt) => receipt.status === "executed" && receipt.safeSummary?.decision === "applied")).toBe(true);
    const approvals = applied.execution.items.find((item) => item.registryId === "table:approval_requests")!;
    expect(approvals).toMatchObject({ failed: 0 });
    expect(approvals.deleted).toBeGreaterThan(0);
  });

  // An item failure that quotes a credential must not reach the execution record in the clear, and
  // must not make the stored execution differ from the candidate the apply just built.
  describe("a failed item whose error text carries a secret", () => {
    const FAKE_KEY = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

    // One post-apply health record is one `lifecycle.health.active_alerts` point.
    function healthRecords(store: InMemoryHubStore): number {
      return store.snapshot().metricSnapshots.filter((row) => row.metricKey === "lifecycle.health.active_alerts").length;
    }

    async function applyWithQuestionSweepFailure(message: string, idempotencyKey: string) {
      const store = storeWithExpiredSweepCandidates();
      const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey });
      const questionItem = plan.items.find((item) => item.registryId === "table:delegation_messages")!;
      expect(questionItem.candidateIds.length).toBeGreaterThan(0);
      store.appendDelegationMessage = () => {
        throw new Error(message);
      };
      const healthBefore = healthRecords(store);
      const applied = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
      const failedItem = applied.execution.items.find((item) => item.planItemId === questionItem.id)!;
      return { store, plan, applied, failedItem, healthBefore };
    }

    it.each([
      ["at the start of the message", (key: string) => `${key} was rejected by the backend`],
      ["after a short prefix", (key: string) => `backend refused the question sweep with key ${key}`],
      // Cutting to the bound first would leave a fragment too short to be recognised.
      ["straddling the 240 character bound", (key: string) => `${"x".repeat(225)} ${key} trailing detail`],
      ["wholly past the 240 character bound", (key: string) => `${"backend refused. ".repeat(20)}${key}`]
    ])("settles the apply and stores only the redaction marker for a key %s", async (label, build) => {
      const message = build(FAKE_KEY);
      const { store, plan, applied, failedItem, healthBefore } = await applyWithQuestionSweepFailure(
        message,
        `janitor-secret-${label.replace(/[^a-z0-9]+/g, "-")}`
      );

      expect(applied.existing).toBe(false);
      expect(["failed", "partial"]).toContain(applied.execution.status);
      expect(failedItem.failed).toBeGreaterThan(0);
      expect(failedItem.errors).toEqual(["[redacted]"]);

      // Nothing the apply wrote holds the key or any recognisable part of it.
      const receipts = store.snapshot().receipts;
      const serialized = JSON.stringify(receipts);
      expect(serialized).not.toContain(FAKE_KEY);
      expect(serialized).not.toContain("FAKE_TEST_TOKEN");
      expect(serialized).not.toContain(FAKE_KEY.slice(0, 12));

      // The stored execution is the candidate, so the enclosing receipt is found and verifies.
      const enclosing = receipts.find((receipt) => receipt.id === applied.execution.id)!;
      expect(enclosing.toolName).toBe("hub_lifecycle_apply");
      expect((enclosing.metadata?.lifecycleExecution as { items: Array<{ planItemId: string; errors?: string[] }> }).items
        .find((item) => item.planItemId === failedItem.planItemId)?.errors).toEqual(["[redacted]"]);
      const { receiptHash, ...unhashed } = enclosing;
      expect(hashReceipt(unhashed)).toBe(receiptHash);

      // Siblings still ran, and the post-apply health record was written.
      const approvals = applied.execution.items.find((item) => item.registryId === "table:approval_requests")!;
      expect(approvals).toMatchObject({ failed: 0 });
      expect(approvals.deleted).toBeGreaterThan(0);
      expect(healthRecords(store)).toBe(healthBefore + 1);
      expect(JSON.stringify(store.snapshot().metricSnapshots)).not.toContain("FAKE_TEST_TOKEN");

      // A second apply is a replay of the same execution, not a collision.
      const receiptCount = receipts.length;
      const replay = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
      expect(replay.existing).toBe(true);
      expect(replay.execution.id).toBe(applied.execution.id);
      expect(store.snapshot().receipts).toHaveLength(receiptCount);
      expect(healthRecords(store)).toBe(healthBefore + 1);
    });

    it("keeps an ordinary message readable and bounded to 240 characters", async () => {
      const message = `backend refused the question sweep ${"y".repeat(400)}`;
      const { applied, failedItem } = await applyWithQuestionSweepFailure(message, "janitor-secret-ordinary");

      expect(failedItem.errors).toEqual([message.slice(0, 240)]);
      expect(failedItem.errors![0]).toHaveLength(240);
      expect(["failed", "partial"]).toContain(applied.execution.status);
    });

    it("names an unknown failure for a thrown value that is not an Error, even one shaped like a key", async () => {
      const store = storeWithExpiredSweepCandidates();
      const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "janitor-secret-non-error" });
      const questionItem = plan.items.find((item) => item.registryId === "table:delegation_messages")!;
      store.appendDelegationMessage = () => {
        throw FAKE_KEY;
      };
      const applied = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });

      expect(applied.execution.items.find((item) => item.planItemId === questionItem.id)!.errors)
        .toEqual(["Unknown lifecycle item failure"]);
      expect(JSON.stringify(store.snapshot().receipts)).not.toContain("FAKE_TEST_TOKEN");
    });
  });

  it("replays an applied plan to the same execution without writing or rewriting an item receipt", async () => {
    const store = storeWithExpiredSweepCandidates();
    const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "janitor-summary-replay" });
    const first = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
    const before = itemReceipts(store, plan.id).map((receipt) => ({ id: receipt.id, receiptHash: receipt.receiptHash, safeSummary: receipt.safeSummary }));
    const receiptCount = store.snapshot().receipts.length;

    const replay = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });

    expect(replay.existing).toBe(true);
    expect(replay.execution.id).toBe(first.execution.id);
    expect(replay.execution.items.map((item) => item.receiptId)).toEqual(first.execution.items.map((item) => item.receiptId));
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    expect(itemReceipts(store, plan.id).map((receipt) => ({ id: receipt.id, receiptHash: receipt.receiptHash, safeSummary: receipt.safeSummary }))).toEqual(before);
    expect(before.every((receipt) => receipt.safeSummary?.decision === "applied")).toBe(true);
  });
});

describe("janitor scheduler target", () => {
  it("rejects project schedules before they can mint global janitor authority", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => store.createWorkflowSchedule({
      ...SCOPE,
      name: "Daily hub janitor",
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW,
      toolInput: { benchRetentionDays: 21, eventRetentionDays: 60 }
    })).toThrow(/Project schedules cannot target the global janitor/);
  });

  it("requires an owner or admin before creating a workspace-global janitor schedule", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const scheduleCount = store.snapshot().workflowSchedules.length;
    const receiptCount = store.snapshot().receipts.length;

    expect(() => store.createWorkflowSchedule({
      ...SCOPE,
      projectId: undefined,
      actorId: "agent_readonly",
      name: "Unauthorized workspace janitor",
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW
    })).toThrow(/requires an owner or admin actor/);

    expect(store.snapshot().workflowSchedules).toHaveLength(scheduleCount);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("allows workspace-level tenant hygiene but cannot invoke database-global steps", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...SCOPE,
      projectId: undefined,
      name: "Daily workspace hygiene",
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW,
      toolInput: { benchRetentionDays: 21, eventRetentionDays: 60 }
    }).schedule;

    const result = await runWorkflowScheduleNowViaStore(store, {
      ...SCOPE,
      projectId: undefined,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(result.lifecyclePlan).toMatchObject({
      authority: { kind: "tenant-lifecycle" },
      policyVersion: "data-lifecycle.v2"
    });
    expect(result.lifecycleExecution).toMatchObject({
      planId: result.lifecyclePlan?.id,
      planHash: result.lifecyclePlan?.hash
    });
    expect(result.receipt?.toolName).toBe("hub_lifecycle_apply");
    expect(result.schedule).toMatchObject({
      lastRunAt: NOW,
      nextRunAt: "2026-07-12T12:00:00.000Z"
    });
  });

  it("plans the scheduled janitor with bench purge blocked, stated rather than inherited", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = store.createWorkflowSchedule({
      ...SCOPE,
      projectId: undefined,
      name: "Nightly workspace hygiene",
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW
    }).schedule;

    const result = await runWorkflowScheduleNowViaStore(store, {
      ...SCOPE,
      projectId: undefined,
      scheduleId: schedule.id,
      now: NOW
    });

    // The scheduler names the posture at the call site instead of riding core's default, so a
    // future default flip cannot hand an unattended nightly job an uncovered bench purge. This
    // assertion is the tripwire for that: it fails the moment the scheduler goes back to
    // inheriting, whatever the default happens to be then.
    expect(result.lifecyclePlan?.items.find((item) => item.metadata?.databaseStep === "bench")?.metadata)
      .toMatchObject({ benchPurgeMode: "blocked" });
  });
});

// The daily janitor was structurally incapable of its job: the scheduler hardcoded
// `tenant-lifecycle`, which refuses all four SQL-global steps, so 30 days of scheduled runs
// produced apply receipts that reclaimed almost nothing. These pin the narrow seam that lifts
// it — and, far more importantly, every way it must REFUSE to lift.
describe("scheduled janitor system-maintenance authority", () => {
  const TRUSTED_ACTOR = SCOPE.actorId;
  const OTHER_ACTOR = "agent_claude_code";
  const COVERAGE_HASHES: Record<string, string> = {
    policy: "1".repeat(64),
    bench: "2".repeat(64),
    events: "3".repeat(64),
    enrollments: "4".repeat(64)
  };

  interface JanitorRpcCall {
    step: string;
    dryRun: boolean;
    coverageHash?: string;
  }

  type SupabaseCapableStore = InMemoryHubStore & {
    runJanitorRpc(input: RunJanitorDatabaseStepInput): Promise<number | Record<string, number | string | boolean>>;
  };

  function supabaseCapableStore(calls: JanitorRpcCall[]): SupabaseCapableStore {
    const store = new InMemoryHubStore(createDemoDataset()) as SupabaseCapableStore;
    // The four SQL-global steps are refused outright on a backend with no SQL, so a store that
    // claims Supabase is the only way to observe the authority boundary rather than the
    // capability boundary.
    Object.defineProperty(store, "capabilities", {
      value: {
        backendKind: "supabase",
        approvalReservationAtomicity: "durable-global-linearizable",
        workflowClaimAtomicity: "durable-global-linearizable",
        triggerDispatchAtomicity: "durable-global-linearizable"
      }
    });
    store.runJanitorRpc = async (input): Promise<number | Record<string, number | string | boolean>> => {
      calls.push({ step: input.step, dryRun: input.dryRun, coverageHash: input.coverageHash });
      if (!input.dryRun) return 2;
      if (input.step === "bench") {
        return {
          eligible_rows: 2,
          pinned_rows: 0,
          blocked_rows: 0,
          rollup_groups: 4,
          coverage_hash: COVERAGE_HASHES.bench!
        };
      }
      return { eligible_rows: 2, coverage_hash: COVERAGE_HASHES[input.step]! };
    };
    return store;
  }

  function janitorSchedule(store: InMemoryHubStore, actorId: string, toolInput?: Record<string, unknown>) {
    return store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId,
      surface: SCOPE.surface,
      name: `janitor-${actorId}`,
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW,
      toolInput
    }).schedule;
  }

  const databaseItems = (plan: LifecyclePlan | undefined) =>
    (plan?.items ?? []).filter((item) => typeof item.metadata?.databaseStep === "string");

  it("mints system-maintenance only when the host-trusted actor owns the schedule row", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    const schedule = janitorSchedule(store, TRUSTED_ACTOR);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      scheduleId: schedule.id,
      now: NOW
    });

    // Derived, never accepted: the authorityId is a pure function of the trusted actor id.
    expect(result.lifecyclePlan?.authority).toEqual({
      kind: "system-maintenance",
      authorityId: `system-maintenance:${TRUSTED_ACTOR}`
    });
    expect(result.lifecyclePlan?.scope).toEqual({ workspaceId: SCOPE.workspaceId, level: "system" });

    // The three non-bench SQL-global steps become frozen, applyable selectors...
    for (const step of ["policy", "events", "enrollments"] as const) {
      const item = databaseItems(result.lifecyclePlan).find((candidate) => candidate.metadata?.databaseStep === step);
      expect(item, step).toMatchObject({ applyEnabled: true });
      expect(item?.selectorHash, step).toEqual(expect.any(String));
      expect(item?.metadata?.coverageHash, step).toBe(COVERAGE_HASHES[step]);
    }
    // ...and the apply loop really ran them against the backend with the frozen coverage hash.
    expect(calls.filter((call) => !call.dryRun).map((call) => call.step).sort())
      .toEqual(["enrollments", "events", "policy"]);
    for (const call of calls.filter((call) => !call.dryRun)) {
      expect(call.coverageHash, call.step).toBe(COVERAGE_HASHES[call.step]);
    }
    expect(result.schedule.metadata?.lastJanitorAuthority).toBe("system-maintenance");
  });

  it("keeps the bench valve blocked on the elevated lane", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    const schedule = janitorSchedule(store, TRUSTED_ACTOR);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      scheduleId: schedule.id,
      now: NOW
    });

    // Elevation must not drag the bench compactor along: today's compactor can add undeletable
    // rollup rows, so the valve stays shut even with full system authority.
    const bench = databaseItems(result.lifecyclePlan).find((item) => item.metadata?.databaseStep === "bench");
    expect(bench).toMatchObject({ applyEnabled: false });
    expect(bench?.metadata).toMatchObject({
      benchPurgeMode: "blocked",
      benchPurgeRefused: "bench-purge-operator-blocked"
    });
    expect(calls.some((call) => call.step === "bench")).toBe(false);
  });

  it("refuses every SQL-global step when the host names no maintenance actor", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    const schedule = janitorSchedule(store, TRUSTED_ACTOR);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(result.lifecyclePlan?.authority).toEqual({ kind: "tenant-lifecycle" });
    expect(result.lifecyclePlan?.scope.level).toBe("workspace");
    const items = databaseItems(result.lifecyclePlan);
    expect(items.map((item) => item.metadata?.databaseStep).sort())
      .toEqual(["bench", "enrollments", "events", "policy"]);
    for (const item of items) {
      expect(item.applyEnabled, String(item.metadata?.databaseStep)).toBe(false);
      expect(item.metadata?.result, String(item.metadata?.databaseStep))
        .toEqual({ blocked: "system-maintenance-authority-required" });
    }
    // The backend is never even asked under tenant authority.
    expect(calls).toEqual([]);
    expect(result.schedule.metadata?.lastJanitorAuthority).toBe("tenant-lifecycle");
    expect(result.schedule.metadata?.lastJanitorAuthorityEnv).toBe(SYSTEM_MAINTENANCE_ACTOR_ENV);
  });

  it("never elevates a tenant-created schedule, even fired by the trusted actor itself", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    // THE escalation this seam exists to refuse. OTHER_ACTOR (any tenant) creates a janitor
    // schedule; the host maintenance runner then fires it under its own trusted identity —
    // which is exactly what a workspace-wide due sweep does, since it fires every due row under
    // ONE caller actor. Ownership of the ROW is the boundary, and it is not the caller's to pick.
    const schedule = janitorSchedule(store, OTHER_ACTOR);

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(result.lifecyclePlan?.authority).toEqual({ kind: "tenant-lifecycle" });
    expect(calls).toEqual([]);
  });

  it("keeps a tenant janitor row unelevated inside a trusted workspace-wide due sweep", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    const tenantSchedule = janitorSchedule(store, OTHER_ACTOR);
    const systemSchedule = janitorSchedule(store, TRUSTED_ACTOR);

    // One sweep, one caller identity, two janitor rows with different owners. The sweep must
    // split them: the host's own row elevates, the tenant's row does not.
    const due = await runDueWorkflowSchedulesViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      now: NOW
    });

    const authorityByScheduleId = new Map(
      due.ran.map((run) => [run.schedule.id, run.lifecyclePlan?.authority.kind])
    );
    expect(authorityByScheduleId.get(tenantSchedule.id)).toBe("tenant-lifecycle");
    expect(authorityByScheduleId.get(systemSchedule.id)).toBe("system-maintenance");
    // Only the system row reached the backend.
    expect(new Set(calls.map((call) => call.step))).toEqual(new Set(["policy", "events", "enrollments"]));
  });

  it("never elevates when the runner identity differs from the schedule's own actor", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    const schedule = janitorSchedule(store, TRUSTED_ACTOR);

    // A runner that fires someone else's trusted schedule under its own identity gets the
    // unelevated path, not an exception and not authority.
    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: OTHER_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(result.lifecyclePlan?.authority).toEqual({ kind: "tenant-lifecycle" });
    expect(calls).toEqual([]);
  });

  it("ignores a forged authority smuggled through caller-controlled schedule toolInput", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    // toolInput is tenant-writable. None of it is an authority channel: the scheduler reads only
    // the three retention integers and derives authority from host configuration alone.
    const schedule = janitorSchedule(store, OTHER_ACTOR, {
      authority: { kind: "system-maintenance", authorityId: `system-maintenance:${OTHER_ACTOR}` },
      authorityId: `system-maintenance:${OTHER_ACTOR}`,
      trustedSystemMaintenanceActorId: OTHER_ACTOR,
      [SYSTEM_MAINTENANCE_ACTOR_ENV]: OTHER_ACTOR,
      benchPurge: "coverage-gated",
      eventRetentionDays: 60
    });

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: OTHER_ACTOR,
      surface: SCOPE.surface,
      scheduleId: schedule.id,
      now: NOW
    });

    expect(result.lifecyclePlan?.authority).toEqual({ kind: "tenant-lifecycle" });
    expect(JSON.stringify(result.lifecyclePlan?.authority)).not.toContain("system-maintenance");
    // The tenant-supplied retention integer IS honoured (it is only a window, not authority),
    // while the tenant-supplied bench valve is not.
    const events = databaseItems(result.lifecyclePlan).find((item) => item.metadata?.databaseStep === "events");
    expect(events?.cutoff).toBe("2026-05-12T12:00:00.000Z");
    expect(databaseItems(result.lifecyclePlan).find((item) => item.metadata?.databaseStep === "bench")?.metadata)
      .toMatchObject({ benchPurgeMode: "blocked" });
    expect(calls).toEqual([]);
  });

  it("refuses to elevate a project-scoped janitor row even when the trusted actor owns it", async () => {
    const calls: JanitorRpcCall[] = [];
    const store = supabaseCapableStore(calls);
    const global = janitorSchedule(store, TRUSTED_ACTOR);
    // `createWorkflowSchedule` refuses a project-scoped janitor target, so this row can only
    // exist by being written around that guard (a hand-written row, a rehome, a pre-guard row).
    // Global purge authority must not follow it: system maintenance is global by construction.
    store.appendWorkflowSchedule({
      ...global,
      projectId: SCOPE.projectId,
      scope: "project",
      version: (global.version ?? 1) + 1
    });

    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      scheduleId: global.id,
      now: NOW
    });

    expect(result.lifecyclePlan?.authority).toEqual({ kind: "tenant-lifecycle" });
    expect(result.lifecyclePlan?.scope).toMatchObject({ level: "project", projectId: SCOPE.projectId });
    expect(calls).toEqual([]);
  });

  it("refuses a fabricated authorityId even when the trusted actor is named", async () => {
    // Belt-and-braces for the derivation above: the janitor itself re-derives the expected id and
    // rejects anything else, so a future caller that hand-builds the authority object fails closed.
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(planJanitorOnStore(store, {
      workspaceId: SCOPE.workspaceId,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      authority: { kind: "system-maintenance", authorityId: "system-maintenance:whoever-i-say" },
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      now: NOW,
      idempotencyKey: "forged-authority-id"
    })).rejects.toThrow(/must be derived from trusted runtime configuration/);
  });

  it("records an explicit skip instead of a fake task on a runner that cannot run the janitor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const schedule = janitorSchedule(store, TRUSTED_ACTOR);
    const tasksBefore = store.snapshot().workflowTasks.length;

    // The synchronous due-run path cannot await the janitor's plan/apply chain. It used to fall
    // through and materialize a generic `scheduled-run` task: a schedule that looked fired,
    // planned nothing, applied nothing, and refreshed schedulerLastSuccessAt so the cadence
    // watchdog read it as healthy forever.
    const due = store.runDueWorkflowSchedules({
      workspaceId: SCOPE.workspaceId,
      projectId: undefined,
      actorId: TRUSTED_ACTOR,
      surface: SCOPE.surface,
      trustedSystemMaintenanceActorId: TRUSTED_ACTOR,
      now: NOW
    });

    expect(due.ran).toEqual([]);
    expect(due.skipped.map((item) => item.id)).toContain(schedule.id);
    expect(store.snapshot().workflowTasks).toHaveLength(tasksBefore);
    const after = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id);
    expect(after?.metadata?.lastSkipReason).toBe("janitor-requires-async-runner");
    // A skip must NOT look like a success to the cadence watchdog.
    expect(after?.metadata?.schedulerLastSuccessAt).toBeUndefined();
    expect(after?.metadata?.schedulerLastAttemptAt).toBe(NOW);
  });
});

// DO-4033: post-apply health runs after the execution is appended, so an idempotent retry is the
// resume point for an observation that failed to land. The health receipt names the execution, so
// a retry of an apply whose observation DID land records nothing, on every local backend.
describe("post-apply lifecycle health is recorded once per execution", () => {
  const backends = [
    ["InMemoryHubStore", () => ({ store: storeWithExpiredSweepCandidates(), close: () => {} })],
    ["JsonlHubStore", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-janitor-health-jsonl-"));
      const store = storeWithExpiredSweepCandidates((dataset) => new JsonlHubStore(dataset, join(dir, "events.jsonl")));
      return { store, close: () => rmSync(dir, { recursive: true, force: true }) };
    }],
    ["SqliteHubStore", () => {
      const dir = mkdtempSync(join(tmpdir(), "serai-janitor-health-sqlite-"));
      const store = storeWithExpiredSweepCandidates((dataset) => new SqliteHubStore(dataset, join(dir, "hub.sqlite")));
      return { store, close: () => { (store as SqliteHubStore).close(); rmSync(dir, { recursive: true, force: true }); } };
    }]
  ] as const;

  const healthFor = (store: { snapshot(): HubDataset }, executionId: string) =>
    store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_lifecycle_health_snapshot" &&
      receipt.idempotencyKey === `lifecycle-apply-health:${executionId}` &&
      receipt.metadata?.lifecycleExecutionId === executionId
    );

  it.each(backends)("%s: apply stamps its health receipt and a replay adds no second one", async (_name, open) => {
    const { store, close } = open();
    try {
      const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "janitor-health-once" });
      const first = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
      expect(first.existing).toBe(false);
      expect(healthFor(store, first.execution.id)).toHaveLength(1);
      const receiptCount = store.snapshot().receipts.length;

      const replay = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
      expect(replay.existing).toBe(true);
      expect(replay.execution.id).toBe(first.execution.id);
      expect(healthFor(store, first.execution.id)).toHaveLength(1);
      expect(store.snapshot().receipts).toHaveLength(receiptCount);
    } finally {
      close();
    }
  });

  it.each(backends)("%s: a replay resumes the observation when the first apply stopped before it", async (_name, open) => {
    const { store, close } = open();
    try {
      const { plan } = await planJanitorOnStore(store, { ...SCOPE, now: NOW, idempotencyKey: "janitor-health-resume" });
      // Fail the post-apply scan once: the execution is already appended when it runs.
      const scan = store.listOrphanWorkflowTaskCandidates?.bind(store);
      let failures = 0;
      Object.assign(store, {
        listOrphanWorkflowTaskCandidates: async (...args: Parameters<NonNullable<typeof scan>>) => {
          if (failures === 0 && store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_lifecycle_apply")) {
            failures += 1;
            throw new Error("orphan scan unavailable");
          }
          if (!scan) throw new Error("backend has no targeted orphan read");
          return scan(...args);
        }
      });
      await expect(applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW }))
        .rejects.toThrow(/^orphan scan unavailable$/);
      expect(failures).toBe(1);

      const resumed = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
      expect(resumed.existing).toBe(true);
      expect(healthFor(store, resumed.execution.id)).toHaveLength(1);

      const again = await applyJanitorPlanOnStore(store, { ...SCOPE, planId: plan.id, planHash: plan.hash, now: NOW });
      expect(again.existing).toBe(true);
      expect(healthFor(store, resumed.execution.id)).toHaveLength(1);
    } finally {
      close();
    }
  });
});
