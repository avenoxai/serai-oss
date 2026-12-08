import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createReceipt, InMemoryHubStore } from "@serai/core";
import type { HookEvaluation, HubDataset } from "@serai/core";
import {
  beginIdempotencyKeyCapture,
  consumeDeclaredIdempotencyKey,
  executeWithHonestWrites
} from "../src/dispatch/honest-writes.js";
import { asCliProblem } from "../src/cli-problem.js";
import { handleWorklogCommand } from "../src/handlers/worklog.js";
import { attachWorklogCloseoutNudge, persistEvaluation, WORKLOG_CLOSEOUT_NUDGE } from "../src/harness-hook-core.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

/** The flag set a normal `hub log` append carries, so a reconcile case isolates the verdict. */
const APPEND_FLAGS = {
  surface: "codex",
  kind: "decision",
  title: "Pick append-only worklog",
  summary: "Worklog entries must stay immutable and receipt-backed."
};

function makeStore() {
  return new InMemoryHubStore(createDemoDataset());
}

function append(store: InMemoryHubStore, flags: Record<string, unknown> = {}) {
  return handleWorklogCommand({
    command: "log",
    flags: {
      surface: "codex",
      kind: "decision",
      title: "Pick append-only worklog",
      summary: "Worklog entries must stay immutable and receipt-backed.",
      ...flags
    },
    runtimeStore: store,
    workspaceId: WS,
    projectId: flags.global ? undefined : PROJECT,
    actorId: ACTOR
  }) as { entry: Record<string, unknown>; receipt: Record<string, unknown> };
}

describe("handleWorklogCommand", () => {
  it("appends an entry and returns a lean receipt summary", () => {
    const store = makeStore();

    const result = append(store);

    expect(result.entry).toMatchObject({
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      kind: "decision",
      title: "Pick append-only worklog",
      summary: "Worklog entries must stay immutable and receipt-backed."
    });
    // A84: `hub log` writes its worklog row before it returns, so the receipt it hands back must
    // read `executed`, not `planned`. This pin previously asserted `planned` — the pre-settlement
    // behavior that made every successful append look "attempted, never confirmed" in the audit
    // trail. The settlement IS the fix, so the expectation moves with the invariant.
    expect(result.receipt).toMatchObject({
      toolName: "hub_append_worklog",
      status: "executed"
    });
    expect(store.snapshot().worklogEntries).toHaveLength(1);
    // ...and the lean summary above reports the SAME ledger receipt, settled with its stamp.
    const ledgerReceipt = store.snapshot().receipts.at(-1);
    expect(ledgerReceipt?.toolName).toBe("hub_append_worklog");
    expect(ledgerReceipt?.id).toBe(result.receipt.id);
    expect(ledgerReceipt?.status).toBe("executed");
    expect(ledgerReceipt?.completedAt).toEqual(expect.any(String));
  });

  it("rejects a 401-character summary before calling the governed store", () => {
    const store = makeStore();
    const appendSpy = vi.spyOn(store, "createWorklogEntry");
    const receiptCountBefore = store.snapshot().receipts.length;

    expect(() => append(store, { summary: "x".repeat(401) })).toThrow(
      "Worklog summary must be at most 400 characters."
    );
    expect(appendSpy).not.toHaveBeenCalled();
    expect(store.snapshot().worklogEntries).toHaveLength(0);
    expect(store.snapshot().receipts).toHaveLength(receiptCountBefore);
  });

  it("accepts a 400-character summary at the client boundary", () => {
    const store = makeStore();
    const appendSpy = vi.spyOn(store, "createWorklogEntry");
    const summary = "x".repeat(400);

    const result = append(store, { summary });

    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(result.entry.summary).toBe(summary);
    expect(store.snapshot().worklogEntries).toHaveLength(1);
    expect(result.receipt).toMatchObject({ toolName: "hub_append_worklog", status: "executed" });
  });

  it("turns an unknown append outcome into a keyed reconciliation instead of a second row", async () => {
    const store = makeStore();
    const flushFailure = Object.assign(new Error("worklog flush timed out"), { transient: true });
    const execution = await executeWithHonestWrites({
      dispatch: async () => append(store),
      flushUnlessFinalized: async () => {
        throw flushFailure;
      },
      beginTracking: () => "worklog-write",
      consumeTracking: () => ({ outcomes: [{ sequence: 1, outcome: "pending" as const }] }),
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey,
      defaultKind: "log"
    });

    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.durableWrite).toMatchObject({
      durableWrite: "unknown",
      idempotencyKey: expect.stringMatching(/^worklog-reconcile:/),
      retryWith: expect.stringMatching(/^--idempotencyKey worklog-reconcile:/)
    });
    expect(execution.durableWrite.reconcile).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "entry" }),
      expect.objectContaining({ kind: "receipt" })
    ]));

    const replayKey = execution.durableWrite.idempotencyKey!;
    const receiptId = execution.durableWrite.reconcile?.find((reference) => reference.kind === "receipt")?.id;
    const authoritativeReceipt = store.snapshot().receipts.find((receipt) => receipt.id === receiptId)!;
    const stale = makeStore();
    const ensureScopedReceiptLoadedById = vi.fn(async () => authoritativeReceipt);
    const appendSpy = vi.spyOn(stale, "createWorklogEntry");
    const reconciliationStore = Object.assign(stale, { ensureScopedReceiptLoadedById });
    const reconciled = await append(reconciliationStore, { idempotencyKey: replayKey }) as {
      reconciliation: { state: string; key: string; evidence: string[] };
      entry: { id: string };
      receipt: { id: string };
    };
    expect(reconciled.reconciliation).toEqual({
      state: "committed",
      key: replayKey,
      evidence: ["receipt"],
      unverified: [],
      authoritativeRead: true
    });
    expect(ensureScopedReceiptLoadedById).toHaveBeenCalledWith({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      receiptId: authoritativeReceipt.id
    });
    expect(appendSpy).not.toHaveBeenCalled();
    expect(store.snapshot().worklogEntries).toHaveLength(1);
    expect(reconciled.entry.id).toBe(store.snapshot().worklogEntries[0]?.id);
    expect(reconciled.receipt.id).toBe(authoritativeReceipt.id);
  });

  // BLOCKING-2 regression (review rev-q1-q4.md). `createWorklogEntry` mutates the in-process
  // dataset synchronously and only ENQUEUES the durable inserts, so an inline reconcile finds its
  // own entry AND its own `executed` receipt in the cache for a batch whose flush just failed.
  // Counting either as evidence turns a dead end (agent retries) into a false stop.
  it("never derives committed from the local snapshot the append itself mutated", async () => {
    const store = makeStore();
    const appended = append(store) as unknown as { entry: { id: string }; receipt: { id: string }; idempotencyKey: string };

    const reconciled = await handleWorklogCommand({
      command: "log",
      flags: { ...APPEND_FLAGS, idempotencyKey: appended.idempotencyKey },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as {
      reconciliation: { state: string; evidence: string[]; unverified: string[]; authoritativeRead: boolean };
      receipt: { status: string };
      warning?: string;
    };

    // The entry IS in this process's snapshot, and the receipt IS `executed` there...
    expect(store.snapshot().worklogEntries.map((entry) => entry.id)).toEqual([appended.entry.id]);
    expect(store.snapshot().receipts.at(-1)?.status).toBe("executed");
    // ...and none of that is durable evidence.
    expect(reconciled.reconciliation.state).toBe("unknown");
    expect(reconciled.reconciliation.evidence).toEqual([]);
    expect(reconciled.reconciliation.unverified).toEqual(["worklog-entry"]);
    expect(reconciled.reconciliation.authoritativeRead).toBe(false);
    expect(reconciled.receipt.status).toBe("unverified");
    expect(reconciled.warning).toMatch(/no authoritative receipt read/i);
  });

  // M7 was unpinned in the lane diff: replacing `receipt?.status === "executed"` with a bare
  // truthiness check left the suite green.
  it("refuses committed for an authoritative receipt that is not executed", async () => {
    const store = makeStore();
    const appended = append(store) as unknown as { receipt: { id: string }; idempotencyKey: string };
    const planned = { ...store.snapshot().receipts.at(-1)!, status: "planned" as const };
    const ensureScopedReceiptLoadedById = vi.fn(async () => planned);

    const reconciled = await handleWorklogCommand({
      command: "log",
      flags: { ...APPEND_FLAGS, idempotencyKey: appended.idempotencyKey },
      runtimeStore: Object.assign(makeStore(), { ensureScopedReceiptLoadedById }),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { reconciliation: { state: string; evidence: string[] }; receipt: { status: string }; warning?: string };

    expect(reconciled.reconciliation).toMatchObject({ state: "unknown", evidence: [] });
    // The row is durably present but NOT settled, so it is reported verbatim and still buys no
    // `committed` verdict — a planned receipt attests an attempt, never a landed write.
    expect(reconciled.receipt.status).toBe("planned");
    expect(reconciled.warning).toMatch(/not authoritative yet/i);
  });

  // BLOCKING-3 regression (review rev-q1-q4.md). The receipt id is parsed straight out of a
  // caller-supplied `--idempotencyKey`. A receipt outside the caller's scope must be
  // indistinguishable from an absent one — no throw, same response shape — or the error text is a
  // cross-workspace receipt-existence oracle.
  it("answers a foreign-scope receipt exactly like an absent one", async () => {
    const store = makeStore();
    const appended = append(store) as unknown as { idempotencyKey: string };
    const foreign = {
      ...store.snapshot().receipts.at(-1)!,
      workspaceId: "ws_other_tenant",
      actorId: "agent_other_tenant"
    };

    const foreignResult = await handleWorklogCommand({
      command: "log",
      flags: { ...APPEND_FLAGS, idempotencyKey: appended.idempotencyKey },
      // Both loaders are wired so this pins the oracle directly: the superseded path threw
      // "does not identify an append in this actor scope" here while answering `unknown` for an
      // id that exists nowhere, which is a cross-workspace existence oracle.
      runtimeStore: Object.assign(makeStore(), {
        ensureScopedReceiptLoadedById: vi.fn(async () => foreign),
        ensureReceiptsLoaded: vi.fn(async () => [foreign])
      }),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as Record<string, unknown>;
    const absentResult = await handleWorklogCommand({
      command: "log",
      flags: { ...APPEND_FLAGS, idempotencyKey: appended.idempotencyKey },
      runtimeStore: Object.assign(makeStore(), {
        ensureScopedReceiptLoadedById: vi.fn(async () => undefined),
        ensureReceiptsLoaded: vi.fn(async () => [])
      }),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as Record<string, unknown>;

    expect(foreignResult).toEqual(absentResult);
    expect(foreignResult.reconciliation).toMatchObject({ state: "unknown", evidence: [] });
    expect(JSON.stringify(foreignResult)).not.toContain("ws_other_tenant");
  });

  it("reconciles without appending a second row even when only --idempotencyKey is passed", async () => {
    const store = makeStore();
    const appended = append(store) as unknown as { receipt: { id: string }; idempotencyKey: string };
    const authoritative = store.snapshot().receipts.at(-1)!;
    const target = makeStore();
    const appendSpy = vi.spyOn(target, "createWorklogEntry");

    const reconciled = await handleWorklogCommand({
      command: "log",
      // No --kind/--title/--summary: this is exactly the printed `retryWith` command.
      flags: { surface: "codex", idempotencyKey: appended.idempotencyKey },
      runtimeStore: Object.assign(target, { ensureScopedReceiptLoadedById: vi.fn(async () => authoritative) }),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { reconciliation: { state: string }; retryWith: string };

    expect(reconciled.reconciliation.state).toBe("committed");
    expect(reconciled.retryWith).toBe(`--idempotencyKey ${appended.idempotencyKey}`);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(target.snapshot().worklogEntries).toHaveLength(0);
  });

  it("rejects an idempotency key that is not a worklog-reconcile key", async () => {
    const store = makeStore();

    expect(() => handleWorklogCommand({
      command: "log",
      flags: { surface: "codex", idempotencyKey: "some-other-key" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    })).toThrow(/must be the worklog-reconcile key/);
  });

  it.each([
    ["kind", { kind: "" }, /hub log requires --kind <decision\|milestone\|direction>\./],
    ["title", { title: "" }, /hub log requires --title\./],
    ["summary", { summary: "" }, /hub log requires --summary\./],
    ["actor", {}, /hub log requires a bound agent identity/]
  ])("throws for missing %s", (_label, flags, message) => {
    const store = makeStore();
    expect(() => handleWorklogCommand({
      command: "log",
      flags: { surface: "codex", kind: "decision", title: "Title", summary: "Summary", ...flags },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: _label === "actor" ? undefined : ACTOR
    })).toThrow(message);
  });

  it("rejects an overlong summary before calling the store", () => {
    const store = makeStore();
    const createSpy = vi.spyOn(store, "createWorklogEntry");

    expect(() => append(store, { summary: "x".repeat(401) })).toThrow(
      "Worklog summary must be at most 400 characters."
    );
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("writes workspace-global entries when routed with --global scope", () => {
    const store = makeStore();

    const result = append(store, { global: true, kind: "direction", title: "Global direction" });

    expect(result.entry).toMatchObject({
      workspaceId: WS,
      scope: "global",
      kind: "direction",
      title: "Global direction"
    });
    expect(result.entry).not.toHaveProperty("projectId");
  });

  it("maps repeatable refs into WorklogEntryRefs arrays", () => {
    const store = makeStore();

    const result = append(store, {
      ref: [
        "receipt:receipt_1",
        "commit:abc123",
        "doc:docs/architecture/adr.md",
        "task:task_1",
        "link:https://example.com"
      ]
    });

    expect(result.entry.refs).toEqual({
      receiptIds: ["receipt_1"],
      commits: ["abc123"],
      docs: ["docs/architecture/adr.md"],
      tasks: ["task_1"],
      links: ["https://example.com"]
    });
  });

  it("reads entries with kind/since/limit filters", () => {
    const store = makeStore();
    append(store, {
      kind: "decision",
      title: "Old decision",
      recordedAt: "2026-07-06T10:00:00.000Z"
    });
    const milestone = append(store, {
      kind: "milestone",
      title: "New milestone",
      recordedAt: "2026-07-06T11:00:00.000Z"
    });
    append(store, {
      kind: "milestone",
      title: "Older milestone",
      recordedAt: "2026-07-06T09:00:00.000Z"
    });

    const result = handleWorklogCommand({
      command: "worklog",
      flags: { kind: "milestone", since: "2026-07-06T10:30:00.000Z", limit: 1 },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { worklog: Array<Record<string, unknown>> };

    expect(result.worklog).toEqual([milestone.entry]);
  });
});

// The closeout nudge asks a big session with no worklog entry to log one. A fleet lane reports
// through its task and the worklog belongs to the orchestrator, so a lane host is never asked.
describe("worklog closeout nudge in a fleet lane", () => {
  const SESSION = "sess_worklog_lane_closeout";
  const NOW = "2026-07-06T12:00:00.000Z";
  const TASK_ID = "task_worklog_lane_done";
  type Nudged = HookEvaluation & { worklogCloseoutReminder?: { message: string } };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function closeout(eventName: "Stop" | "PreCompact", metadata: Record<string, unknown> = {}, id = `hook_lane_${eventName}`): Nudged {
    return {
      decision: "record",
      reason: `${eventName} recorded`,
      event: {
        id,
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project",
        actorId: ACTOR,
        surface: "codex",
        sessionId: SESSION,
        eventName,
        decision: "record",
        reason: `${eventName} recorded`,
        createdAt: NOW,
        metadata
      }
    } as Nudged;
  }

  function bigSession(): HubDataset {
    const dataset = createDemoDataset();
    for (let index = 0; index < 5; index += 1) {
      dataset.receipts.push(createReceipt({
        id: `receipt_worklog_lane_write_${index}`,
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        sessionId: SESSION,
        toolName: `write.tool.${index}`,
        riskLevel: "write",
        status: "executed",
        outputHash: `hash_${index}`,
        completedAt: NOW,
        input: { index }
      }));
    }
    return dataset;
  }

  /** The lane's own trigger: the delegated task it was spawned for has just succeeded. */
  function completedLaneTask(): HubDataset {
    const dataset = createDemoDataset();
    dataset.workflowTasks.push({
      ...dataset.workflowTasks[0]!,
      id: TASK_ID,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      status: "succeeded",
      assignedActorId: ACTOR,
      assignedSurface: "codex",
      claimedByActorId: undefined,
      completedAt: NOW,
      updatedAt: NOW
    });
    return dataset;
  }

  const LANE_HOSTS: Array<[string, NodeJS.ProcessEnv]> = [
    ["a lane role", { SERAI_LANE_ROLE: "executor" }],
    ["a reviewer lane role", { SERAI_LANE_ROLE: "reviewer" }],
    ["a fleet manifest and no role", { SERAI_FLEET_MANIFEST: "/tmp/fleet/manifest.json" }],
    ["both markers", { SERAI_LANE_ROLE: "executor", SERAI_FLEET_MANIFEST: "/tmp/fleet/manifest.json" }]
  ];
  const ORDINARY_HOSTS: Array<[string, NodeJS.ProcessEnv]> = [
    ["no lane marker", {}],
    ["blank lane markers", { SERAI_LANE_ROLE: "  ", SERAI_FLEET_MANIFEST: "" }],
    // A task id alone is ambient correlation any session can carry, not a lane marker.
    ["only a task id", { SERAI_TASK_ID: TASK_ID }]
  ];

  describe.each(["Stop", "PreCompact"] as const)("%s", (eventName) => {
    it.each(LANE_HOSTS)("stays silent after five write receipts on a host with %s", (_label, env) => {
      const evaluation = closeout(eventName);

      attachWorklogCloseoutNudge(new InMemoryHubStore(bigSession()), evaluation, env);

      expect(evaluation.worklogCloseoutReminder).toBeUndefined();
      expect(evaluation.event.metadata).toEqual({});
    });

    it.each(LANE_HOSTS)("stays silent after the lane's task completed on a host with %s", (_label, env) => {
      const evaluation = closeout(eventName, { taskId: TASK_ID });

      attachWorklogCloseoutNudge(new InMemoryHubStore(completedLaneTask()), evaluation, env);

      expect(evaluation.worklogCloseoutReminder).toBeUndefined();
      expect(evaluation.event.metadata).toEqual({ taskId: TASK_ID });
    });

    it.each(ORDINARY_HOSTS)("still nudges a host with %s", (_label, env) => {
      const receipts = closeout(eventName);
      attachWorklogCloseoutNudge(new InMemoryHubStore(bigSession()), receipts, env);
      expect(receipts.worklogCloseoutReminder).toEqual({ message: WORKLOG_CLOSEOUT_NUDGE });
      expect(receipts.event.metadata?.worklogCloseoutReminder).toBe(WORKLOG_CLOSEOUT_NUDGE);

      const task = closeout(eventName, { taskId: TASK_ID });
      attachWorklogCloseoutNudge(new InMemoryHubStore(completedLaneTask()), task, env);
      expect(task.worklogCloseoutReminder).toEqual({ message: WORKLOG_CLOSEOUT_NUDGE });
    });

    it("reads the process environment on the persisted hook path and stores no reminder", () => {
      vi.stubEnv("SERAI_LANE_ROLE", "executor");
      const store = new InMemoryHubStore(bigSession());
      const evaluation = closeout(eventName);

      persistEvaluation(store, evaluation);

      expect(evaluation.worklogCloseoutReminder).toBeUndefined();
      const stored = store.snapshot().hookEvents.filter((event) => event.sessionId === SESSION);
      expect(stored.map((event) => event.id)).toEqual([evaluation.event.id]);
      expect(stored.some((event) => event.metadata?.worklogCloseoutReminder !== undefined)).toBe(false);
    });
  });

  it("a silent lane closeout does not use up the session's one reminder", () => {
    const store = new InMemoryHubStore(bigSession());
    vi.stubEnv("SERAI_LANE_ROLE", "executor");
    persistEvaluation(store, closeout("Stop", {}, "hook_lane_first"));
    vi.unstubAllEnvs();

    const later = closeout("Stop", {}, "hook_lane_second");
    persistEvaluation(store, later);

    expect(later.worklogCloseoutReminder).toEqual({ message: WORKLOG_CLOSEOUT_NUDGE });
  });
});

describe("worklog ref refusals never let the value pick the verdict", () => {
  it.each(["ref-503", "timeout"])("answers --ref %s as non-retryable", (ref) => {
    let thrown: unknown;
    try {
      append(makeStore(), { ref });
    } catch (error) {
      thrown = error;
    }
    const problem = asCliProblem(thrown);
    expect(problem).toMatchObject({ retryable: false });
    expect(problem.code).not.toBe("backend_unavailable");
  });
});
