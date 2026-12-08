import "../src/scheduler-runners.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import type {
  BenchSpanRetentionSelector,
  BenchSpanRetentionStore
} from "../src/data-lifecycle/bench-span-retention.js";
import { encryptPayload } from "../src/encryption.js";
import { createDemoDataset } from "../src/fixtures.js";
import * as janitor from "../src/janitor.js";
import { applyJanitorPlanOnStore, planJanitorOnStore, runJanitorOnStore } from "../src/janitor.js";
import { runDueWorkflowSchedulesViaStore, runWorkflowScheduleNowViaStore } from "../src/scheduler.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubActor, HubDataset, SeatRole, UUID, WorkspaceMember } from "../src/types.js";

// B-JANITOR-SEAT-GATE (security, P1). The janitor's apply path executes tenant mutations: it
// expires approvals and delegation questions, deletes expired ciphertext, settles stale runs,
// repairs orphaned workflow-task receipts and deletes expired bench spans. Before the gate, only
// the approval expiry inside it checked a seat (B-APPROVAL-EXPIRE-NOW), so a viewer or operator
// could plan a run and apply every other item. The rule reused here is the write bar the rest of
// core applies to writes, and the one approval expiry applies: an owner, admin, or editor seat.

const NOW = "2026-07-11T12:00:00.000Z";
const WORKSPACE = "ws_demo";
const PROJECT = "proj_serai";
const FOREIGN_WORKSPACE = "ws_seat_gate_foreign";

const ACTORS = {
  owner: "agent_codex",
  admin: "agent_seat_admin",
  editor: "agent_seat_editor",
  operator: "agent_seat_operator",
  viewer: "agent_readonly",
  disabledEditor: "agent_seat_disabled_editor",
  seatless: "agent_seat_none",
  foreign: "agent_seat_foreign_owner"
} as const;

type SeatCase = keyof typeof ACTORS;

function seatMessage(got: string): string {
  return `Janitor apply requires a write-privileged seat (owner, admin, or editor); got ${got}. ` +
    "Read-only seats may plan or dry-run the janitor but cannot apply it.";
}

function exactly(message: string): RegExp {
  return new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

const REFUSED: ReadonlyArray<[SeatCase, string]> = [
  ["viewer", "viewer"],
  ["operator", "operator"],
  ["disabledEditor", "no active role"],
  ["seatless", "no active role"],
  ["foreign", "no active role"]
];

const ALLOWED: ReadonlyArray<[SeatCase, SeatRole]> = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["editor", "editor"]
];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

function member(id: string, userId: string, role: SeatRole, status: WorkspaceMember["status"] = "active", workspaceId = WORKSPACE): WorkspaceMember {
  return { id, workspaceId, userId, role, status, invitedBy: "user_avenox", createdAt: "2026-05-17T12:00:00.000Z" };
}

function actor(dataset: HubDataset, id: string, ownerId: string, workspaceId = WORKSPACE): HubActor {
  const template = dataset.actors.find((candidate) => candidate.id === "agent_readonly")!;
  return { ...structuredClone(template), id, ownerId, workspaceId, projectId: workspaceId === WORKSPACE ? PROJECT : undefined, label: id, displayName: id };
}

/**
 * Demo dataset plus one actor per seat case: an admin and an operator member, the demo editor
 * (user_ayse) given an agent, an editor whose membership is disabled, an agent whose owning user
 * has no membership, and the owner of a DIFFERENT workspace.
 */
function seatedDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.workspaces.push({ ...structuredClone(dataset.workspaces[0]!), id: FOREIGN_WORKSPACE, ownerId: "user_foreign", slug: "seat-gate-foreign", name: "Foreign" });
  dataset.members.push(
    member("member_seat_admin", "user_seat_admin", "admin"),
    member("member_seat_operator", "user_seat_operator", "operator"),
    member("member_seat_disabled", "user_seat_disabled", "editor", "disabled"),
    member("member_seat_foreign", "user_foreign", "owner", "active", FOREIGN_WORKSPACE)
  );
  dataset.actors.push(
    actor(dataset, ACTORS.admin, "user_seat_admin"),
    actor(dataset, ACTORS.editor, "user_ayse"),
    actor(dataset, ACTORS.operator, "user_seat_operator"),
    actor(dataset, ACTORS.disabledEditor, "user_seat_disabled"),
    actor(dataset, ACTORS.seatless, "user_seat_nobody"),
    actor(dataset, ACTORS.foreign, "user_foreign", FOREIGN_WORKSPACE)
  );
  return dataset;
}

interface Span {
  id: string;
  workspaceId: string;
  projectId?: string;
  at: string;
}

/** The bounded bench-span delete capability, over an in-memory table. */
function withSpanRetention(store: InMemoryHubStore, spans: Span[]) {
  const calls: Array<"holds" | "count" | "list" | "delete"> = [];
  const matches = (span: Span, selector: BenchSpanRetentionSelector) =>
    (!selector.scope.workspaceId ||
      (span.workspaceId === selector.scope.workspaceId && (span.projectId ?? null) === (selector.scope.projectId ?? null))) &&
    Date.parse(span.at) < Date.parse(selector.before) &&
    !(selector.excludeIds ?? []).includes(span.id);
  const retention: BenchSpanRetentionStore = {
    listActiveLifecycleHolds: async () => {
      calls.push("holds");
      return [];
    },
    countExpiredBenchLatencySpans: async (selector) => {
      calls.push("count");
      return spans.filter((span) => matches(span, selector)).length;
    },
    listExpiredBenchLatencySpanIds: async (selector) => {
      calls.push("list");
      return spans.filter((span) => matches(span, selector)).slice(0, selector.limit).map((span) => span.id);
    },
    deleteExpiredBenchLatencySpans: async (selector) => {
      calls.push("delete");
      const ids = new Set(selector.ids);
      const before = spans.length;
      for (let index = spans.length - 1; index >= 0; index -= 1) {
        if (ids.has(spans[index]!.id) && matches(spans[index]!, selector)) spans.splice(index, 1);
      }
      return before - spans.length;
    }
  };
  Object.assign(store, retention);
  return { calls, spans };
}

interface Fixture {
  store: InMemoryHubStore;
  approvalId: UUID;
  questionId: UUID;
  payloadId: UUID;
  runId: UUID;
  orphanTaskId: UUID;
  spans: Span[];
  spanCalls: Array<"holds" | "count" | "list" | "delete">;
}

/** A project scope holding one candidate for every tenant janitor item that mutates state. */
function fixture(dataset: HubDataset = seatedDataset()): Fixture {
  // The demo approval on run_approval_demo lapsed in May. Keep it pending and out of the sweep so
  // the run item below has its own candidate instead of a run the approval expiry already closed.
  dataset.approvals.find((candidate) => candidate.id === "approval_github_push")!.expiresAt = "2026-12-31T00:00:00.000Z";
  // Backdated so the approval TTL and the delegation question TTL have elapsed at NOW.
  vi.setSystemTime(new Date("2026-07-10T10:00:00.000Z"));
  const approval = createApprovalPlan({
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ACTORS.owner,
    toolName: "github.delete_branch",
    reason: "Seat-gate fixture: an approval whose TTL has elapsed.",
    riskLevel: "destructive",
    input: { branch: "seat-gate-fixture" },
    ttlMinutes: 60
  }).approval;
  dataset.approvals.push(approval);
  const key = dataset.keyRecords.find((candidate) => candidate.id === "key_project_serai")!;
  const payload = encryptPayload({
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    resourceType: "provider-response",
    sensitivity: "secret",
    plaintext: "seat-gate fixture ciphertext",
    keyRecord: key,
    expiresAt: "2026-07-10T11:00:00.000Z"
  });
  vi.setSystemTime(new Date(NOW));
  const store = new InMemoryHubStore(dataset);
  store.appendEncryptedPayload(payload);
  const delegated = store.delegateTask({
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: "agent_claude_code",
    surface: "claude-code",
    instructions: "Seat-gate fixture: a delegation whose question will lapse.",
    source: "janitor-seat-gate-test",
    assignedActorId: ACTORS.owner,
    assignedSurface: "codex",
    now: "2026-07-10T10:00:00.000Z"
  });
  const question = store.askDelegationQuestion({
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ACTORS.owner,
    surface: "codex",
    taskId: delegated.task.id,
    body: "Seat-gate fixture: which mode?",
    options: ["bounded", "skip"],
    proposedDefault: "bounded",
    ttlMinutes: 5,
    now: "2026-07-10T10:00:00.000Z"
  });
  const orphan = store.createWorkflowTask({
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId: ACTORS.owner,
    surface: "codex",
    kind: "delegation",
    title: "Seat-gate fixture: a task whose creation receipt pointer was lost.",
    now: NOW
  }).task;
  store.appendWorkflowTask({ ...orphan, receiptId: undefined, sourceReceiptIds: [] });
  const spans: Span[] = [1, 2, 3].map((index) => ({
    id: `seat-gate-span-${index}`,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    at: new Date(Date.parse(NOW) - (30 * 86_400_000) + index * 1_000).toISOString()
  }));
  const retention = withSpanRetention(store, spans);
  return {
    store,
    approvalId: approval.id,
    questionId: question.message.id,
    payloadId: payload.id,
    // The demo run (waiting_approval, untouched since 2026-05-17) is past the 72h reap grace.
    runId: "run_approval_demo",
    orphanTaskId: orphan.id,
    spans: retention.spans,
    spanCalls: retention.calls
  };
}

function planAs(store: InMemoryHubStore, actorId: string, idempotencyKey = `seat-gate:${actorId}`) {
  return planJanitorOnStore(store, {
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId,
    surface: "cli",
    now: NOW,
    idempotencyKey,
    benchSpanRetention: "bounded",
    benchSpanRetentionRequestIntervalMs: 125
  });
}

function applyAs(store: InMemoryHubStore | SupabaseHubStore, actorId: string, plan: { id: string; hash: string }) {
  return applyJanitorPlanOnStore(store, {
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    actorId,
    surface: "cli",
    planId: plan.id,
    planHash: plan.hash,
    now: NOW
  });
}

/** Every tenant state the janitor's mutating items touch, in candidate-addressable form. */
function tenantState(state: Fixture) {
  const dataset = state.store.snapshot();
  return {
    approval: dataset.approvals.find((item) => item.id === state.approvalId)?.status,
    question: (dataset.delegationMessages ?? []).find((item) => item.id === state.questionId)?.status,
    payload: (dataset.encryptedPayloads ?? []).some((item) => item.id === state.payloadId),
    run: dataset.runs.find((item) => item.id === state.runId)?.status,
    orphanReceipt: (dataset.workflowTasks ?? []).find((item) => item.id === state.orphanTaskId)?.receiptId,
    spans: state.spans.length
  };
}

const UNTOUCHED = {
  approval: "pending",
  question: "pending",
  payload: true,
  run: "waiting_approval",
  orphanReceipt: undefined,
  spans: 3
};

describe("the fixture: every mutating tenant item has a frozen candidate", () => {
  it("plans one candidate per item, so a refusal below proves something", async () => {
    const state = fixture();
    expect(tenantState(state)).toEqual(UNTOUCHED);
    const { plan } = await planAs(state.store, ACTORS.owner);
    const candidates = (registryId: string, operation?: string) => plan.items.find((item) =>
      item.registryId === registryId && (!operation || item.operation === operation)
    );
    expect(candidates("table:approval_requests")?.candidateIds).toEqual([state.approvalId]);
    expect(candidates("table:delegation_messages")?.candidateIds).toEqual([state.questionId]);
    expect(candidates("table:encrypted_payloads")?.candidateIds).toEqual([state.payloadId]);
    expect(candidates("table:runs")?.candidateIds).toEqual([state.runId]);
    expect(candidates("table:workflow_tasks")?.candidateIds).toEqual([state.orphanTaskId]);
    expect(candidates("table:bench_latency_spans", "expire-raw-bench-window")).toMatchObject({
      applyEnabled: true,
      eligibleRows: 3
    });
  });
});

describe("applyJanitorPlanOnStore seat gate", () => {
  it.each(REFUSED)("refuses a %s seat before any item mutates, with no receipt", async (seat, got) => {
    const state = fixture();
    // Planning stays open to every seat: it only reports.
    const { plan } = await planAs(state.store, ACTORS[seat]);
    expect(plan.actorId).toBe(ACTORS[seat]);
    const before = structuredClone(state.store.snapshot());
    const callsBefore = state.spanCalls.length;

    await expect(applyAs(state.store, ACTORS[seat], plan)).rejects.toThrowError(exactly(seatMessage(got)));

    expect(tenantState(state)).toEqual(UNTOUCHED);
    expect(state.store.snapshot()).toEqual(before);
    expect(state.spanCalls.slice(callsBefore)).toEqual([]);
    expect(state.store.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub_lifecycle_apply" ||
      receipt.toolName === "hub_lifecycle_apply_item" ||
      receipt.toolName === "hub_expire_encrypted_payload"
    )).toEqual([]);
  });

  it.each(ALLOWED)("applies every item for an %s seat", async (seat) => {
    const state = fixture();
    const { plan } = await planAs(state.store, ACTORS[seat]);

    const { execution } = await applyAs(state.store, ACTORS[seat], plan);

    const item = (registryId: string, operation?: string) => execution.items.find((entry) =>
      entry.registryId === registryId &&
      (!operation || plan.items.find((planned) => planned.id === entry.planItemId)?.operation === operation)
    );
    expect(item("table:approval_requests")).toMatchObject({ deleted: 1, failed: 0 });
    expect(item("table:delegation_messages")).toMatchObject({ deleted: 1, failed: 0 });
    expect(item("table:encrypted_payloads")).toMatchObject({ deleted: 1, failed: 0 });
    expect(item("table:runs")).toMatchObject({ deleted: 1, failed: 0 });
    expect(item("table:workflow_tasks")).toMatchObject({ compacted: 1, failed: 0 });
    expect(item("table:bench_latency_spans", "expire-raw-bench-window")).toMatchObject({ deleted: 3, failed: 0 });
    const after = tenantState(state);
    expect(after).toMatchObject({ approval: "expired", payload: false, spans: 0 });
    expect(after.question).not.toBe("pending");
    expect(after.run).not.toBe("waiting_approval");
    expect(after.orphanReceipt).toEqual(expect.any(String));
  });

  it("checks the seat before the plan lookup, so a refusal reveals nothing about plans", async () => {
    const state = fixture();
    const owned = await planAs(state.store, ACTORS.owner);
    const before = structuredClone(state.store.snapshot());

    // Neither a plan that does not exist nor another actor's plan gets past the seat.
    await expect(applyAs(state.store, ACTORS.viewer, { id: "lifecycle-plan-that-does-not-exist", hash: "0".repeat(64) }))
      .rejects.toThrowError(exactly(seatMessage("viewer")));
    await expect(applyAs(state.store, ACTORS.operator, owned.plan))
      .rejects.toThrowError(exactly(seatMessage("operator")));
    expect(state.store.snapshot()).toEqual(before);
    // The same requests from a writing seat reach the lookup and its own refusals.
    await expect(applyAs(state.store, ACTORS.editor, { id: "lifecycle-plan-that-does-not-exist", hash: "0".repeat(64) }))
      .rejects.toThrow(/was not found in scope/);
    await expect(applyAs(state.store, ACTORS.editor, owned.plan)).rejects.toThrow(/belongs to a different actor/);
  });

  it("keeps the clock check first, then the seat", async () => {
    const state = fixture();
    const { plan } = await planAs(state.store, ACTORS.viewer);
    await expect(applyJanitorPlanOnStore(state.store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTORS.viewer,
      planId: plan.id,
      planHash: plan.hash,
      now: "not-a-clock"
    })).rejects.toThrowError(exactly("Invalid janitor apply clock: not-a-clock"));
  });

  it("judges the seat at apply time: an editor demoted after planning is refused", async () => {
    const state = fixture();
    const { plan } = await planAs(state.store, ACTORS.editor);
    const ayse = state.store.snapshot().members.find((candidate) => candidate.userId === "user_ayse")!;
    ayse.role = "viewer";

    await expect(applyAs(state.store, ACTORS.editor, plan)).rejects.toThrowError(exactly(seatMessage("viewer")));
    expect(tenantState(state)).toEqual(UNTOUCHED);
  });

  it("refuses an exact replay of an applied plan once the actor has lost the seat", async () => {
    const state = fixture();
    const { plan } = await planAs(state.store, ACTORS.editor);
    const first = await applyAs(state.store, ACTORS.editor, plan);
    expect(first.existing).toBe(false);
    state.store.snapshot().members.find((candidate) => candidate.userId === "user_ayse")!.status = "disabled";

    await expect(applyAs(state.store, ACTORS.editor, plan)).rejects.toThrowError(exactly(seatMessage("no active role")));
  });

  it("does not let system-maintenance authority stand in for the seat", async () => {
    // A host that names a viewer as its maintenance actor grants global purge authority, not a
    // tenant write seat. The plan still freezes (planning is a report); the apply is refused before
    // the frozen SQL selectors reach the database.
    const store = new InMemoryHubStore(seatedDataset()) as InMemoryHubStore & {
      runJanitorRpc: ReturnType<typeof vi.fn>;
    };
    Object.defineProperty(store, "capabilities", {
      value: { ...store.capabilities, backendKind: "supabase" }
    });
    store.runJanitorRpc = vi.fn(async (input: { step: string }) => ({
      eligible_rows: 0,
      blocked_rows: 0,
      rollup_groups: input.step === "bench" ? 1 : 0,
      coverage_hash: input.step.charAt(0).repeat(64)
    }));
    const system = (actorId: string) => ({
      authority: { kind: "system-maintenance" as const, authorityId: `system-maintenance:${actorId}` },
      trustedSystemMaintenanceActorId: actorId
    });
    const viewerPlan = await planJanitorOnStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.viewer,
      ...system(ACTORS.viewer),
      now: NOW,
      idempotencyKey: "seat-gate-system-viewer"
    });
    expect(viewerPlan.plan.authority.kind).toBe("system-maintenance");
    const planningCalls = store.runJanitorRpc.mock.calls.length;

    await expect(applyJanitorPlanOnStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.viewer,
      trustedSystemMaintenanceActorId: ACTORS.viewer,
      planId: viewerPlan.plan.id,
      planHash: viewerPlan.plan.hash,
      now: NOW
    })).rejects.toThrowError(exactly(seatMessage("viewer")));
    expect(store.runJanitorRpc.mock.calls).toHaveLength(planningCalls);

    // The configured owner keeps the elevated lane: its apply reaches the frozen SQL steps.
    const ownerPlan = await planJanitorOnStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.owner,
      ...system(ACTORS.owner),
      now: NOW,
      idempotencyKey: "seat-gate-system-owner"
    });
    await applyJanitorPlanOnStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.owner,
      trustedSystemMaintenanceActorId: ACTORS.owner,
      planId: ownerPlan.plan.id,
      planHash: ownerPlan.plan.hash,
      now: NOW
    });
    expect(store.runJanitorRpc.mock.calls.some(([input]) => (input as { dryRun: boolean }).dryRun === false)).toBe(true);
  });
});

describe("assertJanitorApplySeat", () => {
  it.each(ALLOWED)("returns the %s seat", (seat, role) => {
    expect(janitor.assertJanitorApplySeat(seatedDataset(), { workspaceId: WORKSPACE, actorId: ACTORS[seat] })).toBe(role);
  });

  it.each(REFUSED)("refuses a %s seat with the exact message", (seat, got) => {
    expect(() => janitor.assertJanitorApplySeat(seatedDataset(), { workspaceId: WORKSPACE, actorId: ACTORS[seat] }))
      .toThrowError(exactly(seatMessage(got)));
  });

  it("does not read a resource-level write grant as a seat", () => {
    // The demo viewer holds a write grant on one skill. It is a resource override, not a seat.
    const dataset = seatedDataset();
    expect(dataset.resourcePermissions.some((grant) => grant.userId === "user_reader" && grant.permission === "write"))
      .toBe(true);
    expect(() => janitor.assertJanitorApplySeat(dataset, { workspaceId: WORKSPACE, actorId: ACTORS.viewer }))
      .toThrowError(exactly(seatMessage("viewer")));
  });

  it("refuses an unknown workspace even for the demo owner", () => {
    expect(() => janitor.assertJanitorApplySeat(seatedDataset(), { workspaceId: "ws_missing", actorId: ACTORS.owner }))
      .toThrowError(exactly(seatMessage("no active role")));
  });
});

describe("assertJanitorApplySeatOnStore", () => {
  it("authorizes a writing identity omitted from the hydrated actor window", async () => {
    const durable = new InMemoryHubStore(seatedDataset());
    const window = structuredClone(durable.snapshot());
    window.actors = window.actors.filter((row) => row.id !== ACTORS.editor);
    const store = {
      snapshot: () => window,
      readAgentIdentity: durable.readAgentIdentity.bind(durable)
    };

    await expect(janitor.assertJanitorApplySeatOnStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.editor
    })).resolves.toBe("editor");
  });

  it("refuses empty and cross-workspace targeted reads with the existing exact message", async () => {
    const snapshot = seatedDataset();
    snapshot.actors = snapshot.actors.filter((row) => row.id !== ACTORS.owner);
    for (const identity of [undefined, actor(seatedDataset(), ACTORS.owner, "user_avenox", FOREIGN_WORKSPACE)]) {
      await expect(janitor.assertJanitorApplySeatOnStore({
        snapshot: () => snapshot,
        readAgentIdentity: async () => identity
      }, { workspaceId: WORKSPACE, actorId: ACTORS.owner }))
        .rejects.toThrowError(exactly(seatMessage("no active role")));
    }
  });

  it("redacts a targeted-read failure behind a static authorization error", async () => {
    await expect(janitor.assertJanitorApplySeatOnStore({
      snapshot: () => seatedDataset(),
      readAgentIdentity: async () => { throw new Error("backend tenant detail"); }
    }, { workspaceId: WORKSPACE, actorId: "agent-windowed-out" }))
      .rejects.toThrowError(/^Janitor identity authorization is unavailable\.$/);
  });
});

describe("runJanitorOnStore seat gate", () => {
  it.each(REFUSED)("refuses a dryRun:false run for a %s seat before the first step receipt", async (seat, got) => {
    const state = fixture();
    const before = structuredClone(state.store.snapshot());

    await expect(runJanitorOnStore(state.store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTORS[seat],
      dryRun: false,
      now: NOW
    })).rejects.toThrowError(exactly(seatMessage(got)));

    expect(state.store.snapshot()).toEqual(before);
    expect(tenantState(state)).toEqual(UNTOUCHED);
  });

  it("keeps the dry run open to a viewer: it reports and mutates no tenant state", async () => {
    const state = fixture();
    const result = await runJanitorOnStore(state.store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTORS.viewer,
      now: NOW
    });
    expect(result.dryRun).toBe(true);
    expect(result.steps.find((step) => step.step === "delegations")?.result).toEqual({ candidates: 1 });
    expect(tenantState(state)).toEqual(UNTOUCHED);
  });

  it.each(ALLOWED)("still sweeps for an %s seat", async (seat) => {
    const state = fixture();
    const result = await runJanitorOnStore(state.store, {
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      actorId: ACTORS[seat],
      dryRun: false,
      now: NOW
    });
    expect(result.steps.find((step) => step.step === "approvals")).toMatchObject({ status: "succeeded", result: { expired: 1 } });
    expect(result.steps.find((step) => step.step === "delegations")).toMatchObject({ status: "succeeded", result: { expired: 1 } });
    expect(tenantState(state)).toMatchObject({ approval: "expired" });
    expect(tenantState(state).question).not.toBe("pending");
  });
});

describe("janitor whole-run authorization for a windowed-out identity", () => {
  function windowedFixture() {
    const durableIdentityStore = new InMemoryHubStore(seatedDataset());
    const state = fixture();
    const snapshot = state.store.snapshot();
    snapshot.actors = snapshot.actors.filter((row) => row.id !== ACTORS.editor);
    // Two real stores: the served window omits the identity while the keyed identity
    // relation still has it. Only the read interface is routed to that relation.
    const store = new Proxy(state.store, {
      get(target, key) {
        if (key === "readAgentIdentity") return durableIdentityStore.readAgentIdentity.bind(durableIdentityStore);
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    return { state, store, durableIdentityStore };
  }

  it("runs both nested sweeps after authorizing the older writing identity", async () => {
    const { state, store, durableIdentityStore } = windowedFixture();
    const durableBefore = structuredClone(durableIdentityStore.snapshot().actors);
    const result = await runJanitorOnStore(store, { workspaceId: WORKSPACE, projectId: PROJECT,
      actorId: ACTORS.editor, dryRun: false, now: NOW });
    expect(result.steps.find((step) => step.step === "approvals")).toMatchObject({ status: "succeeded", result: { expired: 1 } });
    expect(result.steps.find((step) => step.step === "delegations")).toMatchObject({ status: "succeeded", result: { expired: 1 } });
    expect(tenantState(state).approval).toBe("expired");
    expect(tenantState(state).question).not.toBe("pending");
    expect(durableIdentityStore.snapshot().actors).toEqual(durableBefore);
    expect(store.snapshot().actors.filter((row) => row.id === ACTORS.editor)).toHaveLength(1);
  });

  it("carries the keyed identity into plan application without persisting an actor", async () => {
    const { state, store, durableIdentityStore } = windowedFixture();
    const durableBefore = structuredClone(durableIdentityStore.snapshot().actors);
    const { plan } = await planAs(store, ACTORS.editor, "windowed-identity-plan");
    const { execution } = await applyAs(store, ACTORS.editor, plan);
    for (const registryId of ["table:approval_requests", "table:delegation_messages"]) {
      expect(execution.items.find((item) => item.registryId === registryId)).toMatchObject({ deleted: 1, failed: 0 });
    }
    expect(tenantState(state).approval).toBe("expired");
    expect(tenantState(state).question).not.toBe("pending");
    expect(durableIdentityStore.snapshot().actors).toEqual(durableBefore);
    expect(store.snapshot().actors.filter((row) => row.id === ACTORS.editor)).toHaveLength(1);
  });
});

describe("scheduled janitor seat gate", () => {
  function scheduledFixture() {
    const store = new InMemoryHubStore(seatedDataset());
    // Workspace scope, because a janitor schedule is workspace-global.
    const orphan = store.createWorkflowTask({
      workspaceId: WORKSPACE,
      actorId: ACTORS.owner,
      surface: "codex",
      kind: "delegation",
      title: "Seat-gate fixture: a workspace task whose creation receipt pointer was lost.",
      now: NOW
    }).task;
    store.appendWorkflowTask({ ...orphan, receiptId: undefined, sourceReceiptIds: [] });
    const schedule = store.createWorkflowSchedule({
      workspaceId: WORKSPACE,
      actorId: ACTORS.admin,
      surface: "codex",
      name: "Seat-gate nightly janitor",
      targetKind: "janitor",
      intervalMinutes: 1440,
      nextRunAt: NOW
    }).schedule;
    const orphanReceipt = () => store.snapshot().workflowTasks.find((task) => task.id === orphan.id)?.receiptId;
    const lifecycleReceipts = () => store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_"));
    const demote = () => {
      store.snapshot().members.find((candidate) => candidate.userId === "user_seat_admin")!.role = "viewer";
    };
    return { store, schedule, orphanReceipt, lifecycleReceipts, demote };
  }

  it("keeps a seated schedule running: plan, apply and repair", async () => {
    const { store, schedule, orphanReceipt } = scheduledFixture();
    const result = await runWorkflowScheduleNowViaStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.admin,
      surface: "codex",
      scheduleId: schedule.id,
      now: NOW
    });
    expect(result.lifecyclePlan?.authority.kind).toBe("tenant-lifecycle");
    expect(result.lifecycleExecution?.items.find((item) => item.registryId === "table:workflow_tasks"))
      .toMatchObject({ compacted: 1, failed: 0 });
    expect(orphanReceipt()).toEqual(expect.any(String));
  });

  it("refuses a schedule whose actor lost the seat before it plans or mutates", async () => {
    const { store, schedule, orphanReceipt, lifecycleReceipts, demote } = scheduledFixture();
    demote();

    await expect(runWorkflowScheduleNowViaStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.admin,
      surface: "codex",
      scheduleId: schedule.id,
      now: NOW
    })).rejects.toThrowError(exactly(seatMessage("viewer")));

    expect(lifecycleReceipts()).toEqual([]);
    expect(orphanReceipt()).toBeUndefined();
  });

  it("records the refusal on the schedule row in a due sweep instead of mutating", async () => {
    const { store, schedule, orphanReceipt, lifecycleReceipts, demote } = scheduledFixture();
    demote();

    const result = await runDueWorkflowSchedulesViaStore(store, {
      workspaceId: WORKSPACE,
      actorId: ACTORS.admin,
      surface: "codex",
      now: NOW
    });

    expect(result.ran).toEqual([]);
    const row = result.skipped.find((candidate) => candidate.id === schedule.id);
    expect(row?.metadata?.lastRunError).toBe(seatMessage("viewer"));
    expect(lifecycleReceipts()).toEqual([]);
    expect(orphanReceipt()).toBeUndefined();
  });
});

describe("Supabase backend", () => {
  function offlineSupabaseStore(dataset: HubDataset) {
    const calls: string[] = [];
    // Scope resolution is the only single-row read the apply path needs answered; every other
    // read is an empty table.
    const singleRows: Record<string, Record<string, unknown>> = {
      workspaces: { id: WORKSPACE, owner_id: "user_avenox", slug: "northwind" },
      projects: { id: PROJECT, owner_id: "user_avenox", slug: "serai" }
    };
    function builder(table: string): Record<string, unknown> {
      let single = false;
      const base: Record<string, unknown> = {
        maybeSingle: () => {
          single = true;
          return proxy;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: single ? singleRows[table] ?? null : [], error: null }).then(onFulfilled, onRejected)
      };
      const proxy: Record<string, unknown> = new Proxy(base, {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          return () => proxy;
        }
      });
      calls.push(`from:${table}`);
      return proxy;
    }
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: {
        from: (table: string) => builder(table),
        rpc: (name: string) => {
          calls.push(`rpc:${name}`);
          return Promise.resolve({ data: null, error: null });
        }
      } as unknown as SupabaseClient
    });
    // This fixture proves only that the seat gate reaches the backend; acknowledge the new
    // pre-health durability boundary without pretending its empty PostgREST evaluator persists.
    store.flush = async () => {
      calls.push("flush");
      return { writtenTables: [] };
    };
    return { store, calls };
  }

  it.each(REFUSED)("refuses a %s seat before any Supabase read or write", async (seat, got) => {
    const state = fixture();
    const { plan } = await planAs(state.store, ACTORS[seat]);
    const { store, calls } = offlineSupabaseStore(structuredClone(state.store.snapshot()));
    const before = structuredClone(store.snapshot());

    await expect(applyAs(store, ACTORS[seat], plan)).rejects.toThrowError(exactly(seatMessage(got)));

    expect(calls).toEqual([]);
    expect(store.snapshot()).toEqual(before);
  });

  it("lets a writing seat past the gate onto the backend", async () => {
    const state = fixture();
    const { plan } = await planAs(state.store, ACTORS.editor);
    const { store, calls } = offlineSupabaseStore(structuredClone(state.store.snapshot()));

    const { execution } = await applyAs(store, ACTORS.editor, plan);

    expect(execution.planId).toBe(plan.id);
    expect(calls.length).toBeGreaterThan(0);
    expect((store.snapshot().encryptedPayloads ?? []).some((payload) => payload.id === state.payloadId)).toBe(false);
  });
});
