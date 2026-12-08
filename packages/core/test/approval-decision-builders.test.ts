import type { SupabaseClient } from "@supabase/supabase-js";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveActorAccess } from "../src/access.js";
import {
  APPROVAL_DECISION_RUN_EVENT_SKIP_KEY,
  APPROVAL_LIFETIME_METADATA_KEY,
  HOST_EXECUTION_TICKET_METADATA_KEY,
  sweepExpiredApprovalsOnStore,
  type ExpireApprovalStoreInput
} from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { hashReceipt, sha256 } from "../src/receipt.js";
import type { AppendRunEventInput } from "../src/run-events.js";
import { InMemoryHubStore } from "../src/store.js";
import type { DecideApprovalStoreInput } from "../src/store.js";
import {
  APPROVAL_EXPIRY_CLOCK_SKEW_MS,
  buildApprovalDecidedRunEventInput,
  buildApprovalDecisionReceiptInput,
  buildApprovalExpiryReceiptInput,
  planApprovalDecision,
  planApprovalExpiry,
  resolveApprovalExpiryAuthority
} from "../src/store/contract.js";
import { createSupabaseStoreContext, SupabaseHubStore } from "../src/supabase-store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import {
  decideApproval as decideSupabaseApproval,
  expireApproval as expireSupabaseApproval
} from "../src/supabase/repositories/approvals.js";
import type { ApprovalRequest, HubActor, HubDataset, ToolCallReceipt, WorkspaceMember } from "../src/types.js";

/**
 * A-STORE-2 pins: who may decide or expire an approval, the receipt each transition appends,
 * and the ApprovalDecided run event — asserted identically against BOTH hand-written backends
 * (InMemoryHubStore and the Supabase approvals repository) so the policy can be single-sourced
 * without either copy drifting. Every throw path is pinned by its exact message, the order of the
 * checks is pinned where it decides which message an attacker sees, and every refused transition
 * must leave the approval, the receipt ledger, and the run timeline untouched.
 */

type DecideResult = ReturnType<InMemoryHubStore["decideApproval"]>;
type ExpireResult = ReturnType<InMemoryHubStore["expireApproval"]>;
type BackendKind = "in-memory" | "supabase-repository";

interface ApprovalBackend {
  decide(input: DecideApprovalStoreInput): DecideResult;
  expire(input: ExpireApprovalStoreInput): ExpireResult;
  snapshot(): HubDataset;
  /** Every input either backend handed its run-event emitter, captured before it ran. */
  runEventInputs: AppendRunEventInput[];
  /** Durable writes the backend queued for flush (the Supabase repository only; in-memory has none). */
  durableWrites(): number;
}

const BACKENDS = ["in-memory", "supabase-repository"] as const;

const NOW = "2026-06-01T10:00:00.000Z";
const DECISION_NOW = "2026-05-19T10:00:00.000Z";
const PROJECT_APPROVAL = "approval_github_push";
const PROJECT_APPROVAL_EXPIRES_AT = "2026-05-19T12:00:00.000Z";
const GLOBAL_APPROVAL = "approval_smartlead";
const HOST_TICKET_APPROVAL = "approval_host_ticket";
const ORPHANED_APPROVAL = "approval_orphaned_requester";
const REJECTED_APPROVAL = "approval_already_rejected";
const RUN_ID = "run_approval_demo";
const DECIDER_ACTOR = "agent_admin";
const DECIDER_USER = "user_admin";
const REASON = "Reviewed the diff and the target branch.";
const SEPARATION_OF_DUTIES_TAIL =
  "A distinct owner/admin seat must decide, or pass ownerOverride to record an explicit owner override.";

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(DECISION_NOW);
});

function exactly(message: string): RegExp {
  return new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

function makeOfflineSupabaseStore(dataset: HubDataset): SupabaseHubStore {
  function makeBuilder(): Record<string, unknown> {
    let single = false;
    const base: Record<string, unknown> = {
      maybeSingle: () => {
        single = true;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: single ? null : [], error: null }).then(onFulfilled, onRejected)
    };
    const proxy: Record<string, unknown> = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return new SupabaseHubStore(dataset, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
    client: { from: () => makeBuilder() } as unknown as SupabaseClient
  });
}

function pendingApproval(overrides: Partial<ApprovalRequest> & Pick<ApprovalRequest, "id">): ApprovalRequest {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "github.push_branch",
    reason: "Seeded approval for the decision-builder pins.",
    riskLevel: "write",
    status: "pending",
    surface: "codex",
    requestedAt: "2026-05-19T08:00:00.000Z",
    ...overrides
  };
}

/**
 * Demo dataset plus: a distinct admin seat (the independent decider), an editor seat, an owner of
 * a DIFFERENT workspace, a host transport ticket, an approval whose requesting actor no longer
 * exists, and an approval that was already rejected.
 */
function seedDataset(): HubDataset {
  const dataset = createDemoDataset();
  const adminMember: WorkspaceMember = {
    id: "member_admin",
    workspaceId: "ws_demo",
    userId: DECIDER_USER,
    role: "admin",
    status: "active",
    invitedBy: "user_avenox",
    createdAt: "2026-05-19T08:00:00.000Z"
  };
  const actor = (overrides: Partial<HubActor> & Pick<HubActor, "id" | "workspaceId" | "ownerId">): HubActor => ({
    projectId: "proj_serai",
    surface: "cli",
    label: overrides.id,
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: overrides.id,
    ...overrides
  });
  dataset.members.push(adminMember);
  dataset.sessions.push({
    id: "session_admin_decider",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: DECIDER_ACTOR,
    state: {},
    createdAt: "2026-05-19T08:00:00.000Z",
    updatedAt: "2026-05-19T08:00:00.000Z"
  });
  dataset.actors.push(
    actor({ id: DECIDER_ACTOR, workspaceId: "ws_demo", ownerId: DECIDER_USER }),
    actor({ id: "agent_editor", workspaceId: "ws_demo", ownerId: "user_ayse" }),
    actor({ id: "agent_foreign_owner", workspaceId: "ws_other", projectId: undefined, ownerId: "user_foreign" })
  );
  dataset.workspaces.push({
    ...structuredClone(dataset.workspaces.find((item) => item.id === "ws_demo")!),
    id: "ws_other",
    ownerId: "user_foreign",
    slug: "other",
    name: "Other Workspace"
  });
  dataset.approvals.push(
    pendingApproval({
      id: HOST_TICKET_APPROVAL,
      expiresAt: PROJECT_APPROVAL_EXPIRES_AT,
      metadata: { [HOST_EXECUTION_TICKET_METADATA_KEY]: { transport: "host" } }
    }),
    pendingApproval({ id: ORPHANED_APPROVAL, actorId: "agent_deleted_requester" }),
    pendingApproval({
      id: REJECTED_APPROVAL,
      status: "rejected",
      decidedBy: "user_avenox",
      decidedAt: "2026-05-19T09:00:00.000Z",
      decisionReason: "No.",
      expiresAt: PROJECT_APPROVAL_EXPIRES_AT
    })
  );
  return dataset;
}

function makeBackend(kind: BackendKind, dataset: HubDataset = seedDataset()): ApprovalBackend {
  const runEventInputs: AppendRunEventInput[] = [];
  if (kind === "in-memory") {
    class RecordingInMemoryStore extends InMemoryHubStore {
      override recordRunEvent(input: AppendRunEventInput) {
        runEventInputs.push(structuredClone(input));
        return super.recordRunEvent(input);
      }
    }
    const store = new RecordingInMemoryStore(dataset);
    return {
      decide: (input) => store.decideApproval(input),
      expire: (input) => store.expireApproval(input),
      snapshot: () => store.snapshot(),
      runEventInputs,
      durableWrites: () => 0
    };
  }
  const ctx = createSupabaseStoreContext(makeOfflineSupabaseStore(dataset));
  let enqueued = 0;
  // Only the emitter and write-queue seams are wrapped; the real recordRunEvent and enqueue still
  // run behind the capture.
  const recordingCtx = new Proxy(ctx, {
    get(target, property, receiver) {
      if (property === "recordRunEvent") {
        return (input: AppendRunEventInput) => {
          runEventInputs.push(structuredClone(input));
          return target.recordRunEvent(input);
        };
      }
      if (property === "enqueue") {
        return (...args: Parameters<SupabaseStoreContext["enqueue"]>) => {
          enqueued += 1;
          return target.enqueue(...args);
        };
      }
      return Reflect.get(target, property, receiver);
    }
  }) as SupabaseStoreContext;
  return {
    decide: (input) => decideSupabaseApproval(recordingCtx, input),
    expire: (input) => expireSupabaseApproval(recordingCtx, input),
    snapshot: () => ctx.dataset,
    runEventInputs,
    durableWrites: () => enqueued
  };
}

function decideInput(overrides: Partial<DecideApprovalStoreInput> = {}): DecideApprovalStoreInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: DECIDER_ACTOR,
    approvalId: PROJECT_APPROVAL,
    decision: "approved",
    decidedBy: DECIDER_USER,
    reason: REASON,
    now: DECISION_NOW,
    ...overrides
  };
}

function expireInput(overrides: Partial<ExpireApprovalStoreInput> = {}): ExpireApprovalStoreInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    approvalId: PROJECT_APPROVAL,
    now: NOW,
    resolution: "expired-unattended",
    ...overrides
  };
}

interface LedgerState {
  approvals: ApprovalRequest[];
  receiptIds: string[];
  runEventIds: string[];
}

function ledgerState(backend: ApprovalBackend): LedgerState {
  const snapshot = backend.snapshot();
  return structuredClone({
    approvals: snapshot.approvals,
    receiptIds: snapshot.receipts.map((receipt) => receipt.id),
    runEventIds: snapshot.runEvents.map((event) => event.id)
  });
}

function approvalIn(backend: ApprovalBackend, approvalId: string): ApprovalRequest | undefined {
  return backend.snapshot().approvals.find((item) => item.id === approvalId);
}

/** The receipt fields that are randomness or wall clock; everything else must match byte-for-byte. */
function stableReceipt(receipt: ToolCallReceipt): Partial<ToolCallReceipt> {
  const { id: _id, requestHash: _requestHash, startedAt: _startedAt, receiptHash: _receiptHash, ...rest } = receipt;
  return rest;
}

function receiptHashVerifies(receipt: ToolCallReceipt): boolean {
  const { receiptHash, ...unhashed } = receipt;
  return hashReceipt(unhashed) === receiptHash;
}

describe.each(BACKENDS)("%s: decideApproval refusals", (kind) => {
  it("refuses a pending approval whose request lifetime has lapsed without writing", () => {
    vi.setSystemTime("2026-05-19T12:00:00.000Z");
    const backend = makeBackend(kind);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput()))
      .toThrowError(exactly(
        `Approval ${PROJECT_APPROVAL} lapsed at ${PROJECT_APPROVAL_EXPIRES_AT}. Request a new approval before deciding it.`
      ));

    expect(ledgerState(backend)).toEqual(before);
    expect(backend.runEventInputs).toEqual([]);
    expect(backend.durableWrites()).toBe(0);
  });

  it("refuses a session borrowed from another principal without writing", () => {
    const backend = makeBackend(kind);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput({ sessionId: "session_skeleton" })))
      .toThrowError(exactly(
        "Approval decision session must belong to the deciding actor in the exact workspace/project scope."
      ));

    expect(ledgerState(backend)).toEqual(before);
    expect(backend.durableWrites()).toBe(0);
  });

  it.each([
    ["ordinary", false, "at the deadline", "2026-05-19T12:00:00.000Z"],
    ["ordinary", false, "after the deadline", "2026-05-19T12:00:00.001Z"],
    ["gate", true, "at the deadline", "2026-05-19T12:00:00.000Z"],
    ["gate", true, "after the deadline", "2026-05-19T12:00:00.001Z"]
  ] as const)("refuses a lapsed request despite a backdated decision clock (%s, gate=%s, %s)", (_label, gate, _boundary, clock) => {
    vi.setSystemTime(new Date(clock));
    const dataset = seedDataset();
    const approval = dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!;
    if (gate) approval.metadata = { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes: 60 } };
    const backend = makeBackend(kind, dataset);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput({ now: "2026-05-19T11:00:00.000Z" })))
      .toThrowError(exactly(
        `Approval ${PROJECT_APPROVAL} lapsed at ${PROJECT_APPROVAL_EXPIRES_AT}. Request a new approval before deciding it.`
      ));
    expect(ledgerState(backend)).toEqual(before);
    expect(backend.runEventInputs).toEqual([]);
    expect(backend.durableWrites()).toBe(0);
  });

  it("refuses a malformed pending deadline without writing", () => {
    const dataset = seedDataset();
    dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!.expiresAt = "invalid-deadline";
    const backend = makeBackend(kind, dataset);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput()))
      .toThrowError(exactly(`Approval ${PROJECT_APPROVAL} lapsed at invalid-deadline. Request a new approval before deciding it.`));
    expect(ledgerState(backend)).toEqual(before);
    expect(backend.runEventInputs).toEqual([]);
    expect(backend.durableWrites()).toBe(0);
  });

  it.each([
    ["nonexistent", undefined],
    ["other-workspace", { workspaceId: "ws_other" }],
    ["other-project", { projectId: "proj_avenoxos" }],
    ["workspace-global", { projectId: undefined }],
    ["other-actor", { actorId: "agent_codex" }]
  ] as const)("refuses a %s explicit decider session without writing", (_label, overrides) => {
    const dataset = seedDataset();
    const session = dataset.sessions.find((item) => item.id === "session_admin_decider")!;
    if (overrides) Object.assign(session, overrides);
    const backend = makeBackend(kind, dataset);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput({ sessionId: overrides ? session.id : "session_does_not_exist" })))
      .toThrowError(exactly("Approval decision session must belong to the deciding actor in the exact workspace/project scope."));
    expect(ledgerState(backend)).toEqual(before);
    expect(backend.runEventInputs).toEqual([]);
    expect(backend.durableWrites()).toBe(0);
  });
  it.each([
    [
      "an unnormalized decision verb",
      { decision: "approve" as DecideApprovalStoreInput["decision"] },
      'Approval decision must be "approved" or "rejected"; got "approve". (Normalize "approve"/"reject"/"deny" before calling the store.)'
    ],
    [
      "a viewer seat",
      { actorId: "agent_readonly", decidedBy: "user_reader" },
      "Approval decisions require an owner or admin actor; got viewer."
    ],
    [
      "an editor seat",
      { actorId: "agent_editor", decidedBy: "user_ayse" },
      "Approval decisions require an owner or admin actor; got editor."
    ],
    [
      "an actor unknown to the workspace",
      { actorId: "agent_never_enrolled", decidedBy: undefined },
      "Approval decisions require an owner or admin actor; got no active role."
    ],
    [
      "an owner actor enrolled in a different workspace",
      { actorId: "agent_foreign_owner", decidedBy: "user_foreign" },
      "Approval decisions require an owner or admin actor; got no active role."
    ],
    [
      "a decidedBy naming a user other than the acting actor's owner",
      { decidedBy: "user_avenox" },
      "Approval decidedBy must match the acting actor owner."
    ],
    [
      "an approval id that does not exist",
      { approvalId: "approval_does_not_exist" },
      "Approval approval_does_not_exist not found in scope."
    ],
    [
      "a project-scoped approval decided from a sibling project",
      { projectId: "proj_avenoxos" },
      "Approval decision principal does not belong to the current scope."
    ],
    [
      "a project-scoped approval decided from workspace-global scope",
      { projectId: undefined },
      `Approval ${PROJECT_APPROVAL} not found in scope.`
    ],
    [
      "an approval decided by the owner of a different workspace",
      { workspaceId: "ws_other", projectId: undefined, actorId: "agent_foreign_owner", decidedBy: "user_foreign" },
      `Approval ${PROJECT_APPROVAL} not found in scope.`
    ],
    [
      "a host transport ticket",
      { approvalId: HOST_TICKET_APPROVAL },
      `Approval ${HOST_TICKET_APPROVAL} is host transport state and cannot receive a human decision.`
    ],
    [
      "an approval that was already rejected",
      { approvalId: REJECTED_APPROVAL },
      `Approval ${REJECTED_APPROVAL} is already rejected.`
    ],
    [
      "a self-approval without an owner override",
      { actorId: "agent_codex", decidedBy: "user_avenox" },
      `Separation of duties: user user_avenox owns the actor that requested approval ${PROJECT_APPROVAL} and cannot decide it. ${SEPARATION_OF_DUTIES_TAIL}`
    ],
    [
      "an approval whose requesting actor cannot be resolved",
      { approvalId: ORPHANED_APPROVAL },
      `Separation of duties: the actor that requested approval ${ORPHANED_APPROVAL} cannot be resolved, so the decision cannot be confirmed as independent. ${SEPARATION_OF_DUTIES_TAIL}`
    ]
  ] as const)("refuses %s with the exact message and no side effect", (_label, overrides, message) => {
    const backend = makeBackend(kind);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput(overrides))).toThrowError(exactly(message));

    expect(ledgerState(backend)).toEqual(before);
    expect(backend.runEventInputs).toEqual([]);
  });

  it("refuses an actor with no owning user (vacuous owner match fails closed)", () => {
    // A workspace whose ownerId is missing used to make `actor.ownerId === workspace.ownerId` true
    // for an actor that has no owner either, so resolveActorAccess handed back role "owner" with
    // NO user. The shared workspace-membership rule now requires a user before ownership or a
    // member row can grant any role, so the refusal moves to the seat check. Either way the
    // decision is refused: nobody accountable can be recorded as decidedBy.
    const dataset = seedDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
    delete (workspace as { ownerId?: string }).ownerId;
    dataset.actors.push({
      ...structuredClone(dataset.actors.find((item) => item.id === DECIDER_ACTOR)!),
      id: "agent_unowned",
      ownerId: undefined as unknown as string
    });
    expect(resolveActorAccess(dataset, "ws_demo", "agent_unowned")).toMatchObject({ role: undefined, userId: undefined });
    const backend = makeBackend(kind, dataset);
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput({ actorId: "agent_unowned", decidedBy: undefined })))
      .toThrowError(exactly("Approval decisions require an owner or admin actor; got no active role."));
    expect(ledgerState(backend)).toEqual(before);
  });

  it("refuses a second decision on an approval it just decided", () => {
    const backend = makeBackend(kind);
    backend.decide(decideInput());
    const before = ledgerState(backend);

    expect(() => backend.decide(decideInput({ decision: "rejected" })))
      .toThrowError(exactly(`Approval ${PROJECT_APPROVAL} is already approved.`));
    expect(ledgerState(backend)).toEqual(before);
    expect(approvalIn(backend, PROJECT_APPROVAL)?.status).toBe("approved");
  });

  describe("check order (which refusal an unauthorized caller sees)", () => {
    it("validates the decision vocabulary before the seat", () => {
      const backend = makeBackend(kind);
      expect(() => backend.decide(decideInput({
        actorId: "agent_readonly",
        decidedBy: "user_reader",
        decision: "reject" as DecideApprovalStoreInput["decision"]
      }))).toThrowError(/^Approval decision must be "approved" or "rejected"; got "reject"\./);
    });

    it("authorizes the seat before looking the approval up, so it is no existence oracle", () => {
      const backend = makeBackend(kind);
      expect(() => backend.decide(decideInput({
        actorId: "agent_readonly",
        decidedBy: "user_reader",
        approvalId: "approval_does_not_exist"
      }))).toThrowError(exactly("Approval decisions require an owner or admin actor; got viewer."));
    });

    it("checks decidedBy before looking the approval up", () => {
      const backend = makeBackend(kind);
      expect(() => backend.decide(decideInput({ decidedBy: "user_avenox", approvalId: "approval_does_not_exist" })))
        .toThrowError(exactly("Approval decidedBy must match the acting actor owner."));
    });

    it("reports a host ticket as transport state even when it is not pending", () => {
      const dataset = seedDataset();
      dataset.approvals.find((item) => item.id === HOST_TICKET_APPROVAL)!.status = "approved";
      const backend = makeBackend(kind, dataset);
      expect(() => backend.decide(decideInput({ approvalId: HOST_TICKET_APPROVAL })))
        .toThrowError(exactly(`Approval ${HOST_TICKET_APPROVAL} is host transport state and cannot receive a human decision.`));
    });

    it("reports an already-decided approval before separation of duties", () => {
      const backend = makeBackend(kind);
      expect(() => backend.decide(decideInput({
        approvalId: REJECTED_APPROVAL,
        actorId: "agent_codex",
        decidedBy: "user_avenox"
      }))).toThrowError(exactly(`Approval ${REJECTED_APPROVAL} is already rejected.`));
    });
  });
});

describe.each(BACKENDS)("%s: decideApproval commits", (kind) => {
  it("binds a validated explicit decider session while retaining requester provenance", () => {
    const dataset = seedDataset();
    dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!.sessionId = "session_skeleton";
    const backend = makeBackend(kind, dataset);

    const { receipt } = backend.decide(decideInput({ sessionId: "session_admin_decider" }));

    expect(receipt.sessionId).toBe("session_admin_decider");
    expect(receipt.metadata?.requesterSessionId).toBe("session_skeleton");
    expect(receipt.metadata?.sessionBindingSkipped).toBeUndefined();
    expect(approvalIn(backend, PROJECT_APPROVAL)!.sessionId).toBe("session_skeleton");
    expect(backend.snapshot().runEvents.find((event) => event.approvalId === PROJECT_APPROVAL && event.eventType === "ApprovalDecided"))
      .toMatchObject({ actorId: "agent_codex", sessionId: "session_skeleton", receiptId: receipt.id });
  });

  it.each(["approved", "rejected"] as const)("permits %s one millisecond before the pending deadline", (decision) => {
    vi.setSystemTime(new Date("2026-05-19T11:59:59.999Z"));
    const backend = makeBackend(kind);

    const { approval, receipt } = backend.decide(decideInput({ decision }));

    expect(approval.status).toBe(decision);
    expect(receipt.status).toBe("executed");
    expect(approval.decisionReceiptId).toBe(receipt.id);
  });

  // B-C3-APPROVAL-DECIDER-SESSION: naming the request's own session, as its requester, is what the
  // conservative fallback already binds. It needs no session row; nobody else may name it.
  describe("the requester's own session named explicitly", () => {
    const REQUESTER_SESSION = "session_requester_without_a_row";

    function selfDecision(overrides: Partial<DecideApprovalStoreInput> = {}) {
      const dataset = seedDataset();
      const approval = dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!;
      approval.sessionId = REQUESTER_SESSION;
      expect(dataset.sessions.some((item) => item.id === REQUESTER_SESSION)).toBe(false);
      const backend = makeBackend(kind, dataset);
      return {
        backend,
        input: decideInput({
          actorId: approval.actorId,
          decidedBy: "user_avenox",
          ownerOverride: true,
          sessionId: REQUESTER_SESSION,
          ...overrides
        })
      };
    }

    it("binds the same session the omission binds, without a session row", () => {
      const named = selfDecision();
      const omitted = selfDecision({ sessionId: undefined });

      const namedReceipt = named.backend.decide(named.input).receipt;
      const omittedReceipt = omitted.backend.decide(omitted.input).receipt;

      expect(namedReceipt.sessionId).toBe(REQUESTER_SESSION);
      expect(omittedReceipt.sessionId).toBe(REQUESTER_SESSION);
      expect(namedReceipt.metadata?.requesterSessionId).toBeUndefined();
    });

    it.each([
      ["another actor", { actorId: DECIDER_ACTOR, decidedBy: DECIDER_USER, ownerOverride: undefined }],
      ["a different session id", { sessionId: "session_some_other_unbound" }]
    ] as const)("is refused for %s, with nothing written", (_label, overrides) => {
      const { backend, input } = selfDecision(overrides);
      const before = ledgerState(backend);

      expect(() => backend.decide(input))
        .toThrowError(exactly("Approval decision session must belong to the deciding actor in the exact workspace/project scope."));
      expect(ledgerState(backend)).toEqual(before);
      expect(backend.durableWrites()).toBe(0);
    });
  });

  // B-C3-LAPSED-APPROVAL-DECISION: the lapsed guard refuses a GRANT only. A rejection removes
  // authority, and `hub approval deny-stale` closes out exactly these rows through this planner.
  it.each([
    ["ordinary", false, "at the deadline", "2026-05-19T12:00:00.000Z", PROJECT_APPROVAL_EXPIRES_AT],
    ["ordinary", false, "long after the deadline", "2026-09-01T00:00:00.000Z", PROJECT_APPROVAL_EXPIRES_AT],
    ["gate", true, "after the deadline", "2026-05-19T12:00:00.001Z", PROJECT_APPROVAL_EXPIRES_AT],
    ["malformed deadline", false, "any clock", "2026-05-19T10:00:00.000Z", "invalid-deadline"]
  ] as const)("still records a rejection of a lapsed pending request (%s, gate=%s, %s)", (_label, gate, _boundary, clock, expiresAt) => {
    vi.setSystemTime(new Date(clock));
    const dataset = seedDataset();
    const seeded = dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!;
    seeded.expiresAt = expiresAt;
    if (gate) seeded.metadata = { [APPROVAL_LIFETIME_METADATA_KEY]: { kind: "gate", grantTtlMinutes: 60 } };
    const backend = makeBackend(kind, dataset);

    const { approval, receipt } = backend.decide(decideInput({ decision: "rejected" }));

    expect(approval.status).toBe("rejected");
    expect(approval.decisionReceiptId).toBe(receipt.id);
    expect(receipt.status).toBe("executed");
    expect(receipt).toMatchObject({ toolName: "hub_decide_approval", approvalId: PROJECT_APPROVAL });
    // The rejected row can never be granted afterwards: the pending guard now refuses it.
    expect(() => backend.decide(decideInput()))
      .toThrowError(exactly(`Approval ${PROJECT_APPROVAL} is already rejected.`));
  });

  it("never turns a lapsed pending request into an approved one, whatever clock the caller sends", () => {
    vi.setSystemTime(new Date("2026-05-19T12:00:00.000Z"));
    const backend = makeBackend(kind);

    for (const now of [undefined, "2026-05-19T09:00:00.000Z", "1970-01-01T00:00:00.000Z"]) {
      expect(() => backend.decide(decideInput({ now }))).toThrowError(/ lapsed at /);
    }
    expect(approvalIn(backend, PROJECT_APPROVAL)!.status).toBe("pending");
    expect(backend.durableWrites()).toBe(0);
  });

  it.each(["approved", "rejected"] as const)("preserves a legacy no-TTL %s decision", (decision) => {
    vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
    const backend = makeBackend(kind);

    const { approval, receipt } = backend.decide(decideInput({ approvalId: GLOBAL_APPROVAL, decision }));

    expect(approval.status).toBe(decision);
    expect(receipt.status).toBe("executed");
    expect(approval.decisionReceiptId).toBe(receipt.id);
  });
  it("records the decision on the approval and links the decision receipt", () => {
    const backend = makeBackend(kind);
    const before = structuredClone(approvalIn(backend, PROJECT_APPROVAL)!);

    const result = backend.decide(decideInput());

    expect(result.approval).toEqual({
      ...before,
      status: "approved",
      decidedBy: DECIDER_USER,
      decidedAt: DECISION_NOW,
      decisionReason: REASON,
      decisionReceiptId: result.receipt.id
    });
    expect(approvalIn(backend, PROJECT_APPROVAL)).toEqual(result.approval);
    expect(backend.snapshot().receipts.filter((receipt) => receipt.id === result.receipt.id)).toEqual([result.receipt]);
  });

  it("builds the hub_decide_approval receipt from the decision, never from mutable approval state", () => {
    const backend = makeBackend(kind);

    const { receipt } = backend.decide(decideInput());

    const hashedInput = { approvalId: PROJECT_APPROVAL, decision: "approved", reason: REASON };
    expect(receipt).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: DECIDER_ACTOR,
      toolName: "hub_decide_approval",
      riskLevel: "write",
      status: "executed",
      approvalId: PROJECT_APPROVAL,
      inputHash: sha256(hashedInput),
      outputHash: sha256(hashedInput)
    });
    expect(receipt.sessionId).toBeUndefined();
    expect(receipt.metadata).toEqual({
      requestReceiptId: "receipt_approval",
      policyDecisionEventId: undefined,
      decidedBy: DECIDER_USER,
      requesterUserId: "user_avenox",
      selfApprovalOverride: false
    });
    expect(Object.keys(receipt.metadata ?? {}).sort()).toEqual([
      "decidedBy",
      "policyDecisionEventId",
      "requestReceiptId",
      "requesterUserId",
      "selfApprovalOverride"
    ]);
    expect(receiptHashVerifies(receipt)).toBe(true);
  });

  it("adds the skipped session binding to the receipt metadata for a cross-actor decision", () => {
    const dataset = seedDataset();
    dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!.sessionId = "session_skeleton";
    const backend = makeBackend(kind, dataset);

    const { receipt } = backend.decide(decideInput());

    expect(receipt.sessionId).toBeUndefined();
    expect(Object.keys(receipt.metadata ?? {}).sort()).toEqual([
      "decidedBy",
      "policyDecisionEventId",
      "requestReceiptId",
      "requesterSessionId",
      "requesterUserId",
      "selfApprovalOverride",
      "sessionBindingSkipped"
    ]);
    expect(receipt.metadata).toMatchObject({
      requesterSessionId: "session_skeleton",
      sessionBindingSkipped: "cross-actor-session"
    });
  });

  it("records an owner-overridden self-approval on the receipt", () => {
    const backend = makeBackend(kind);

    const { approval, receipt } = backend.decide(decideInput({
      actorId: "agent_codex",
      decidedBy: "user_avenox",
      ownerOverride: true
    }));

    expect(approval.decidedBy).toBe("user_avenox");
    expect(receipt.metadata).toMatchObject({ requesterUserId: "user_avenox", selfApprovalOverride: true });
  });

  it("does not record an override that the decision did not need", () => {
    const backend = makeBackend(kind);

    const { receipt } = backend.decide(decideInput({ ownerOverride: true }));

    expect(receipt.metadata).toMatchObject({ requesterUserId: "user_avenox", selfApprovalOverride: false });
  });

  it("lets an explicit override decide an approval whose requester cannot be resolved, and says so", () => {
    const backend = makeBackend(kind);

    const { approval, receipt } = backend.decide(decideInput({ approvalId: ORPHANED_APPROVAL, ownerOverride: true }));

    expect(approval.status).toBe("approved");
    expect(receipt.metadata?.requesterUserId).toBeUndefined();
    expect(receipt.metadata).toMatchObject({ selfApprovalOverride: true, decidedBy: DECIDER_USER });
  });

  it.each([
    ["omitted", undefined],
    ["an empty string", ""]
  ])("records the acting actor's owner as decidedBy when decidedBy is %s", (_label, decidedBy) => {
    const backend = makeBackend(kind);

    const { approval, receipt } = backend.decide(decideInput({ decidedBy }));

    expect(approval.decidedBy).toBe(DECIDER_USER);
    expect(receipt.metadata?.decidedBy).toBe(DECIDER_USER);
  });

  it("stamps decidedAt from the clock when the caller supplies no now", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-02T08:30:00.000Z"));
    const backend = makeBackend(kind);
    approvalIn(backend, PROJECT_APPROVAL)!.expiresAt = "2026-06-03T08:30:00.000Z";

    const { approval } = backend.decide(decideInput({ now: undefined }));

    expect(approval.decidedAt).toBe("2026-06-02T08:30:00.000Z");
  });

  it.each([
    ["approved", "succeeded"],
    ["rejected", "blocked"]
  ] as const)("emits one ApprovalDecided run event for a %s decision with run status %s", (decision, status) => {
    const backend = makeBackend(kind);

    const { approval, receipt } = backend.decide(decideInput({ decision }));

    expect(approval.status).toBe(decision);
    expect(backend.runEventInputs).toEqual([
      {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: RUN_ID,
        surface: "codex",
        eventType: "ApprovalDecided",
        status,
        title: `Approval ${decision} for github.push_branch`,
        safePayload: {
          approvalId: PROJECT_APPROVAL,
          decision,
          reason: REASON,
          requestReceiptId: "receipt_approval",
          decisionReceiptId: receipt.id,
          decidedByActorId: DECIDER_ACTOR,
          decidedBy: DECIDER_USER
        },
        toolName: "github.push_branch",
        risk: "write",
        receiptId: receipt.id,
        approvalId: PROJECT_APPROVAL,
        policyDecisionEventId: undefined,
        idempotencyKey: `approval-decision:${PROJECT_APPROVAL}`
      }
    ]);
    // The emitter's inputs carry neither an actor nor a session: the run keeps its own binding.
    expect(backend.runEventInputs[0]).not.toHaveProperty("actorId");
    expect(backend.runEventInputs[0]).not.toHaveProperty("sessionId");
    expect(approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]).toBeUndefined();
  });

  it("emits no run event when the approval names no run", () => {
    const backend = makeBackend(kind);

    const { approval } = backend.decide(decideInput({ approvalId: GLOBAL_APPROVAL }));

    expect(approval.status).toBe("approved");
    expect(backend.runEventInputs).toEqual([]);
    expect(approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]).toBeUndefined();
  });

  it("emits no run event and records no skip when the named run is not in the dataset", () => {
    const dataset = seedDataset();
    dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!.runId = "run_that_was_never_started";
    const backend = makeBackend(kind, dataset);

    const { approval } = backend.decide(decideInput());

    expect(approval.status).toBe("approved");
    expect(backend.runEventInputs).toEqual([]);
    expect(approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]).toBeUndefined();
  });

  it("commits and records the decisionRunEventSkipped marker when the run is terminal", () => {
    const dataset = seedDataset();
    dataset.runs.find((item) => item.id === RUN_ID)!.status = "failed";
    const backend = makeBackend(kind, dataset);

    const { approval, receipt } = backend.decide(decideInput());

    expect(APPROVAL_DECISION_RUN_EVENT_SKIP_KEY).toBe("decisionRunEventSkipped");
    expect(approval.status).toBe("approved");
    expect(approval.decisionReceiptId).toBe(receipt.id);
    expect(approval.metadata?.decisionRunEventSkipped).toMatch(/^Run run_approval_demo is already failed/);
    expect(approvalIn(backend, PROJECT_APPROVAL)?.metadata?.decisionRunEventSkipped)
      .toBe(approval.metadata?.decisionRunEventSkipped);
    // The emitter was asked (and refused), so the attempted input is still the canonical one.
    expect(backend.runEventInputs).toHaveLength(1);
    expect(backend.runEventInputs[0]?.idempotencyKey).toBe(`approval-decision:${PROJECT_APPROVAL}`);
    expect(backend.snapshot().runEvents.some(
      (event) => event.eventType === "ApprovalDecided" && event.approvalId === PROJECT_APPROVAL
    )).toBe(false);
  });

  it("keeps existing approval metadata when it adds the skip marker", () => {
    const dataset = seedDataset();
    dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!.metadata = { requestOrigin: "gate" };
    dataset.runs.find((item) => item.id === RUN_ID)!.status = "succeeded";
    const backend = makeBackend(kind, dataset);

    const { approval } = backend.decide(decideInput());

    expect(approval.metadata).toEqual({
      requestOrigin: "gate",
      decisionRunEventSkipped: expect.stringMatching(/^Run run_approval_demo is already succeeded/)
    });
  });
});

describe.each(BACKENDS)("%s: expireApproval", (kind) => {
  it.each([
    [
      "an expiry resolution that is not expired-unattended",
      { resolution: "approved" as ExpireApprovalStoreInput["resolution"] },
      "Unsupported approval expiry resolution: approved"
    ],
    [
      "an approval id that does not exist",
      { approvalId: "approval_does_not_exist" },
      "Approval approval_does_not_exist not found in scope."
    ],
    [
      "a project-scoped approval expired from a sibling project",
      { projectId: "proj_avenoxos" },
      "Approval expiry principal does not belong to the current scope."
    ],
    [
      "an approval expired from a different workspace",
      { workspaceId: "ws_other", projectId: undefined, actorId: "agent_foreign_owner" },
      `Approval ${PROJECT_APPROVAL} not found in scope.`
    ],
    [
      "an approval that is no longer pending",
      { approvalId: REJECTED_APPROVAL },
      `Approval ${REJECTED_APPROVAL} is already rejected.`
    ],
    [
      "an approval with no expiresAt TTL",
      { approvalId: GLOBAL_APPROVAL, projectId: undefined },
      `Approval ${GLOBAL_APPROVAL} has no expiresAt TTL.`
    ],
    [
      "an approval whose TTL has not elapsed",
      { now: "2026-05-19T11:59:59.999Z" },
      `Approval ${PROJECT_APPROVAL} has not expired.`
    ]
  ] as const)("refuses %s with the exact message and no side effect", (_label, overrides, message) => {
    const backend = makeBackend(kind);
    const before = ledgerState(backend);

    expect(() => backend.expire(expireInput(overrides))).toThrowError(exactly(message));

    expect(ledgerState(backend)).toEqual(before);
  });

  it("validates the resolution before looking the approval up", () => {
    const backend = makeBackend(kind);
    expect(() => backend.expire(expireInput({
      approvalId: "approval_does_not_exist",
      resolution: "rejected" as ExpireApprovalStoreInput["resolution"]
    }))).toThrowError(exactly("Unsupported approval expiry resolution: rejected"));
  });

  it("reports a decided approval before its missing TTL", () => {
    const dataset = seedDataset();
    const decided = dataset.approvals.find((item) => item.id === REJECTED_APPROVAL)!;
    delete decided.expiresAt;
    const backend = makeBackend(kind, dataset);
    expect(() => backend.expire(expireInput({ approvalId: REJECTED_APPROVAL })))
      .toThrowError(exactly(`Approval ${REJECTED_APPROVAL} is already rejected.`));
  });

  it("refuses to expire an approval a second time", () => {
    const backend = makeBackend(kind);
    backend.expire(expireInput());
    const before = ledgerState(backend);

    expect(() => backend.expire(expireInput()))
      .toThrowError(exactly(`Approval ${PROJECT_APPROVAL} is already expired.`));
    expect(ledgerState(backend)).toEqual(before);
  });

  it.each([
    ["exactly at its expiresAt", PROJECT_APPROVAL_EXPIRES_AT],
    ["after its expiresAt", NOW]
  ])("expires an approval %s and appends the hub_expire_approval receipt", (_label, now) => {
    const backend = makeBackend(kind);
    const before = structuredClone(approvalIn(backend, PROJECT_APPROVAL)!);

    const { approval, receipt } = backend.expire(expireInput({ now }));

    expect(approval).toEqual({
      ...before,
      status: "expired",
      decidedAt: now,
      decisionReason: "expired-unattended",
      decisionReceiptId: receipt.id
    });
    expect(approval.decidedBy).toBeUndefined();
    expect(approvalIn(backend, PROJECT_APPROVAL)).toEqual(approval);
    expect(receipt).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub_expire_approval",
      riskLevel: "write",
      status: "executed",
      approvalId: PROJECT_APPROVAL,
      inputHash: sha256({
        approvalId: PROJECT_APPROVAL,
        expiresAt: PROJECT_APPROVAL_EXPIRES_AT,
        resolution: "expired-unattended"
      }),
      outputHash: sha256({ approvalId: PROJECT_APPROVAL, status: "expired", resolution: "expired-unattended" })
    });
    expect(receipt.metadata).toEqual({
      requestReceiptId: "receipt_approval",
      policyDecisionEventId: undefined,
      resolution: "expired-unattended"
    });
    expect(Object.keys(receipt.metadata ?? {}).sort()).toEqual([
      "policyDecisionEventId",
      "requestReceiptId",
      "resolution"
    ]);
    expect(receiptHashVerifies(receipt)).toBe(true);
    expect(backend.snapshot().receipts.filter((item) => item.id === receipt.id)).toEqual([receipt]);
    expect(backend.runEventInputs).toEqual([]);
  });

  it("accepts an omitted resolution as expired-unattended", () => {
    const backend = makeBackend(kind);

    const { approval } = backend.expire(expireInput({ resolution: undefined }));

    expect(approval.status).toBe("expired");
    expect(approval.decisionReason).toBe("expired-unattended");
  });

  it("keeps a foreign requester session as provenance on the current expiring actor's receipt", () => {
    const dataset = seedDataset();
    const target = dataset.approvals.find((item) => item.id === GLOBAL_APPROVAL)!;
    target.expiresAt = PROJECT_APPROVAL_EXPIRES_AT;
    target.sessionId = "session_skeleton";
    const backend = makeBackend(kind, dataset);

    const { receipt } = backend.expire(expireInput({ approvalId: GLOBAL_APPROVAL, actorId: DECIDER_ACTOR }));

    expect(receipt).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: DECIDER_ACTOR,
      sessionId: undefined,
      metadata: { requesterSessionId: "session_skeleton", sessionBindingSkipped: "cross-actor-session" }
    });
    expect(approvalIn(backend, GLOBAL_APPROVAL)!.sessionId).toBe("session_skeleton");
  });

  it("stamps decidedAt from the clock when the caller supplies no now", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-02T08:30:00.000Z"));
    const backend = makeBackend(kind);

    const { approval } = backend.expire(expireInput({ now: undefined }));

    expect(approval.decidedAt).toBe("2026-06-02T08:30:00.000Z");
  });

  it("refuses human expiry of a host transport ticket, agreeing with the durable decision boundary", () => {
    const backend = makeBackend(kind);
    const before = ledgerState(backend);
    expect(() => backend.expire(expireInput({ approvalId: HOST_TICKET_APPROVAL })))
      .toThrowError(exactly(`Approval ${HOST_TICKET_APPROVAL} is host transport state and cannot receive a human expiry.`));
    expect(ledgerState(backend)).toEqual(before);
    expect(backend.durableWrites()).toBe(0);
  });

  // B-APPROVAL-EXPIRE-NOW fixed the A-STORE-2 finding pinned here: an unparseable `now` made the
  // TTL comparison `Date.parse(expiresAt) > NaN` false, so the approval expired with the garbage
  // string stored as decidedAt (and, on Supabase, a receipt appended before the durable write
  // refused it). The full adversarial matrix is in the "expireApproval authority" block below.
  it("refuses an unparseable now instead of expiring the approval", () => {
    const backend = makeBackend(kind);
    const before = ledgerState(backend);

    expect(() => backend.expire(expireInput({ now: "not-a-timestamp" })))
      .toThrowError(exactly("Invalid approval expiry clock: not-a-timestamp"));

    expect(ledgerState(backend)).toEqual(before);
    expect(approvalIn(backend, PROJECT_APPROVAL)?.status).toBe("pending");
  });
});

/**
 * B-APPROVAL-EXPIRE-NOW. Expiry used to trust any caller-supplied `now` and check no seat, so a
 * read-only token holder could expire every pending approval in scope with `hub approval sweep
 * --now <future>`, and an invalid `now` expired the approval anyway. The rule each backend now
 * applies, before the approval lookup and before any receipt: a parseable clock, a write-privileged
 * seat, and a clock ahead of the hub's own wall clock (beyond the skew allowance) only for an owner
 * or admin. Every refusal must leave the approval, the receipt ledger, the run timeline, and the
 * durable write queue untouched.
 */
describe.each(BACKENDS)("%s: expireApproval authority (B-APPROVAL-EXPIRE-NOW)", (kind) => {
  const EDITOR_ACTOR = "agent_editor";
  const VIEWER_ACTOR = "agent_readonly";
  const OPERATOR_ACTOR = "agent_operator";
  const EXPIRES_MS = Date.parse(PROJECT_APPROVAL_EXPIRES_AT);
  /** The hub's wall clock one hour before PROJECT_APPROVAL's TTL elapses. */
  const BEFORE_DUE = "2026-05-19T11:00:00.000Z";
  /** The skew allowance, spelled out so the matrix below does not lean on the export it pins. */
  const SKEW_MS = 60_000;

  function useHubClock(at: string | number): void {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(at));
  }

  /** seedDataset plus an operator seat, the read-only role between viewer and editor. */
  function datasetWithOperatorSeat(): HubDataset {
    const dataset = seedDataset();
    dataset.members.push({
      id: "member_operator",
      workspaceId: "ws_demo",
      userId: "user_operator",
      role: "operator",
      status: "active",
      invitedBy: "user_avenox",
      createdAt: "2026-05-19T08:00:00.000Z"
    });
    dataset.actors.push({
      ...structuredClone(dataset.actors.find((item) => item.id === EDITOR_ACTOR)!),
      id: OPERATOR_ACTOR,
      ownerId: "user_operator",
      label: OPERATOR_ACTOR,
      displayName: OPERATOR_ACTOR
    });
    return dataset;
  }

  function expectNoSideEffect(backend: ApprovalBackend, before: LedgerState): void {
    expect(ledgerState(backend)).toEqual(before);
    expect(backend.durableWrites()).toBe(0);
    expect(backend.runEventInputs).toEqual([]);
  }

  it("allows exactly one minute of clock skew", () => {
    expect(APPROVAL_EXPIRY_CLOCK_SKEW_MS).toBe(SKEW_MS);
  });

  it("queues durable writes for an expiry it applies (the no-write assertions below are not vacuous)", () => {
    const backend = makeBackend(kind);
    backend.expire(expireInput());
    expect(backend.durableWrites()).toBe(kind === "supabase-repository" ? 1 : 0);
  });

  describe("the clock", () => {
    it.each(["not-a-timestamp", "", "NaN", "2026-13-01T00:00:00.000Z", "2026-02-30T25:61:00.000Z"])(
      "refuses the unparseable clock %j with no receipt, no durable write, and no state change",
      (now) => {
        const backend = makeBackend(kind);
        const before = ledgerState(backend);

        expect(() => backend.expire(expireInput({ now }))).toThrowError(exactly(`Invalid approval expiry clock: ${now}`));

        expectNoSideEffect(backend, before);
      }
    );

    it("refuses an unparseable clock from an owner seat too", () => {
      const backend = makeBackend(kind);
      const before = ledgerState(backend);

      expect(() => backend.expire(expireInput({ actorId: "agent_codex", now: "tomorrow" })))
        .toThrowError(exactly("Invalid approval expiry clock: tomorrow"));

      expectNoSideEffect(backend, before);
    });

    it("refuses an unparseable clock before looking the approval up", () => {
      const backend = makeBackend(kind);

      expect(() => backend.expire(expireInput({ approvalId: "approval_does_not_exist", now: "garbage" })))
        .toThrowError(exactly("Invalid approval expiry clock: garbage"));
    });

    it.each([
      ["a clock without milliseconds", "2026-06-01T10:00:00Z"],
      ["a clock with a non-UTC offset", "2026-06-01T13:00:00+03:00"]
    ])("records %s as the canonical instant it names", (_label, now) => {
      const backend = makeBackend(kind);

      const { approval } = backend.expire(expireInput({ now }));

      expect(approval.decidedAt).toBe(NOW);
      expect(approvalIn(backend, PROJECT_APPROVAL)?.decidedAt).toBe(NOW);
    });
  });

  describe("the seat", () => {
    it.each([
      ["a viewer seat", VIEWER_ACTOR, "viewer"],
      ["an operator seat", OPERATOR_ACTOR, "operator"],
      ["an actor unknown to the workspace", "agent_never_enrolled", "no active role"],
      ["an owner actor enrolled in a different workspace", "agent_foreign_owner", "no active role"]
    ])("refuses %s even for an approval whose TTL has elapsed on the hub clock", (_label, actorId, role) => {
      useHubClock(NOW);
      const backend = makeBackend(kind, datasetWithOperatorSeat());
      const before = ledgerState(backend);

      expect(() => backend.expire(expireInput({ actorId, now: undefined }))).toThrowError(
        exactly(`Approval expiry requires a write-privileged seat (owner, admin, or editor); got ${role}.`)
      );

      expectNoSideEffect(backend, before);
    });

    it("authorizes the seat before looking the approval up", () => {
      useHubClock(NOW);
      const backend = makeBackend(kind);

      expect(() => backend.expire(expireInput({ actorId: VIEWER_ACTOR, approvalId: "approval_does_not_exist", now: undefined })))
        .toThrowError(exactly("Approval expiry requires a write-privileged seat (owner, admin, or editor); got viewer."));
    });

    it("checks the clock before the seat", () => {
      const backend = makeBackend(kind);

      expect(() => backend.expire(expireInput({ actorId: VIEWER_ACTOR, now: "garbage" })))
        .toThrowError(exactly("Invalid approval expiry clock: garbage"));
    });

    it.each([
      ["editor", EDITOR_ACTOR],
      ["admin", DECIDER_ACTOR],
      ["owner", "agent_codex"]
    ])("lets an %s seat expire an approval whose TTL has elapsed on the hub clock", (_label, actorId) => {
      useHubClock(NOW);
      const backend = makeBackend(kind);

      const { approval, receipt } = backend.expire(expireInput({ actorId, now: undefined }));

      expect(approval).toMatchObject({ status: "expired", decidedAt: NOW, decisionReason: "expired-unattended" });
      expect(receipt).toMatchObject({ toolName: "hub_expire_approval", actorId, approvalId: PROJECT_APPROVAL });
    });
  });

  describe("a clock ahead of the hub clock", () => {
    it.each([
      ["days", NOW],
      ["one millisecond past the skew allowance", "2026-05-19T11:01:00.001Z"]
    ])("refuses an editor clock running %s ahead, so an approval that is not yet due stays pending", (_label, now) => {
      useHubClock(BEFORE_DUE);
      const dataset = seedDataset();
      // Due 30 s after the hub clock, inside the forged window: only the clock ceiling stands
      // between this approval and an early expiry.
      dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!.expiresAt = "2026-05-19T11:00:30.000Z";
      const backend = makeBackend(kind, dataset);
      const before = ledgerState(backend);

      expect(() => backend.expire(expireInput({ actorId: EDITOR_ACTOR, now }))).toThrowError(
        exactly(
          `Approval expiry clock ${now} is ahead of the hub clock; only an owner or admin may expire an approval before its TTL elapses (got editor).`
        )
      );

      expectNoSideEffect(backend, before);
    });

    it("refuses the ahead-of-clock editor before looking the approval up", () => {
      useHubClock(BEFORE_DUE);
      const backend = makeBackend(kind);

      expect(() => backend.expire(expireInput({ actorId: EDITOR_ACTOR, approvalId: "approval_does_not_exist" })))
        .toThrowError(exactly(
          `Approval expiry clock ${NOW} is ahead of the hub clock; only an owner or admin may expire an approval before its TTL elapses (got editor).`
        ));
    });

    it("tolerates clock skew up to the allowance for an editor", () => {
      useHubClock(EXPIRES_MS - SKEW_MS);
      const backend = makeBackend(kind);

      const { approval } = backend.expire(expireInput({ actorId: EDITOR_ACTOR, now: PROJECT_APPROVAL_EXPIRES_AT }));

      expect(approval).toMatchObject({ status: "expired", decidedAt: PROJECT_APPROVAL_EXPIRES_AT });
    });

    it.each([
      ["owner", "agent_codex"],
      ["admin", DECIDER_ACTOR]
    ])("keeps the clock override for an %s seat, which may decide the approval outright", (_label, actorId) => {
      useHubClock(BEFORE_DUE);
      const backend = makeBackend(kind);

      const { approval } = backend.expire(expireInput({ actorId, now: NOW }));

      expect(approval).toMatchObject({ status: "expired", decidedAt: NOW });
    });

    it("still refuses an owner clock that has not reached the approval's TTL", () => {
      useHubClock(BEFORE_DUE);
      const backend = makeBackend(kind);
      const before = ledgerState(backend);

      expect(() => backend.expire(expireInput({ actorId: "agent_codex", now: "2026-05-19T11:59:59.999Z" })))
        .toThrowError(exactly(`Approval ${PROJECT_APPROVAL} has not expired.`));

      expectNoSideEffect(backend, before);
    });
  });

  describe("through sweepExpiredApprovalsOnStore", () => {
    function sweepStore(backend: ApprovalBackend) {
      return { snapshot: () => backend.snapshot(), expireApproval: (input: ExpireApprovalStoreInput) => backend.expire(input) };
    }

    it("a viewer sweep expires nothing, even with an approval overdue on the hub clock", () => {
      useHubClock(NOW);
      const backend = makeBackend(kind);
      const before = ledgerState(backend);

      expect(() => sweepExpiredApprovalsOnStore(sweepStore(backend), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: VIEWER_ACTOR
      })).toThrowError(exactly("Approval expiry requires a write-privileged seat (owner, admin, or editor); got viewer."));

      expectNoSideEffect(backend, before);
    });

    it("an editor sweep with a clock ahead of the hub clock expires nothing at all", () => {
      useHubClock(BEFORE_DUE);
      const backend = makeBackend(kind);
      const before = ledgerState(backend);

      expect(() => sweepExpiredApprovalsOnStore(sweepStore(backend), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: EDITOR_ACTOR,
        now: "2099-01-01T00:00:00.000Z"
      })).toThrowError(/^Approval expiry clock 2099-01-01T00:00:00\.000Z is ahead of the hub clock/);

      expectNoSideEffect(backend, before);
    });

    it("an editor sweep on the hub clock still expires the approval whose TTL elapsed", () => {
      useHubClock(NOW);
      const backend = makeBackend(kind);

      const result = sweepExpiredApprovalsOnStore(sweepStore(backend), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: EDITOR_ACTOR
      });

      expect(result.now).toBe(NOW);
      expect(result.expired.map(({ approval }) => approval.id)).toEqual([PROJECT_APPROVAL]);
      expect(approvalIn(backend, PROJECT_APPROVAL)).toMatchObject({ status: "expired", decidedAt: NOW });
      expect(approvalIn(backend, HOST_TICKET_APPROVAL)?.status).toBe("pending");
    });
  });
});

describe("in-memory and supabase-repository produce identical decision artifacts", () => {
  it("builds the same approval, decision receipt, and run-event input for the same decision", () => {
    const memory = makeBackend("in-memory");
    const supabase = makeBackend("supabase-repository");

    const fromMemory = memory.decide(decideInput());
    const fromSupabase = supabase.decide(decideInput());

    expect({ ...fromSupabase.approval, decisionReceiptId: "<receipt>" })
      .toEqual({ ...fromMemory.approval, decisionReceiptId: "<receipt>" });
    expect(stableReceipt(fromSupabase.receipt)).toEqual(stableReceipt(fromMemory.receipt));
    const withoutReceiptIds = (input: AppendRunEventInput | undefined) => input && {
      ...input,
      receiptId: "<receipt>",
      safePayload: { ...input.safePayload, decisionReceiptId: "<receipt>" }
    };
    expect(supabase.runEventInputs.map(withoutReceiptIds)).toEqual(memory.runEventInputs.map(withoutReceiptIds));
    expect(memory.runEventInputs).toHaveLength(1);
  });

  it("builds the same approval and expiry receipt for the same expiry", () => {
    const memory = makeBackend("in-memory");
    const supabase = makeBackend("supabase-repository");

    const fromMemory = memory.expire(expireInput());
    const fromSupabase = supabase.expire(expireInput());

    expect({ ...fromSupabase.approval, decisionReceiptId: "<receipt>" })
      .toEqual({ ...fromMemory.approval, decisionReceiptId: "<receipt>" });
    expect(stableReceipt(fromSupabase.receipt)).toEqual(stableReceipt(fromMemory.receipt));
  });
});

describe("each backend keeps its own mutation style", () => {
  it.each(["decide", "expire"] as const)("in-memory applies a %s to the stored approval object in place", (transition) => {
    const backend = makeBackend("in-memory");
    const stored = approvalIn(backend, PROJECT_APPROVAL)!;

    const { approval } = transition === "decide" ? backend.decide(decideInput()) : backend.expire(expireInput());

    expect(approval).toBe(stored);
    expect(approvalIn(backend, PROJECT_APPROVAL)).toBe(stored);
  });

  it.each(["decide", "expire"] as const)("supabase-repository writes a %s back as a copy, leaving the prior row object untouched", (transition) => {
    const backend = makeBackend("supabase-repository");
    const stored = approvalIn(backend, PROJECT_APPROVAL)!;
    const storedBefore = structuredClone(stored);

    const { approval } = transition === "decide" ? backend.decide(decideInput()) : backend.expire(expireInput());

    expect(approval).not.toBe(stored);
    expect(stored).toEqual(storedBefore);
    expect(approvalIn(backend, PROJECT_APPROVAL)).toBe(approval);
  });
});

describe("the single-sourced approval planners and builders", () => {
  function decideTarget(dataset: HubDataset): ApprovalRequest {
    return dataset.approvals.find((item) => item.id === PROJECT_APPROVAL)!;
  }

  describe("planApprovalDecision", () => {
    it("returns the plan without mutating the dataset", () => {
      const dataset = seedDataset();
      const before = structuredClone(dataset);

      const plan = planApprovalDecision(dataset, decideInput());

      expect(dataset).toEqual(before);
      expect(plan).toEqual({
        index: dataset.approvals.findIndex((item) => item.id === PROJECT_APPROVAL),
        current: decideTarget(dataset),
        decidedBy: DECIDER_USER,
        sod: { requesterUserId: "user_avenox", selfApproval: false, overridden: false },
        now: DECISION_NOW,
        update: { status: "approved", decidedBy: DECIDER_USER, decidedAt: DECISION_NOW, decisionReason: REASON }
      });
      // The plan points at the stored row itself: the in-memory backend mutates it in place.
      expect(plan.current).toBe(decideTarget(dataset));
    });

    it("binds decidedBy to the acting actor's owner even when the caller names nobody", () => {
      const plan = planApprovalDecision(seedDataset(), decideInput({ decidedBy: undefined }));
      expect(plan.decidedBy).toBe(DECIDER_USER);
      expect(plan.update.decidedBy).toBe(DECIDER_USER);
    });

    it.each([
      [{ actorId: "agent_readonly", decidedBy: "user_reader" }, "Approval decisions require an owner or admin actor; got viewer."],
      [{ decidedBy: "user_avenox" }, "Approval decidedBy must match the acting actor owner."],
      [{ approvalId: HOST_TICKET_APPROVAL }, `Approval ${HOST_TICKET_APPROVAL} is host transport state and cannot receive a human decision.`]
    ] as const)("refuses %o without touching the dataset", (overrides, message) => {
      const dataset = seedDataset();
      const before = structuredClone(dataset);
      expect(() => planApprovalDecision(dataset, decideInput(overrides))).toThrowError(exactly(message));
      expect(dataset).toEqual(before);
    });
  });

  describe("buildApprovalDecisionReceiptInput", () => {
    it("builds the exact receipt draft createReceipt hashes", () => {
      const dataset = seedDataset();
      const plan = planApprovalDecision(dataset, decideInput());
      const approval = { ...plan.current, ...plan.update };

      expect(buildApprovalDecisionReceiptInput(approval, decideInput(), plan)).toEqual({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: DECIDER_ACTOR,
        sessionId: undefined,
        toolName: "hub_decide_approval",
        riskLevel: "write",
        status: "executed",
        approvalId: PROJECT_APPROVAL,
        outputHash: sha256({ approvalId: PROJECT_APPROVAL, decision: "approved", reason: REASON }),
        input: { approvalId: PROJECT_APPROVAL, decision: "approved", reason: REASON },
        metadata: {
          requestReceiptId: "receipt_approval",
          policyDecisionEventId: undefined,
          decidedBy: DECIDER_USER,
          requesterUserId: "user_avenox",
          selfApprovalOverride: false
        }
      });
    });

    it("binds the approval's session only for the requesting actor in the approval's own project", () => {
      const dataset = seedDataset();
      decideTarget(dataset).sessionId = "session_skeleton";
      const input = decideInput({ actorId: "agent_codex", decidedBy: "user_avenox", ownerOverride: true });
      const plan = planApprovalDecision(dataset, input);

      const draft = buildApprovalDecisionReceiptInput({ ...plan.current, ...plan.update }, input, plan);

      expect(draft.sessionId).toBe("session_skeleton");
      expect(draft.metadata).not.toHaveProperty("sessionBindingSkipped");
      expect(draft.metadata).toMatchObject({ selfApprovalOverride: true });
    });
  });

  describe("buildApprovalDecidedRunEventInput", () => {
    it("returns undefined when the approval names no run", () => {
      const dataset = seedDataset();
      const approval = dataset.approvals.find((item) => item.id === GLOBAL_APPROVAL)!;
      expect(buildApprovalDecidedRunEventInput(dataset, approval, decideInput(), "receipt_x", DECIDER_USER)).toBeUndefined();
    });

    it("returns undefined when the named run is not in the dataset", () => {
      const dataset = seedDataset();
      const approval = { ...decideTarget(dataset), runId: "run_missing" };
      expect(buildApprovalDecidedRunEventInput(dataset, approval, decideInput(), "receipt_x", DECIDER_USER)).toBeUndefined();
    });

    it("carries who decided in the payload and leaves the run's own actor and session alone", () => {
      const dataset = seedDataset();
      const event = buildApprovalDecidedRunEventInput(
        dataset,
        decideTarget(dataset),
        decideInput({ decision: "rejected" }),
        "receipt_x",
        DECIDER_USER
      );
      expect(event).toMatchObject({
        runId: RUN_ID,
        eventType: "ApprovalDecided",
        status: "blocked",
        receiptId: "receipt_x",
        idempotencyKey: `approval-decision:${PROJECT_APPROVAL}`,
        safePayload: { decidedByActorId: DECIDER_ACTOR, decidedBy: DECIDER_USER, decisionReceiptId: "receipt_x" }
      });
      expect(event).not.toHaveProperty("actorId");
      expect(event).not.toHaveProperty("sessionId");
    });
  });

  describe("planApprovalExpiry and buildApprovalExpiryReceiptInput", () => {
    it("returns the plan without mutating the dataset", () => {
      const dataset = seedDataset();
      const before = structuredClone(dataset);

      const plan = planApprovalExpiry(dataset, expireInput());

      expect(dataset).toEqual(before);
      expect(plan).toEqual({
        index: dataset.approvals.findIndex((item) => item.id === PROJECT_APPROVAL),
        current: decideTarget(dataset),
        now: NOW,
        update: { status: "expired", decidedAt: NOW, decisionReason: "expired-unattended" }
      });
      expect(plan.current).toBe(decideTarget(dataset));
    });

    it("resolves the expiry authority without touching the dataset: the canonical clock and the seat", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));
      const dataset = seedDataset();
      const before = structuredClone(dataset);

      expect(resolveApprovalExpiryAuthority(dataset, {
        workspaceId: "ws_demo",
        actorId: "agent_editor",
        now: "2026-06-01T13:00:00+03:00"
      })).toEqual({ now: NOW, role: "editor" });
      expect(dataset).toEqual(before);
    });

    it("resolves the hub clock when the caller supplies no now", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));

      expect(resolveApprovalExpiryAuthority(seedDataset(), { workspaceId: "ws_demo", actorId: DECIDER_ACTOR }))
        .toEqual({ now: NOW, role: "admin" });
    });

    it("plans the canonical instant of the clock as the decision time", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));

      const plan = planApprovalExpiry(seedDataset(), expireInput({ now: "2026-06-01T10:00:00Z" }));

      expect(plan.now).toBe(NOW);
      expect(plan.update.decidedAt).toBe(NOW);
    });

    it("builds the exact expiry receipt draft", () => {
      const dataset = seedDataset();
      const plan = planApprovalExpiry(dataset, expireInput({ actorId: DECIDER_ACTOR }));

      expect(buildApprovalExpiryReceiptInput({ ...plan.current, ...plan.update }, expireInput({ actorId: DECIDER_ACTOR }))).toEqual({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: DECIDER_ACTOR,
        sessionId: undefined,
        toolName: "hub_expire_approval",
        riskLevel: "write",
        status: "executed",
        approvalId: PROJECT_APPROVAL,
        outputHash: sha256({ approvalId: PROJECT_APPROVAL, status: "expired", resolution: "expired-unattended" }),
        input: { approvalId: PROJECT_APPROVAL, expiresAt: PROJECT_APPROVAL_EXPIRES_AT, resolution: "expired-unattended" },
        metadata: {
          requestReceiptId: "receipt_approval",
          policyDecisionEventId: undefined,
          resolution: "expired-unattended"
        }
      });
    });
  });
});

describe("approval decide/expire policy has exactly one implementation", () => {
  const coreSrc = fileURLToPath(new URL("../src/", import.meta.url));

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return entry.name.endsWith(".ts") ? [path] : [];
    });
  }

  const files = sourceFiles(coreSrc).map((path) => ({
    path: relative(coreSrc, path).split(sep).join("/"),
    text: readFileSync(path, "utf8")
  }));

  // Each marker is policy text or a receipt/run-event construction site. A second copy of any of
  // them in packages/core/src is a second hand-maintained implementation that can drift.
  it.each([
    "Approval decisions require an owner or admin actor",
    "Approval decisions require an enrolled actor with an owning user.",
    "Approval decidedBy must match the acting actor owner.",
    "is host transport state and cannot receive a human decision.",
    "Unsupported approval expiry resolution",
    "has no expiresAt TTL.",
    "Invalid approval expiry clock",
    "Approval expiry requires a write-privileged seat",
    "is ahead of the hub clock; only an owner or admin may expire",
    'toolName: "hub_decide_approval"',
    'toolName: "hub_expire_approval"',
    'eventType: "ApprovalDecided"',
    "`approval-decision:${"
  ])("finds %s only in store/contract.ts", (marker) => {
    expect(files.filter((file) => file.text.includes(marker)).map((file) => file.path)).toEqual(["store/contract.ts"]);
  });
});
