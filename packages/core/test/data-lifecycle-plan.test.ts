import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeLifecycleHolds,
  appendLifecycleExecution,
  appendLifecyclePlan,
  assertCurrentLifecyclePlan,
  buildLifecyclePlan,
  createLifecycleHold,
  lifecycleHoldMatchesItem,
  listLifecycleExecutions,
  listLifecyclePlans,
  loadLifecyclePlan,
  releaseLifecycleHold,
  summarizeLifecycleStatus,
  type BuildLifecyclePlanInput,
  type CurrentLifecyclePlan,
  type LifecycleExecution,
  type LifecyclePlan
} from "../src/data-lifecycle/plan.js";
import {
  BENCH_SPAN_RETENTION_OPERATION,
  BENCH_SPAN_RETENTION_QUERY_ID,
  BENCH_SPAN_RETENTION_REGISTRY_ID
} from "../src/data-lifecycle/bench-span-retention.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "../src/data-lifecycle/policy.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";

const NOW = "2026-07-24T12:00:00.000Z";
const LATER = "2026-07-24T12:15:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const REQUEST_FINGERPRINT_VERSION = "janitor-plan-request.v1";
const REQUEST_FINGERPRINT = "a".repeat(64);

type RequestBoundLifecyclePlan = LifecyclePlan & {
  requestFingerprintVersion: string;
  requestFingerprint: string;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

function planInput() {
  return {
    planId: "plan_fixture",
    authority: { kind: "tenant-lifecycle" as const },
    scope: { ...SCOPE, level: "project" as const },
    actorId: "agent_codex",
    surface: "codex" as const,
    createdAt: NOW,
    expiresAt: LATER,
    idempotencyKey: "fixture-plan",
    requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
    requestFingerprint: REQUEST_FINGERPRINT,
    items: [{
      id: "item_approvals",
      registryId: "table:approval_requests",
      operation: "expire",
      cutoff: NOW,
      queryId: "expired-approvals-v1",
      candidateIds: ["approval_a", "approval_b"],
      eligibleRows: 2,
      estimatedBytes: null,
      estimateStatus: "unavailable" as const,
      applyEnabled: true,
      blockedCandidateIds: [],
      holdIds: []
    }]
  };
}

function withRequestBinding(
  plan: LifecyclePlan,
  requestFingerprint = REQUEST_FINGERPRINT
): RequestBoundLifecyclePlan {
  const { hash: _hash, ...rest } = plan;
  const payload = {
    ...rest,
    requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
    requestFingerprint
  };
  return { ...payload, hash: sha256(payload) } as RequestBoundLifecyclePlan;
}

function withoutRequestBinding(plan: LifecyclePlan): LifecyclePlan {
  const {
    hash: _hash,
    requestFingerprintVersion: _requestFingerprintVersion,
    requestFingerprint: _requestFingerprint,
    ...rest
  } = plan as RequestBoundLifecyclePlan;
  return { ...rest, hash: sha256(rest) };
}

function rebindPlanIdentity(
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
  return { ...payload, hash: sha256(payload) } as LifecyclePlan;
}

function appendStoredPlan(store: InMemoryHubStore, plan: LifecyclePlan): void {
  const historical = plan.policyHash === undefined;
  const requestBound = plan as Partial<RequestBoundLifecyclePlan>;
  const hasRequestBinding = typeof requestBound.requestFingerprintVersion === "string" &&
    typeof requestBound.requestFingerprint === "string";
  store.appendReceipt(createReceipt({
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
      ...(!historical ? { policyHash: plan.policyHash } : {}),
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
      ...(!historical ? {
        policyVersion: plan.policyVersion,
        policyHash: plan.policyHash
      } : {}),
      ...(hasRequestBinding ? {
        requestFingerprintVersion: requestBound.requestFingerprintVersion,
        requestFingerprint: requestBound.requestFingerprint
      } : {})
    }
  }));
}

type PlanInputItem = BuildLifecyclePlanInput["items"][number];

/** A janitor-shaped system plan: the only plan builder that names one relation twice. */
function systemPlanInput(items: PlanInputItem[]) {
  const input = planInput();
  return {
    ...input,
    authority: { kind: "system-maintenance" as const, authorityId: `system-maintenance:${input.actorId}` },
    scope: { workspaceId: SCOPE.workspaceId, level: "system" as const },
    items
  };
}

function totalsItem(
  id: string,
  shape: Pick<PlanInputItem, "registryId" | "operation" | "queryId">,
  eligibleRows: number,
  estimatedBytes: number | null
): PlanInputItem {
  return {
    ...planInput().items[0]!,
    ...shape,
    id,
    candidateIds: [],
    eligibleRows,
    estimatedBytes,
    estimateStatus: estimatedBytes === null ? "unavailable" : "estimated"
  };
}

const benchWindow = (rows: number, bytes: number | null) => totalsItem("item_bench_window", {
  registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
  operation: "compact-raw-bench",
  queryId: "janitor-bench-retention-v1"
}, rows, bytes);
const benchBacklog = (rows: number, bytes: number | null) => totalsItem("item_bench_backlog", {
  registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
  operation: BENCH_SPAN_RETENTION_OPERATION,
  queryId: BENCH_SPAN_RETENTION_QUERY_ID
}, rows, bytes);
const approvalsItem = (rows: number, bytes: number | null) => totalsItem("item_approvals", {
  registryId: "table:approval_requests",
  operation: "expire",
  queryId: "expired-approvals-v1"
}, rows, bytes);
const delegationsItem = (rows: number, bytes: number | null) => totalsItem("item_delegations", {
  registryId: "table:delegation_messages",
  operation: "expire",
  queryId: "expired-delegations-v1"
}, rows, bytes);

describe("lifecycle plan totals count each registry relation once (HUBREV-P9-FU7)", () => {
  it.each<[string, PlanInputItem[], number, number | null]>([
    ["the retention backlog subsumes the hydrated window",
      [benchWindow(100, 102_400), benchBacklog(350_000, 358_400_000), approvalsItem(2, 1_024)], 350_002, 358_401_024],
    ["the hydrated window outweighs a backlog whose count was unavailable",
      [benchWindow(100, 102_400), benchBacklog(0, null), approvalsItem(2, 1_024)], 102, null],
    ["distinct relations only, exactly the per-item sum as before",
      [approvalsItem(2, 1_024), delegationsItem(3, 2_048)], 5, 3_072],
    ["no items", [], 0, 0]
  ])("%s", (_label, items, eligibleRows, estimatedBytes) => {
    const plan = buildLifecyclePlan(systemPlanInput(items));

    // Apply acts on the frozen items, and they leave the planner exactly as given: the same input
    // can never reclaim more rows than before. Only the readout totals move.
    expect(plan.items.map(({ selectorHash: _selectorHash, ...item }) => item)).toEqual(items);
    expect(plan.totals).toMatchObject({ eligibleRows, estimatedBytes, blockedRows: 0 });
    const perItemSum = items.reduce((sum, item) => sum + item.eligibleRows, 0);
    expect(plan.totals.eligibleRows).toBeLessThanOrEqual(perItemSum);
    expect(plan.totals.eligibleRows).toBeGreaterThanOrEqual(Math.max(0, ...items.map((item) => item.eligibleRows)));
  });

  describe("plans frozen before the per-relation rule", () => {
    const sharedRelation = () => buildLifecyclePlan(systemPlanInput([
      benchWindow(100, 102_400),
      benchBacklog(350_000, 358_400_000),
      approvalsItem(2, 1_024)
    ]));
    const PER_ITEM_ROWS = 350_102;
    const PER_ITEM_BYTES = 358_503_424;

    /** Re-seal a current plan under different totals, as a plan frozen by an older build was. */
    function refrozen(plan: CurrentLifecyclePlan, id: string, totals: Partial<LifecyclePlan["totals"]>): LifecyclePlan {
      const { hash: _hash, ...rest } = plan;
      const payload = { ...rest, id, idempotencyKey: `${id}-key`, totals: { ...plan.totals, ...totals } };
      return { ...payload, hash: sha256(payload) };
    }

    it("keeps a plan sealed with per-item summed totals listed, loadable and the latest plan", async () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const legacy = refrozen(sharedRelation(), "plan_per_item_totals", {
        eligibleRows: PER_ITEM_ROWS,
        estimatedBytes: PER_ITEM_BYTES
      });
      appendStoredPlan(store, legacy);

      expect(() => assertCurrentLifecyclePlan(legacy)).not.toThrow();
      expect(listLifecyclePlans(store.snapshot()).map((plan) => plan.id)).toContain(legacy.id);
      expect(summarizeLifecycleStatus(store.snapshot(), { workspaceId: SCOPE.workspaceId }, NOW).latestPlan?.id)
        .toBe(legacy.id);
      await expect(loadLifecyclePlan(store, { workspaceId: SCOPE.workspaceId, planId: legacy.id, planHash: legacy.hash }))
        .resolves.toMatchObject({ id: legacy.id, totals: { eligibleRows: PER_ITEM_ROWS, estimatedBytes: PER_ITEM_BYTES } });
    });

    it.each<[string, Partial<LifecyclePlan["totals"]>]>([
      ["rows matching neither rule", { eligibleRows: PER_ITEM_ROWS + 1, estimatedBytes: PER_ITEM_BYTES }],
      ["per-relation rows with per-item bytes", { estimatedBytes: PER_ITEM_BYTES }],
      ["per-item rows with per-relation bytes", { eligibleRows: PER_ITEM_ROWS }]
    ])("still refuses a sealed plan whose totals carry %s", (label, totals) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const forged = refrozen(sharedRelation(), `plan_forged_${label.replace(/\W+/g, "_")}`, totals);
      appendStoredPlan(store, forged);

      expect(() => assertCurrentLifecyclePlan(forged)).toThrow(/totals do not match its frozen items/);
      expect(listLifecyclePlans(store.snapshot()).map((plan) => plan.id)).not.toContain(forged.id);
    });
  });
});

describe("lifecycle frozen plan records", () => {
  it("counts each registry once in eligible-row and byte totals", () => {
    const input = planInput();
    const plan = buildLifecyclePlan({
      ...input,
      authority: { kind: "system-maintenance", authorityId: `system-maintenance:${input.actorId}` },
      scope: { workspaceId: SCOPE.workspaceId, level: "system" },
      items: [
        {
          ...input.items[0]!,
          id: "item_bench_window",
          registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
          operation: "compact-raw-bench",
          queryId: "janitor-bench-retention-v1",
          candidateIds: [],
          eligibleRows: 100,
          estimatedBytes: 102_400,
          estimateStatus: "estimated"
        },
        {
          ...input.items[0]!,
          id: "item_bench_backlog",
          registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
          operation: BENCH_SPAN_RETENTION_OPERATION,
          queryId: BENCH_SPAN_RETENTION_QUERY_ID,
          candidateIds: [],
          eligibleRows: 350_000,
          estimatedBytes: 358_400_000,
          estimateStatus: "estimated"
        },
        {
          ...input.items[0]!,
          id: "item_approvals",
          candidateIds: [],
          eligibleRows: 2,
          estimatedBytes: 1_024,
          estimateStatus: "estimated"
        }
      ]
    });

    expect(plan.items.map(({ eligibleRows }) => eligibleRows)).toEqual([100, 350_000, 2]);
    expect(plan.totals.eligibleRows).toBe(350_002);
    expect(plan.totals.estimatedBytes).toBe(358_401_024);
  });

  it("hashes identical content deterministically and changes on a selector change", () => {
    const first = buildLifecyclePlan(planInput());
    const second = buildLifecyclePlan(planInput());
    const changed = buildLifecyclePlan({
      ...planInput(),
      items: [{ ...planInput().items[0]!, candidateIds: ["approval_a"], eligibleRows: 1 }]
    });

    expect(first.hash).toBe(second.hash);
    expect(first.items[0]?.selectorHash).toBe(second.items[0]?.selectorHash);
    expect(changed.hash).not.toBe(first.hash);
    expect(changed.items[0]?.selectorHash).not.toBe(first.items[0]?.selectorHash);
  });

  it("mints only the exact current policy identity and rejects partial or stale overrides", () => {
    expect(buildLifecyclePlan(planInput())).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: REQUEST_FINGERPRINT
    });
    expect(() => buildLifecyclePlan({
      ...planInput(),
      policyVersion: "data-lifecycle.v1",
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    })).toThrow(/re-plan required.*policy identity mismatched/i);
    expect(() => buildLifecyclePlan({
      ...planInput(),
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION
    })).toThrow(/re-plan required.*policy identity missing/i);
    expect(() => buildLifecyclePlan({
      ...planInput(),
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    })).toThrow(/re-plan required.*policy identity missing/i);
    expect(() => buildLifecyclePlan({
      ...planInput(),
      requestFingerprintVersion: "janitor-plan-request.v0"
    })).toThrow(/request fingerprint.*version|re-plan required/i);
    expect(() => buildLifecyclePlan({
      ...planInput(),
      requestFingerprint: "not-a-digest"
    })).toThrow(/request fingerprint.*SHA-256|re-plan required/i);
  });

  it("persists and loads the full immutable plan through the receipt ledger", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    const persisted = appendLifecyclePlan(store, plan);
    const replay = appendLifecyclePlan(store, plan);
    const loaded = await loadLifecyclePlan(store, { ...SCOPE, planId: plan.id, planHash: plan.hash });

    expect(persisted.existing).toBe(false);
    expect(replay.existing).toBe(true);
    expect(loaded).toEqual(plan);
    expect(listLifecyclePlans(store.snapshot(), SCOPE)).toEqual([plan]);
    await expect(loadLifecyclePlan(store, { ...SCOPE, planId: plan.id, planHash: "wrong" }))
      .rejects.toThrow(/hash mismatch/);
    expect(persisted.receipt.inputHash).toBe(sha256({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: REQUEST_FINGERPRINT,
      authority: plan.authority.kind,
      scope: plan.scope,
      itemSelectorHashes: plan.items.map((item) => item.selectorHash)
    }));
    expect(persisted.receipt.metadata).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: REQUEST_FINGERPRINT
    });
  });

  it("keeps the f2be policy-bound envelope visible but makes it re-plan-only", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const f2bePlan = withoutRequestBinding(buildLifecyclePlan({
      ...planInput(),
      planId: "plan_f2be_unbound",
      idempotencyKey: "f2be-unbound"
    }));
    appendStoredPlan(store, f2bePlan);

    expect(listLifecyclePlans(store.snapshot(), SCOPE)).toContainEqual(f2bePlan);
    await expect(loadLifecyclePlan(store, {
      ...SCOPE,
      planId: f2bePlan.id,
      planHash: f2bePlan.hash
    })).rejects.toThrow(/re-plan required.*request fingerprint.*missing/i);

    const retry = withRequestBinding(buildLifecyclePlan({
      ...planInput(),
      planId: "plan_f2be_retry",
      idempotencyKey: f2bePlan.idempotencyKey
    }));
    expect(() => appendLifecyclePlan(store, retry))
      .toThrow(/re-plan required.*request fingerprint.*missing/i);
  });

  it("rejects a coherently sealed unsupported request-fingerprint envelope generation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const current = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_unsupported_request_generation",
      idempotencyKey: "unsupported-request-generation"
    });
    const { hash: _hash, ...withoutHash } = current;
    const payload = {
      ...withoutHash,
      requestFingerprintVersion: "janitor-plan-request.v0"
    };
    const unsupported = { ...payload, hash: sha256(payload) } as LifecyclePlan;
    appendStoredPlan(store, unsupported);

    expect(listLifecyclePlans(store.snapshot(), SCOPE).map((plan) => plan.id))
      .not.toContain(unsupported.id);
  });

  it("keeps legacy identities visible but refuses load or idempotent replay until re-plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const current = buildLifecyclePlan(planInput());
    const missing = rebindPlanIdentity({
      ...current,
      id: "plan_missing_identity",
      idempotencyKey: "missing-identity"
    }, { policyVersion: DATA_LIFECYCLE_POLICY_VERSION });
    const mismatched = rebindPlanIdentity({
      ...current,
      id: "plan_mismatched_identity",
      idempotencyKey: "mismatched-identity"
    }, {
      policyVersion: "data-lifecycle.v1",
      policyHash: "f".repeat(64)
    });
    appendStoredPlan(store, missing);
    appendStoredPlan(store, mismatched);

    expect(listLifecyclePlans(store.snapshot(), SCOPE).map((plan) => plan.id))
      .toEqual(expect.arrayContaining([missing.id, mismatched.id]));
    const historicalReceipt = store.snapshot().receipts.find((receipt) => receipt.id === missing.id)!;
    expect(historicalReceipt.inputHash).toBe(sha256({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      authority: missing.authority.kind,
      scope: missing.scope,
      itemSelectorHashes: missing.items.map((item) => item.selectorHash)
    }));
    expect(historicalReceipt.metadata).not.toHaveProperty("policyHash");
    await expect(loadLifecyclePlan(store, {
      ...SCOPE,
      planId: missing.id,
      planHash: missing.hash
    })).rejects.toThrow(/re-plan required.*policy identity missing/i);
    await expect(loadLifecyclePlan(store, {
      ...SCOPE,
      planId: mismatched.id,
      planHash: mismatched.hash
    })).rejects.toThrow(/re-plan required.*policy identity mismatched/i);

    const retry = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_current_retry",
      idempotencyKey: mismatched.idempotencyKey
    });
    expect(() => appendLifecyclePlan(store, retry))
      .toThrow(/re-plan required.*policy identity mismatched/i);
  });

  it("recomputes persisted plan content hashes before returning a loaded plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    appendLifecyclePlan(store, plan);
    const receipt = store.snapshot().receipts.find((candidate) => candidate.id === plan.id)!;
    receipt.metadata = {
      ...receipt.metadata,
      lifecyclePlan: {
        ...plan,
        totals: { ...plan.totals, eligibleRows: plan.totals.eligibleRows + 1 }
      }
    };
    expect(listLifecyclePlans(store.snapshot(), SCOPE)).toEqual([]);
    await expect(loadLifecyclePlan(store, {
      ...SCOPE,
      planId: plan.id,
      planHash: plan.hash
    })).rejects.toThrow(/content hash mismatch|not found/i);
  });

  it("lists lifecycle plans only from their exact enclosing plan receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const cases = ["tool", "status", "id", "scope", "actor", "output", "input", "policy-metadata"] as const;
    for (const mismatch of cases) {
      const plan = buildLifecyclePlan({
        ...planInput(),
        planId: `plan_spoof_${mismatch}`,
        idempotencyKey: `spoof-${mismatch}`
      });
      store.appendReceipt(createReceipt({
        id: mismatch === "id" ? `receipt_spoof_${mismatch}` : plan.id,
        workspaceId: mismatch === "scope" ? "ws_other" : plan.scope.workspaceId,
        projectId: plan.scope.projectId,
        actorId: mismatch === "actor" ? "agent_other" : plan.actorId,
        toolName: mismatch === "tool" ? "hub_record_receipt" : "hub_lifecycle_plan",
        riskLevel: "read",
        status: mismatch === "status" ? "executed" : "planned",
        idempotencyKey: plan.idempotencyKey,
        outputHash: mismatch === "output" ? "f".repeat(64) : plan.hash,
        input: mismatch === "input"
          ? { planId: plan.id, planHash: plan.hash }
          : {
              policyVersion: plan.policyVersion,
              policyHash: plan.policyHash,
              requestFingerprintVersion: plan.requestFingerprintVersion,
              requestFingerprint: plan.requestFingerprint,
              authority: plan.authority.kind,
              scope: plan.scope,
              itemSelectorHashes: plan.items.map((item) => item.selectorHash)
            },
        metadata: {
          lifecyclePlan: plan,
          policyVersion: mismatch === "policy-metadata" ? "data-lifecycle.v1" : plan.policyVersion,
          policyHash: plan.policyHash,
          requestFingerprintVersion: plan.requestFingerprintVersion,
          requestFingerprint: plan.requestFingerprint
        }
      }));
    }

    expect(listLifecyclePlans(store.snapshot(), SCOPE).filter((plan) => plan.id.startsWith("plan_spoof_")))
      .toEqual([]);
  });

  it("scopes plan idempotency to the exact workspace, project, and actor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = buildLifecyclePlan(planInput());
    const otherActor = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_other_actor",
      actorId: "agent_other"
    });
    const otherScope = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_other_scope",
      scope: { workspaceId: "ws_other", projectId: "proj_other", level: "project" }
    });

    expect(appendLifecyclePlan(store, first).existing).toBe(false);
    expect(appendLifecyclePlan(store, otherActor).existing).toBe(false);
    expect(appendLifecyclePlan(store, otherScope).existing).toBe(false);
    expect(listLifecyclePlans(store.snapshot()).filter((plan) => plan.id.startsWith("plan_")))
      .toEqual(expect.arrayContaining([first, otherActor, otherScope]));
  });

  it("fails closed when another receipt already owns the exact plan idempotency key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    const collision = store.appendReceipt(createReceipt({
      workspaceId: plan.scope.workspaceId,
      projectId: plan.scope.projectId,
      actorId: plan.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "read",
      status: "executed",
      idempotencyKey: plan.idempotencyKey,
      input: { collision: true }
    }));

    expect(() => appendLifecyclePlan(store, plan)).toThrow(/idempotency.*collision|enclosing.*receipt/i);
    expect(store.snapshot().receipts.find((receipt) => receipt.id === collision.id)).toBe(collision);
    expect(listLifecyclePlans(store.snapshot(), SCOPE)).toEqual([]);
  });

  it("never aliases tenant and system authority under the same plan key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const tenant = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_tenant_authority",
      scope: { workspaceId: SCOPE.workspaceId, level: "workspace" }
    });
    const system = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_system_authority",
      authority: { kind: "system-maintenance", authorityId: `system-maintenance:${planInput().actorId}` },
      scope: { workspaceId: SCOPE.workspaceId, level: "system" }
    });

    expect(appendLifecyclePlan(store, tenant).existing).toBe(false);
    expect(() => appendLifecyclePlan(store, system)).toThrow(/authority|scope level|idempotency collision/i);
  });

  it("rejects a different valid authority owner returned by an append race", () => {
    const dataset = createDemoDataset();
    const proposed = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_race_tenant",
      scope: { workspaceId: SCOPE.workspaceId, level: "workspace" }
    });
    const raced = buildLifecyclePlan({
      ...planInput(),
      planId: "plan_race_system",
      authority: { kind: "system-maintenance", authorityId: `system-maintenance:${planInput().actorId}` },
      scope: { workspaceId: SCOPE.workspaceId, level: "system" }
    });
    const racedReceipt = createReceipt({
      id: raced.id,
      workspaceId: raced.scope.workspaceId,
      actorId: raced.actorId,
      toolName: "hub_lifecycle_plan",
      riskLevel: "read",
      status: "planned",
      idempotencyKey: raced.idempotencyKey,
      outputHash: raced.hash,
      input: {
        policyVersion: raced.policyVersion,
        policyHash: raced.policyHash,
        requestFingerprintVersion: raced.requestFingerprintVersion,
        requestFingerprint: raced.requestFingerprint,
        authority: raced.authority.kind,
        scope: raced.scope,
        itemSelectorHashes: raced.items.map((item) => item.selectorHash)
      },
      metadata: {
        lifecyclePlan: raced,
        policyVersion: raced.policyVersion,
        policyHash: raced.policyHash,
        requestFingerprintVersion: raced.requestFingerprintVersion,
        requestFingerprint: raced.requestFingerprint
      }
    });
    const raceStore = {
      snapshot: () => dataset,
      appendReceipt: () => racedReceipt
    };

    expect(() => appendLifecyclePlan(raceStore, proposed))
      .toThrow(/authority|scope level|idempotency collision/i);
  });

  type CandidatePatch = Partial<LifecyclePlan["items"][number]>;

  const candidateDifferences = [
    {
      label: "selector",
      patch: { selectorHash: "b".repeat(64) }
    },
    {
      label: "candidate set",
      patch: { candidateIds: ["approval_a"], eligibleRows: 1 }
    },
    {
      label: "blocked candidates",
      patch: { blockedCandidateIds: ["approval_a"] }
    },
    {
      label: "holds",
      patch: { holdIds: ["hold_a"] }
    },
    {
      label: "apply boundary",
      patch: { applyEnabled: false }
    },
    {
      label: "estimates and totals",
      patch: { estimatedBytes: 1024, estimateStatus: "estimated" as const }
    },
    {
      label: "metadata",
      patch: { metadata: { reason: "different frozen evidence" } }
    }
  ] satisfies Array<{
    label: string;
    patch: CandidatePatch;
  }>;

  function candidatePlan(
    planId: string,
    itemId: string,
    patch: CandidatePatch = {}
  ): RequestBoundLifecyclePlan {
    const input = planInput();
    return withRequestBinding(buildLifecyclePlan({
      ...input,
      planId,
      items: [{ ...input.items[0]!, id: itemId, ...patch }]
    }));
  }

  it.each(candidateDifferences)(
    "rejects an existing same-fingerprint owner with a different $label contract",
    ({ patch }) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const winner = candidatePlan("plan_candidate_winner", "item_candidate_winner");
      const different = candidatePlan("plan_candidate_loser", "item_candidate_loser", patch);

      expect(appendLifecyclePlan(store, winner).existing).toBe(false);
      expect(() => appendLifecyclePlan(store, different))
        .toThrow(/candidate contract|idempotency collision|request fingerprint/i);
    }
  );

  it.each(candidateDifferences)(
    "rejects an append-race same-fingerprint owner with a different $label contract",
    ({ patch }) => {
      const winner = candidatePlan("plan_race_winner", "item_race_winner", patch);
      const proposed = candidatePlan("plan_race_proposed", "item_race_proposed");
      const receiptStore = new InMemoryHubStore(createDemoDataset());
      const winnerReceipt = appendLifecyclePlan(receiptStore, winner).receipt;
      const raceStore = {
        snapshot: () => createDemoDataset(),
        appendReceipt: () => winnerReceipt
      };

      expect(() => appendLifecyclePlan(raceStore, proposed))
        .toThrow(/candidate contract|append race|idempotency collision|request fingerprint/i);
    }
  );

  it("accepts the canonical owner when only random plan, item, and receipt identity differs", () => {
    const winner = candidatePlan("plan_random_winner", "item_random_winner");
    const proposed = candidatePlan("plan_random_proposed", "item_random_proposed");
    const store = new InMemoryHubStore(createDemoDataset());

    expect(appendLifecyclePlan(store, winner).existing).toBe(false);
    expect(appendLifecyclePlan(store, proposed)).toMatchObject({
      existing: true,
      plan: { id: winner.id, hash: winner.hash },
      receipt: { id: winner.id }
    });

    const receiptStore = new InMemoryHubStore(createDemoDataset());
    const winnerReceipt = appendLifecyclePlan(receiptStore, winner).receipt;
    const raceStore = {
      snapshot: () => createDemoDataset(),
      appendReceipt: () => winnerReceipt
    };
    expect(appendLifecyclePlan(raceStore, proposed)).toMatchObject({
      existing: true,
      plan: { id: winner.id, hash: winner.hash },
      receipt: { id: winner.id }
    });
  });

  it("rejects malformed authority, expiry, count, and byte boundaries", () => {
    expect(() => buildLifecyclePlan({
      ...planInput(),
      authority: { kind: "system-maintenance", authorityId: "system" },
      scope: { ...SCOPE, level: "project" }
    })).toThrow(/system scope/);
    expect(() => buildLifecyclePlan({ ...planInput(), expiresAt: NOW })).toThrow(/later than/);
    expect(() => buildLifecyclePlan({
      ...planInput(),
      items: [{ ...planInput().items[0]!, eligibleRows: 1 }]
    })).toThrow(/frozen candidate count/);
    expect(() => buildLifecyclePlan({
      ...planInput(),
      items: [{ ...planInput().items[0]!, estimatedBytes: -1 }]
    })).toThrow(/estimatedBytes/);
  });
});

describe("lifecycle holds and executions", () => {
  it("creates, matches, expires, and explicitly releases scoped holds", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { hold } = createLifecycleHold(store, {
      ...SCOPE,
      registryId: "table:approval_requests",
      candidateId: "approval_a",
      reason: "Preserve incident evidence",
      createdBy: "agent_codex",
      createdAt: NOW,
      expiresAt: "2026-07-25T12:00:00.000Z"
    });

    expect(activeLifecycleHolds(store.snapshot(), SCOPE, NOW).map((item) => item.id)).toEqual([hold.id]);
    expect(lifecycleHoldMatchesItem(hold, buildLifecyclePlan(planInput()).items[0]!)).toBe(true);
    releaseLifecycleHold(store, {
      ...SCOPE,
      actorId: "agent_codex",
      holdId: hold.id,
      reason: "Incident closed",
      releasedAt: LATER
    });
    expect(activeLifecycleHolds(store.snapshot(), SCOPE, LATER)).toEqual([]);
  });

  it.each(["2026-07-25T12:00:00", "2026-02-30T00:00:00Z", "2027-02-29T00:00:00Z", "2026-07-25", "tomorrow", "", " "])(
    "refuses a hold expiresAt of %j: it is not an instant with a zone",
    (expiresAt) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const receiptsBefore = store.snapshot().receipts.length;
      expect(() => createLifecycleHold(store, {
        ...SCOPE,
        registryId: "table:approval_requests",
        reason: "Preserve incident evidence",
        createdBy: "agent_codex",
        createdAt: NOW,
        expiresAt
      })).toThrow(/^Lifecycle hold expiresAt must be an ISO-8601 timestamp with a zone\.$/);
      expect(activeLifecycleHolds(store.snapshot(), SCOPE, NOW)).toEqual([]);
      expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    }
  );

  it.each(["2028-07-25T15:00:00+03:00", "2028-07-25T12:00:00.123456789Z", "2028-02-29T00:00:00Z", "2028-07-25T15:00:00+0300"])(
    "accepts a hold expiresAt of %s as written",
    (expiresAt) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const { hold } = createLifecycleHold(store, {
        ...SCOPE,
        registryId: "table:approval_requests",
        reason: "Preserve incident evidence",
        createdBy: "agent_codex",
        createdAt: NOW,
        expiresAt
      });
      expect(hold.expiresAt).toBe(expiresAt);
      expect(activeLifecycleHolds(store.snapshot(), SCOPE, NOW).map((active) => active.id)).toEqual([hold.id]);
    }
  );

  it("accepts hold and release authority only from authentic lifecycle receipts in the same scope", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { hold } = createLifecycleHold(store, {
      ...SCOPE,
      registryId: "table:approval_requests",
      reason: "Preserve incident evidence",
      createdBy: "agent_codex",
      createdAt: NOW
    });
    const releaseMetadata = {
      lifecycleHoldRelease: {
        holdId: hold.id,
        reason: "spoofed release",
        releasedAt: LATER
      }
    };
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      input: { holdId: hold.id },
      metadata: releaseMetadata
    }));
    store.appendReceipt(createReceipt({
      workspaceId: "ws_other",
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_lifecycle_hold_release",
      riskLevel: "write",
      status: "executed",
      input: { holdId: hold.id },
      metadata: releaseMetadata
    }));

    expect(activeLifecycleHolds(store.snapshot(), SCOPE, LATER).map((item) => item.id)).toEqual([hold.id]);

    releaseLifecycleHold(store, {
      ...SCOPE,
      actorId: "agent_codex",
      holdId: hold.id,
      reason: "Incident closed",
      releasedAt: LATER
    });
    expect(activeLifecycleHolds(store.snapshot(), SCOPE, LATER)).toEqual([]);
  });

  it("keeps malformed hold timestamps active while ignoring malformed releases or untrusted markers", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const hold = {
      id: "hold_malformed_expiry",
      ...SCOPE,
      registryId: "table:approval_requests",
      reason: "Preserve evidence despite damaged expiry metadata",
      createdBy: "agent_codex",
      createdAt: NOW,
      expiresAt: "not-a-timestamp"
    };
    const malformedCreatedAtHold = {
      ...hold,
      id: "hold_malformed_created_at",
      createdAt: "not-a-timestamp",
      expiresAt: "2026-07-24T11:00:00.000Z"
    };
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_lifecycle_hold_create",
      riskLevel: "write",
      status: "executed",
      input: { holdId: hold.id },
      metadata: { lifecycleHold: hold }
    }));
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_lifecycle_hold_create",
      riskLevel: "write",
      status: "executed",
      input: { holdId: malformedCreatedAtHold.id },
      metadata: { lifecycleHold: malformedCreatedAtHold }
    }));
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      input: { holdId: "hold_untrusted_tool" },
      metadata: {
        lifecycleHold: {
          ...hold,
          id: "hold_untrusted_tool",
          expiresAt: undefined
        }
      }
    }));
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_lifecycle_hold_release",
      riskLevel: "write",
      status: "executed",
      input: { holdId: hold.id },
      metadata: {
        lifecycleHoldRelease: {
          holdId: hold.id,
          reason: "damaged release",
          releasedAt: "not-a-timestamp"
        }
      }
    }));
    store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_lifecycle_hold_release",
      riskLevel: "write",
      status: "executed",
      input: { holdId: malformedCreatedAtHold.id },
      metadata: {
        lifecycleHoldRelease: {
          holdId: malformedCreatedAtHold.id,
          reason: "cannot discharge a hold with an unparseable creation boundary",
          releasedAt: LATER
        }
      }
    }));

    const activeIds = activeLifecycleHolds(store.snapshot(), SCOPE, LATER).map((item) => item.id);
    expect(activeIds).toHaveLength(2);
    expect(activeIds).toEqual(expect.arrayContaining([
      "hold_malformed_expiry",
      "hold_malformed_created_at"
    ]));
  });

  it("records one idempotent execution with safe aggregate outcomes", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    appendLifecyclePlan(store, plan);
    const execution: LifecycleExecution = {
      id: "execution_fixture",
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      scope: plan.scope,
      actorId: plan.actorId,
      status: "succeeded",
      startedAt: NOW,
      completedAt: LATER,
      items: [{
        planItemId: plan.items[0]!.id,
        registryId: plan.items[0]!.registryId,
        deleted: 2,
        compacted: 0,
        skipped: 0,
        blocked: 0,
        failed: 0,
        estimatedReusableBytes: null
      }],
      totals: {
        deleted: 2,
        compacted: 0,
        skipped: 0,
        blocked: 0,
        failed: 0,
        estimatedReusableBytes: null
      }
    };

    const appended = appendLifecycleExecution(store, execution);
    expect(appended.existing).toBe(false);
    expect(appendLifecycleExecution(store, execution).existing).toBe(true);
    expect(listLifecycleExecutions(store.snapshot(), SCOPE)).toEqual([execution]);
    expect(appended.receipt.inputHash).toBe(sha256({
      planId: execution.planId,
      planHash: execution.planHash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    }));
    expect(appended.receipt.metadata).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    expect(summarizeLifecycleStatus(store.snapshot(), SCOPE, LATER)).toMatchObject({
      latestPlan: { id: plan.id },
      latestExecution: { id: execution.id },
      expiredUnappliedPlans: 0
    });
  });

  it("lists lifecycle executions only from their exact enclosing apply receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    const cases = ["tool", "status", "id", "scope", "actor", "output", "input", "policy-metadata"] as const;
    for (const mismatch of cases) {
      const execution: LifecycleExecution = {
        id: `execution_spoof_${mismatch}`,
        planId: plan.id,
        planHash: plan.hash,
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH,
        scope: plan.scope,
        actorId: plan.actorId,
        status: "succeeded",
        startedAt: NOW,
        completedAt: LATER,
        items: [],
        totals: {
          deleted: 0,
          compacted: 0,
          skipped: 0,
          blocked: 0,
          failed: 0,
          estimatedReusableBytes: 0
        }
      };
      store.appendReceipt(createReceipt({
        id: mismatch === "id" ? `receipt_spoof_${mismatch}` : execution.id,
        workspaceId: mismatch === "scope" ? "ws_other" : execution.scope.workspaceId,
        projectId: execution.scope.projectId,
        actorId: mismatch === "actor" ? "agent_other" : execution.actorId,
        toolName: mismatch === "tool" ? "hub_record_receipt" : "hub_lifecycle_apply",
        riskLevel: "write",
        status: mismatch === "status" ? "planned" : "executed",
        idempotencyKey: `lifecycle-apply:${execution.planId}:${execution.planHash}`,
        outputHash: mismatch === "output" ? "f".repeat(64) : sha256(execution.totals),
        input: mismatch === "input"
          ? { planId: execution.planId, planHash: execution.planHash }
          : {
              planId: execution.planId,
              planHash: execution.planHash,
              policyVersion: execution.policyVersion,
              policyHash: execution.policyHash
            },
        metadata: {
          lifecycleExecution: execution,
          planId: execution.planId,
          planHash: execution.planHash,
          policyVersion: mismatch === "policy-metadata" ? "data-lifecycle.v1" : execution.policyVersion,
          policyHash: execution.policyHash
        }
      }));
    }

    expect(listLifecycleExecutions(store.snapshot(), SCOPE)
      .filter((execution) => execution.id.startsWith("execution_spoof_"))).toEqual([]);
  });

  it("scopes execution replay to the exact workspace, project, and actor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    const execution: LifecycleExecution = {
      id: "execution_principal_a",
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      scope: plan.scope,
      actorId: plan.actorId,
      status: "succeeded",
      startedAt: NOW,
      completedAt: LATER,
      items: [],
      totals: { deleted: 0, compacted: 0, skipped: 0, blocked: 0, failed: 0, estimatedReusableBytes: 0 }
    };
    const otherActor = { ...execution, id: "execution_principal_b", actorId: "agent_other" };
    const otherScope = {
      ...execution,
      id: "execution_principal_c",
      scope: { workspaceId: "ws_other", projectId: "proj_other", level: "project" as const }
    };

    expect(appendLifecycleExecution(store, execution).existing).toBe(false);
    expect(appendLifecycleExecution(store, otherActor).existing).toBe(false);
    expect(appendLifecycleExecution(store, otherScope).existing).toBe(false);
  });

  it("fails closed when another receipt already owns the exact execution idempotency key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = buildLifecyclePlan(planInput());
    const execution: LifecycleExecution = {
      id: "execution_collision",
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      scope: plan.scope,
      actorId: plan.actorId,
      status: "succeeded",
      startedAt: NOW,
      completedAt: LATER,
      items: [],
      totals: { deleted: 0, compacted: 0, skipped: 0, blocked: 0, failed: 0, estimatedReusableBytes: 0 }
    };
    store.appendReceipt(createReceipt({
      workspaceId: execution.scope.workspaceId,
      projectId: execution.scope.projectId,
      actorId: execution.actorId,
      toolName: "hub_record_receipt",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply:${execution.planId}:${execution.planHash}`,
      input: { collision: true }
    }));

    expect(() => appendLifecycleExecution(store, execution))
      .toThrow(/idempotency.*collision|enclosing.*receipt/i);
    expect(listLifecycleExecutions(store.snapshot(), SCOPE)).toEqual([]);
  });

  it("rejects a different valid execution returned by an append race", () => {
    const dataset = createDemoDataset();
    const plan = buildLifecyclePlan(planInput());
    const proposed: LifecycleExecution = {
      id: "execution_append_candidate",
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      scope: plan.scope,
      actorId: plan.actorId,
      status: "succeeded",
      startedAt: NOW,
      completedAt: LATER,
      items: [],
      totals: { deleted: 0, compacted: 0, skipped: 0, blocked: 0, failed: 0, estimatedReusableBytes: 0 }
    };
    const raced = { ...proposed, id: "execution_append_race" };
    const racedReceipt = createReceipt({
      id: raced.id,
      workspaceId: raced.scope.workspaceId,
      projectId: raced.scope.projectId,
      actorId: raced.actorId,
      toolName: "hub_lifecycle_apply",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `lifecycle-apply:${raced.planId}:${raced.planHash}`,
      outputHash: sha256(raced.totals),
      input: {
        planId: raced.planId,
        planHash: raced.planHash,
        policyVersion: raced.policyVersion,
        policyHash: raced.policyHash
      },
      metadata: {
        lifecycleExecution: raced,
        planId: raced.planId,
        planHash: raced.planHash,
        policyVersion: raced.policyVersion,
        policyHash: raced.policyHash
      }
    });
    const raceStore = {
      snapshot: () => dataset,
      appendReceipt: () => racedReceipt
    };

    expect(() => appendLifecycleExecution(raceStore, proposed))
      .toThrow(/append race|execution candidate|idempotency collision/i);
  });
});
