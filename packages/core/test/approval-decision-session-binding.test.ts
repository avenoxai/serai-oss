import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_DECISION_RUN_EVENT_SKIP_KEY,
  approvalDecisionRunEventSkipReason,
  approvalDecisionSessionMetadata,
  resolveApprovalDecisionSessionBinding
} from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { createSupabaseStoreContext, SupabaseHubStore } from "../src/supabase-store.js";
import { decideApproval as decideSupabaseApproval } from "../src/supabase/repositories/approvals.js";
import { assertDurableSessionBinding } from "../src/supabase/repositories/misc-leaves-2.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { HubActor, HubDataset, WorkspaceMember } from "../src/types.js";

// Live repro shape (backlog A139/B134, 2026-08-09): the requesting agent holds a repo-bound
// session under its own project; the deciding owner/admin is a DIFFERENT actor with no session
// of their own and clicks "Approve anyway" in the web Approvals surface.
const REQUESTER_ACTOR = "agent_codex";
const REQUESTER_SESSION = "session_skeleton";
const DECIDER_ACTOR = "agent_admin";
const DECIDER_USER = "user_admin";
const APPROVAL_ID = "approval_github_push";
const RUN_ID = "run_approval_demo";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-05-19T10:00:00.000Z"));
});

afterEach(() => vi.useRealTimers());

type DecideInput = Parameters<InMemoryHubStore["decideApproval"]>[0];
type DecideResult = ReturnType<InMemoryHubStore["decideApproval"]>;

interface ApprovalDecisionBackend {
  decide(input: DecideInput): DecideResult;
  snapshot(): HubDataset;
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
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: { from: () => makeBuilder() } as unknown as SupabaseClient
  });
}

/**
 * The demo fixtures record the approval's run but not its session. A real gated request records
 * both, which is what puts the requester's session on the decision path at all — seed it.
 */
function seedCrossActorDataset(): HubDataset {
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
  const adminActor: HubActor = {
    id: DECIDER_ACTOR,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: DECIDER_USER,
    surface: "cli",
    label: "Admin Console",
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: "Admin Console"
  };
  dataset.members.push(adminMember);
  dataset.actors.push(adminActor);
  const approval = dataset.approvals.find((item) => item.id === APPROVAL_ID);
  if (!approval) throw new Error(`Fixture drift: ${APPROVAL_ID} is missing from the demo dataset.`);
  approval.sessionId = REQUESTER_SESSION;
  return dataset;
}

function makeBackend(kind: "in-memory" | "supabase-repository", dataset: HubDataset): ApprovalDecisionBackend {
  if (kind === "in-memory") {
    const store = new InMemoryHubStore(dataset);
    return { decide: (input) => store.decideApproval(input), snapshot: () => store.snapshot() };
  }
  const ctx = createSupabaseStoreContext(makeOfflineSupabaseStore(dataset));
  return { decide: (input) => decideSupabaseApproval(ctx, input), snapshot: () => ctx.dataset };
}

/**
 * The same real decideApproval, reached through a run-event source that throws a NON-Error.
 * Nothing inside the decision path is stubbed: only the run-event emitter both backends call
 * is replaced, which is exactly the seam a broken/offline event bus would break in production.
 */
function makeThrowingRunEventBackend(
  kind: "in-memory" | "supabase-repository",
  dataset: HubDataset,
  thrown: unknown
): ApprovalDecisionBackend {
  if (kind === "in-memory") {
    class ThrowingRunEventStore extends InMemoryHubStore {
      override recordRunEvent(): never {
        throw thrown;
      }
    }
    const store = new ThrowingRunEventStore(dataset);
    return { decide: (input) => store.decideApproval(input), snapshot: () => store.snapshot() };
  }
  const ctx = createSupabaseStoreContext(makeOfflineSupabaseStore(dataset));
  const throwingCtx = new Proxy(ctx, {
    get(target, property, receiver) {
      if (property === "recordRunEvent") {
        return () => {
          throw thrown;
        };
      }
      return Reflect.get(target, property, receiver);
    }
  }) as SupabaseStoreContext;
  return { decide: (input) => decideSupabaseApproval(throwingCtx, input), snapshot: () => ctx.dataset };
}

function crossActorDecisionInput(overrides: Partial<DecideInput> = {}): DecideInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: DECIDER_ACTOR,
    approvalId: APPROVAL_ID,
    decision: "approved",
    decidedBy: DECIDER_USER,
    reason: "Operator decision recorded from web.",
    ...overrides
  };
}

/**
 * A named in-process double for the one durable table the decision path's session FK touches.
 * It answers exactly like the production `sessions` row the 2026-08-09 repro hit: bound to the
 * requesting actor's (workspace, project, agent) triple, and refusing any other pair.
 */
function sessionsBindingContext(): SupabaseStoreContext {
  const durableSession: Record<string, unknown> = {
    id: REQUESTER_SESSION,
    workspace_id: "ws_demo",
    project_id: "proj_serai",
    agent_id: REQUESTER_ACTOR,
    title: "V0 skeleton build",
    state: {},
    created_at: "2026-05-19T08:00:00.000Z",
    updated_at: "2026-05-19T09:00:00.000Z"
  };
  const client = {
    from(table: string) {
      const filters = new Map<string, unknown>();
      const builder = {
        select: () => builder,
        eq(column: string, value: unknown) {
          filters.set(column, value);
          return builder;
        },
        maybeSingle: () => builder,
        then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          const matches = table === "sessions" && filters.get("id") === durableSession.id;
          return Promise.resolve({ data: matches ? structuredClone(durableSession) : null, error: null })
            .then(onFulfilled, onRejected);
        }
      };
      return builder;
    }
  };
  return { client } as unknown as SupabaseStoreContext;
}

describe("resolveApprovalDecisionSessionBinding", () => {
  const base = { actorId: REQUESTER_ACTOR, projectId: "proj_serai", sessionId: REQUESTER_SESSION };

  it("stamps nothing when the approval carries no session", () => {
    expect(resolveApprovalDecisionSessionBinding(
      { ...base, sessionId: undefined },
      { actorId: DECIDER_ACTOR, projectId: "proj_serai" }
    )).toEqual({});
  });

  it("reuses the session when the decider IS the requesting actor in the same project", () => {
    expect(resolveApprovalDecisionSessionBinding(base, { actorId: REQUESTER_ACTOR, projectId: "proj_serai" }))
      .toEqual({ sessionId: REQUESTER_SESSION });
  });

  it("skips a session owned by another actor", () => {
    expect(resolveApprovalDecisionSessionBinding(base, { actorId: DECIDER_ACTOR, projectId: "proj_serai" }))
      .toEqual({ requesterSessionId: REQUESTER_SESSION, skippedReason: "cross-actor-session" });
  });

  it.each([
    ["a different project", "proj_avenoxos" as string | undefined],
    ["workspace-global scope", undefined]
  ])("skips the same actor's session decided from %s", (_label, projectId) => {
    expect(resolveApprovalDecisionSessionBinding(base, { actorId: REQUESTER_ACTOR, projectId }))
      .toEqual({ requesterSessionId: REQUESTER_SESSION, skippedReason: "cross-project-session" });
  });

  it("treats a global approval and a global decider as the same normalized scope", () => {
    expect(resolveApprovalDecisionSessionBinding(
      { ...base, projectId: undefined },
      { actorId: REQUESTER_ACTOR, projectId: undefined }
    )).toEqual({ sessionId: REQUESTER_SESSION });
  });
});

describe("approvalDecisionRunEventSkipReason", () => {
  it("uses an Error's own message", () => {
    expect(approvalDecisionRunEventSkipReason(new Error("Run run_approval_demo not found in scope.")))
      .toBe("Run run_approval_demo not found in scope.");
  });

  it.each([
    ["a thrown string", "run event bus offline", "run event bus offline"],
    ["a thrown number", 42, "42"],
    ["a thrown object", { code: "EBUS" }, "[object Object]"],
    ["null", null, "null"],
    ["undefined", undefined, "undefined"]
  ])("renders %s instead of dropping the reason", (_label, thrown, expected) => {
    expect(approvalDecisionRunEventSkipReason(thrown)).toBe(expected);
  });

  it.each([
    ["an empty message", new Error("")],
    ["a whitespace-only message", new Error("   ")]
  ])("falls back for an Error with %s rather than the useless 'Error' rendering", (_label, thrown) => {
    expect(approvalDecisionRunEventSkipReason(thrown))
      .toBe("Run event annotation failed with an Error carrying no message.");
  });

  it.each([
    ["a whitespace-only throw", "   "],
    ["an empty string", ""]
  ])("falls back to a non-empty reason for %s", (_label, thrown) => {
    expect(approvalDecisionRunEventSkipReason(thrown)).toBe("Run event annotation failed with a non-Error throw.");
  });

  it("never returns an empty marker for any input", () => {
    for (const thrown of [new Error("boom"), "x", 0, false, null, undefined, {}, []]) {
      expect(approvalDecisionRunEventSkipReason(thrown).length).toBeGreaterThan(0);
    }
  });
});

describe("approvalDecisionSessionMetadata", () => {
  it("is empty when the binding was applied", () => {
    expect(approvalDecisionSessionMetadata({ sessionId: REQUESTER_SESSION })).toEqual({});
  });

  it("reports the skipped requester session and the reason", () => {
    expect(approvalDecisionSessionMetadata({
      requesterSessionId: REQUESTER_SESSION,
      skippedReason: "cross-actor-session"
    })).toEqual({ requesterSessionId: REQUESTER_SESSION, sessionBindingSkipped: "cross-actor-session" });
  });
});

describe.each(["in-memory", "supabase-repository"] as const)(
  "%s: an owner/admin decides another actor's session-bound request (B134)",
  (kind) => {
    it("records the decision, its receipt, and the skipped session binding", () => {
      const backend = makeBackend(kind, seedCrossActorDataset());

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval).toMatchObject({
        id: APPROVAL_ID,
        status: "approved",
        decidedBy: DECIDER_USER,
        decisionReceiptId: result.receipt.id
      });
      expect(result.receipt).toMatchObject({
        toolName: "hub_decide_approval",
        approvalId: APPROVAL_ID,
        actorId: DECIDER_ACTOR,
        status: "executed"
      });
      // The decision receipt must NOT pair the decider's actor with the requester's session.
      expect(result.receipt.sessionId).toBeUndefined();
      expect(result.receipt.metadata).toMatchObject({
        requesterSessionId: REQUESTER_SESSION,
        sessionBindingSkipped: "cross-actor-session",
        selfApprovalOverride: false
      });
      // The approval keeps its own session: the decision annotates, it does not rewrite provenance.
      expect(result.approval.sessionId).toBe(REQUESTER_SESSION);
      expect(backend.snapshot().receipts.some((item) => item.id === result.receipt.id)).toBe(true);
    });

    it("annotates the requester's run with the run's own actor/session binding", () => {
      const backend = makeBackend(kind, seedCrossActorDataset());

      const result = backend.decide(crossActorDecisionInput());

      const event = backend.snapshot().runEvents.find(
        (item) => item.eventType === "ApprovalDecided" && item.approvalId === APPROVAL_ID
      );
      expect(event).toBeDefined();
      expect(event).toMatchObject({
        runId: RUN_ID,
        actorId: REQUESTER_ACTOR,
        sessionId: REQUESTER_SESSION,
        receiptId: result.receipt.id
      });
      // Who decided is payload on the requester's timeline, never the event's own FK identity.
      expect(event?.safePayload).toMatchObject({
        decidedByActorId: DECIDER_ACTOR,
        decidedBy: DECIDER_USER,
        decisionReceiptId: result.receipt.id
      });
    });

    it("still binds the session when the decider is the requesting actor itself", () => {
      const backend = makeBackend(kind, seedCrossActorDataset());

      const result = backend.decide(crossActorDecisionInput({
        actorId: REQUESTER_ACTOR,
        decidedBy: "user_avenox",
        ownerOverride: true
      }));

      expect(result.receipt.sessionId).toBe(REQUESTER_SESSION);
      expect(result.receipt.metadata).not.toHaveProperty("sessionBindingSkipped");
      expect(result.receipt.metadata).toMatchObject({ selfApprovalOverride: true });
    });

    it.each([
      ["agent_readonly", "user_reader", "viewer"]
    ] as const)("still rejects %s owned by %s with the %s role", (actorId, decidedBy, role) => {
      const backend = makeBackend(kind, seedCrossActorDataset());

      expect(() => backend.decide(crossActorDecisionInput({ actorId, decidedBy })))
        .toThrow(`Approval decisions require an owner or admin actor; got ${role}.`);

      const snapshot = backend.snapshot();
      expect(snapshot.approvals.find((item) => item.id === APPROVAL_ID)?.status).toBe("pending");
      expect(snapshot.receipts.some((item) => item.toolName === "hub_decide_approval")).toBe(false);
    });

    it("still refuses a self-approval without an owner override", () => {
      const backend = makeBackend(kind, seedCrossActorDataset());

      expect(() => backend.decide(crossActorDecisionInput({
        actorId: REQUESTER_ACTOR,
        decidedBy: "user_avenox"
      }))).toThrow(/Separation of duties: user user_avenox owns the actor that requested approval/);

      expect(backend.snapshot().approvals.find((item) => item.id === APPROVAL_ID)?.status).toBe("pending");
    });

    it("never hands the persister the cross-tenant pair that rolled the 2026-08-09 decision back", async () => {
      const backend = makeBackend(kind, seedCrossActorDataset());
      const sessions = sessionsBindingContext();

      const result = backend.decide(crossActorDecisionInput());

      // The exact pair the durable writer refuses: requester's session + decider's actor.
      await expect(assertDurableSessionBinding(sessions, {
        sessionId: REQUESTER_SESSION,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: DECIDER_ACTOR
      })).rejects.toThrow(/refusing a cross-tenant session-intent write/);

      // The decision receipt never forms that pair, so the durable write has nothing to refuse.
      expect(result.receipt.sessionId).toBeUndefined();
      await expect(assertDurableSessionBinding(sessions, {
        sessionId: REQUESTER_SESSION,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: REQUESTER_ACTOR
      })).resolves.toMatchObject({ id: REQUESTER_SESSION, agent_id: REQUESTER_ACTOR });
    });
  }
);

describe.each(["in-memory", "supabase-repository"] as const)(
  "%s: the run-timeline annotation cannot veto a decision (A139)",
  (kind) => {
    function datasetWithUnwritableRun(): HubDataset {
      const dataset = seedCrossActorDataset();
      const run = dataset.runs.find((item) => item.id === RUN_ID);
      if (!run) throw new Error(`Fixture drift: ${RUN_ID} is missing from the demo dataset.`);
      // A settled run refuses further events — a real, unmocked way for the out-of-scope side
      // write on the requester's timeline to fail while the decision itself stays valid.
      run.status = "succeeded";
      return dataset;
    }

    it("commits the decision and its receipt when the run event write throws", () => {
      const dataset = datasetWithUnwritableRun();
      const backend = makeBackend(kind, dataset);

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval.status).toBe("approved");
      expect(result.approval.decisionReceiptId).toBe(result.receipt.id);
      expect(backend.snapshot().receipts.some((item) => item.id === result.receipt.id)).toBe(true);
      expect(backend.snapshot().approvals.find((item) => item.id === APPROVAL_ID)?.status).toBe("approved");
    });

    it("reports the skipped annotation on the approval instead of swallowing it", () => {
      const backend = makeBackend(kind, datasetWithUnwritableRun());

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY])
        .toMatch(/Run run_approval_demo is already succeeded/);
      expect(backend.snapshot().runEvents.some(
        (item) => item.eventType === "ApprovalDecided" && item.approvalId === APPROVAL_ID
      )).toBe(false);
    });

    it("records no skip marker when the annotation lands", () => {
      const backend = makeBackend(kind, seedCrossActorDataset());

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]).toBeUndefined();
    });

    it("commits and marks the skip when the run sits outside the decision's scope", () => {
      const dataset = seedCrossActorDataset();
      const run = dataset.runs.find((item) => item.id === RUN_ID);
      if (!run) throw new Error(`Fixture drift: ${RUN_ID} is missing from the demo dataset.`);
      // The approval still names this run, but the run belongs to a sibling project — the second
      // synchronous refusal recordRunEvent raises inline.
      run.projectId = "proj_avenoxos";
      const backend = makeBackend(kind, dataset);

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval.status).toBe("approved");
      expect(result.approval.decisionReceiptId).toBe(result.receipt.id);
      expect(result.approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY])
        .toBe(`Run ${RUN_ID} not found in scope.`);
      expect(backend.snapshot().runEvents.some(
        (item) => item.eventType === "ApprovalDecided" && item.approvalId === APPROVAL_ID
      )).toBe(false);
    });

    it("records a readable skip marker when the annotation throws a non-Error", () => {
      const backend = makeThrowingRunEventBackend(kind, seedCrossActorDataset(), "run event bus offline");

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval.status).toBe("approved");
      expect(result.approval.decisionReceiptId).toBe(result.receipt.id);
      expect(result.approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]).toBe("run event bus offline");
      expect(backend.snapshot().approvals.find((item) => item.id === APPROVAL_ID)?.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY])
        .toBe("run event bus offline");
    });

    it("still marks the skip when the annotation throws undefined", () => {
      const backend = makeThrowingRunEventBackend(kind, seedCrossActorDataset(), undefined);

      const result = backend.decide(crossActorDecisionInput());

      expect(result.approval.status).toBe("approved");
      expect(result.approval.metadata?.[APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]).toBe("undefined");
    });
  }
);
