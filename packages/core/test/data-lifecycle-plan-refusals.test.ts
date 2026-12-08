import { describe, expect, it } from "vitest";
import {
  appendLifecyclePlan,
  buildLifecyclePlan,
  assertCurrentLifecyclePlan,
  loadLifecyclePlan,
  type LifecyclePlan,
  type LifecyclePlanItem
} from "../src/data-lifecycle/plan.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";

// A28: `totals.blockedRows` counts frozen per-row candidate ids, so an item the plan refused
// SQL-globally (a whole relation, no candidate ids to freeze) contributes ZERO to it. The
// lifecycle panel therefore printed "Blocked rows: 0" for a plan that refused a relation
// outright. `totals.refusedItems` is the additive, explicit record of those refusals.

const NOW = "2026-07-24T12:00:00.000Z";
const LATER = "2026-07-24T12:15:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const REQUEST_FINGERPRINT_VERSION = "janitor-plan-request.v1";
const REQUEST_FINGERPRINT = "a".repeat(64);

type ItemInput = Omit<LifecyclePlanItem, "selectorHash"> & { selectorHash?: string };

/** A relation the planner refused SQL-globally: real row count, no frozen candidate ids. */
function sqlGlobalRefusal(overrides: Partial<ItemInput> = {}): ItemInput {
  return {
    id: "item_bench",
    registryId: "table:bench_latency_spans",
    operation: "compact-raw-bench",
    cutoff: NOW,
    queryId: "janitor-bench-retention-v1",
    candidateIds: [],
    eligibleRows: 40,
    estimatedBytes: null,
    estimateStatus: "unavailable",
    applyEnabled: false,
    blockedCandidateIds: [],
    holdIds: [],
    metadata: { applyBlock: "hourly-and-daily-rollup-coverage-required", databaseStep: "bench" },
    ...overrides
  };
}

/** An ordinary tenant item the plan fully intends to apply. */
function appliableItem(overrides: Partial<ItemInput> = {}): ItemInput {
  return {
    id: "item_approvals",
    registryId: "table:approval_requests",
    operation: "expire",
    cutoff: NOW,
    queryId: "expired-approvals-v1",
    candidateIds: ["approval_a", "approval_b"],
    eligibleRows: 2,
    estimatedBytes: null,
    estimateStatus: "unavailable",
    applyEnabled: true,
    blockedCandidateIds: [],
    holdIds: [],
    ...overrides
  };
}

function planWith(items: ItemInput[], level: "project" | "system" = "project") {
  return buildLifecyclePlan({
    planId: "plan_refusals",
    authority: level === "system"
      ? { kind: "system-maintenance", authorityId: "janitor" }
      : { kind: "tenant-lifecycle" },
    scope: level === "system"
      ? { workspaceId: SCOPE.workspaceId, level: "system" }
      : { ...SCOPE, level: "project" },
    actorId: "agent_codex",
    surface: "codex",
    createdAt: NOW,
    expiresAt: LATER,
    idempotencyKey: "refusal-fixture",
    requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
    requestFingerprint: REQUEST_FINGERPRINT,
    items
  });
}

/** Re-freeze a mutated plan so its content hash stays valid and only semantics are under test. */
function reseal(plan: LifecyclePlan): LifecyclePlan {
  const { hash: _hash, ...rest } = plan;
  return { ...rest, hash: sha256(rest) };
}

describe("buildLifecyclePlan — totals.refusedItems", () => {
  it("records a SQL-global refusal that blockedRows cannot see", () => {
    const plan = planWith([sqlGlobalRefusal(), appliableItem()]);

    // The exact reported defect: the blocked-row total is 0 for a plan that refused a relation.
    expect(plan.totals.blockedRows).toBe(0);
    expect(plan.totals.refusedItems).toEqual([{
      itemId: "item_bench",
      registryId: "table:bench_latency_spans",
      operation: "compact-raw-bench",
      reason: "hourly-and-daily-rollup-coverage-required",
      planOnlyRows: 40
    }]);
  });

  it("is an empty list when every item is appliable", () => {
    const plan = planWith([appliableItem()]);
    expect(plan.totals.refusedItems).toEqual([]);
    expect(plan.totals.blockedRows).toBe(0);
  });

  it("leaves blockedRows semantics untouched when a hold blocks frozen candidates", () => {
    const plan = planWith([appliableItem({ blockedCandidateIds: ["approval_a"], holdIds: ["hold_a"] })]);
    expect(plan.totals.blockedRows).toBe(1);
    expect(plan.totals.refusedItems).toEqual([]);
  });

  it("counts only the rows blockedRows does not already carry", () => {
    // A refused item whose candidates ARE frozen and blocked: those rows are already visible in
    // blockedRows, so planOnlyRows must not double-count them.
    const plan = planWith([sqlGlobalRefusal({
      candidateIds: ["span_a", "span_b"],
      eligibleRows: 2,
      blockedCandidateIds: ["span_a", "span_b"]
    })]);
    expect(plan.totals.blockedRows).toBe(2);
    expect(plan.totals.refusedItems?.[0]?.planOnlyRows).toBe(0);
  });

  it("falls back to a named reason when the planner froze no applyBlock", () => {
    const plan = planWith([sqlGlobalRefusal({ metadata: { databaseStep: "bench" } })]);
    expect(plan.totals.refusedItems?.[0]?.reason).toBe("apply-disabled");
  });

  it.each([
    ["an empty applyBlock", ""],
    ["a whitespace applyBlock", "   "]
  ])("falls back to a named reason for %s", (_label, applyBlock) => {
    const plan = planWith([sqlGlobalRefusal({ metadata: { applyBlock } })]);
    expect(plan.totals.refusedItems?.[0]?.reason).toBe("apply-disabled");
  });

  it("records every refused item, in item order", () => {
    const plan = planWith([
      sqlGlobalRefusal(),
      sqlGlobalRefusal({
        id: "item_hook_events",
        registryId: "table:hook_events",
        operation: "purge-live-projections",
        queryId: "janitor-event-retention-v1",
        eligibleRows: 7,
        metadata: { applyBlock: "active-global-lifecycle-hold" }
      }),
      appliableItem()
    ], "system");
    expect(plan.totals.refusedItems?.map((refusal) => refusal.itemId))
      .toEqual(["item_bench", "item_hook_events"]);
    expect(plan.totals.refusedItems?.map((refusal) => refusal.reason))
      .toEqual(["hourly-and-daily-rollup-coverage-required", "active-global-lifecycle-hold"]);
  });

  it("is covered by the plan content hash so a refusal cannot be edited out silently", () => {
    const plan = planWith([sqlGlobalRefusal()]);
    const tampered = { ...plan, totals: { ...plan.totals, refusedItems: [] } };
    expect(() => assertCurrentLifecyclePlan(tampered)).toThrow(/content hash mismatch/);
  });
});

describe("assertCurrentLifecyclePlan — refused-item semantics", () => {
  it("rejects a resealed plan whose refusal summary contradicts its items", () => {
    const plan = planWith([sqlGlobalRefusal()]);
    const tampered = reseal({ ...plan, totals: { ...plan.totals, refusedItems: [] } });
    expect(() => assertCurrentLifecyclePlan(tampered))
      .toThrow(/refused-item summary does not match its frozen items/);
  });

  it("rejects a refusal summary that invents a reason the items never froze", () => {
    const plan = planWith([sqlGlobalRefusal()]);
    const frozen = plan.totals.refusedItems ?? [];
    expect(frozen).toHaveLength(1);
    const tampered = reseal({
      ...plan,
      totals: {
        ...plan.totals,
        refusedItems: frozen.map((refusal) => ({ ...refusal, reason: "looks-better-in-the-ui" }))
      }
    });
    expect(() => assertCurrentLifecyclePlan(tampered))
      .toThrow(/refused-item summary does not match its frozen items/);
  });

  it("still hydrates a plan frozen before the field existed", () => {
    // Backward compatibility: durable plans predating refusedItems must remain readable.
    const plan = planWith([sqlGlobalRefusal()]);
    const { refusedItems: _refusedItems, ...totals } = plan.totals;
    const legacy = reseal({ ...plan, totals });
    expect(() => assertCurrentLifecyclePlan(legacy)).not.toThrow();
    expect(legacy.totals.refusedItems).toBeUndefined();
  });

  it("accepts a plan whose refusal summary matches its items exactly", () => {
    const plan = planWith([sqlGlobalRefusal(), appliableItem()]);
    expect(() => assertCurrentLifecyclePlan(plan)).not.toThrow();
  });
});

/** Strip the field so the plan looks exactly like one frozen before it existed. */
function asLegacyPlan(plan: LifecyclePlan): LifecyclePlan {
  const { refusedItems: _refusedItems, ...totals } = plan.totals;
  return reseal({ ...plan, totals });
}

describe("appendLifecyclePlan — the refusedItems upgrade boundary", () => {
  it("persists and reloads a legacy plan that never recorded refusals", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const legacy = asLegacyPlan(planWith([sqlGlobalRefusal()]));

    const appended = appendLifecyclePlan(store, legacy);
    expect(appended.existing).toBe(false);
    expect(appended.plan.totals.refusedItems).toBeUndefined();

    const reloaded = await loadLifecyclePlan(store, {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      planId: legacy.id,
      planHash: legacy.hash
    });
    expect(reloaded.hash).toBe(legacy.hash);
    expect(reloaded.totals.refusedItems).toBeUndefined();
  });

  it("replays a legacy plan through the candidate contract unchanged", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const legacy = asLegacyPlan(planWith([sqlGlobalRefusal()]));
    appendLifecyclePlan(store, legacy);

    // The candidate-contract comparison IS reached here (same idempotency key, existing owner)
    // and passes: legacy compared against legacy.
    const replay = appendLifecyclePlan(store, legacy);
    expect(replay.existing).toBe(true);
    expect(replay.plan.hash).toBe(legacy.hash);
  });

  it("refuses to treat a post-upgrade rebuild as a replay of a pre-upgrade plan", () => {
    // The self-clearing upgrade boundary documented on planCandidateContract: only a re-plan
    // under an ALREADY-OWNED idempotency key that was frozen before the field existed can reach
    // this, and reporting it is correct — the two candidates do not describe the same totals.
    const store = new InMemoryHubStore(createDemoDataset());
    const rebuilt = planWith([sqlGlobalRefusal()]);
    appendLifecyclePlan(store, asLegacyPlan(rebuilt));

    expect(() => appendLifecyclePlan(store, rebuilt))
      .toThrow(/idempotency collision: frozen lifecycle candidate contract differs/);
  });
});
