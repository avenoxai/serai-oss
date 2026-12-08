import { describe, expect, it } from "vitest";
import {
  conductorReduce,
  classifyConductorStartup,
  createInitialConductorState,
  decodeConductorJournalLine,
  encodeConductorJournalEntry,
  matchConductorAnswer,
  parseConductorPolicy,
  replayConductorJournal,
  type ConductorEffect,
  type ConductorEvent,
  type ConductorGroupRef,
  type ConductorJournalEntry,
  type ConductorPolicy,
  type ConductorState
} from "../src/index.js";

// Spec tests for the conductor pure core (ADR codex-fleet-conductor.v2 P0).
// These pin the safety invariants the CLI shell builds on: foreign dialogue is
// never touched (I1), questions answer at most once and only from the declared
// table (I2), respawns cap into quarantine (I3), settled lanes stay terminal
// while quarantined lanes still accept hub completion (I4), and the fleet
// finishes exactly once (I5). Replay determinism is the
// resume contract.

const GROUP: ConductorGroupRef = {
  fanOutGroupId: "fog-1",
  workspaceId: "ws-1",
  projectId: "proj-1",
  actorId: "actor-1",
  surface: "claude-code",
  parentRunId: "run-parent"
};

const SEEDS = [
  { laneId: "lane-a", taskId: "task-a", runId: "run-a", worktreePath: "/wt/a" },
  { laneId: "lane-b", taskId: "task-b", runId: "run-b", worktreePath: "/wt/b", readOnly: true }
];

function policyWith(overrides: Record<string, unknown> = {}): ConductorPolicy {
  return parseConductorPolicy(overrides);
}

interface FoldResult {
  state: ConductorState;
  effects: ConductorEffect[];
}

function fold(events: ConductorEvent[], policy: ConductorPolicy, from?: ConductorState): FoldResult {
  let state = from ?? createInitialConductorState(GROUP);
  const effects: ConductorEffect[] = [];
  for (const event of events) {
    const result = conductorReduce(state, event, policy);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

const T0 = "2026-07-04T10:00:00.000Z";
const T1 = "2026-07-04T10:01:00.000Z";
const T2 = "2026-07-04T10:02:00.000Z";
const T3 = "2026-07-04T10:03:00.000Z";

const registered: ConductorEvent = { kind: "lanes-registered", at: T0, lanes: SEEDS };

describe("parseConductorPolicy", () => {
  it("applies conservative defaults on an empty document", () => {
    expect(parseConductorPolicy({})).toEqual({
      respawn: { maxRespawns: 2 },
      answers: [],
      gates: {},
      pollFallbackSeconds: 60,
      checkinTimeoutMinutes: 5,
      logStallMinutes: 15
    });
  });

  it("normalizes a full document (trims rule strings, keeps bounds)", () => {
    const policy = parseConductorPolicy({
      respawn: { maxRespawns: 3 },
      answers: [{ questionEquals: "  proceed with plan A?  ", answer: " yes " }],
      gates: { "lane-a": { command: "pnpm vitest run test/x.test.ts", timeoutMinutes: 10 } },
      pollFallbackSeconds: 90,
      checkinTimeoutMinutes: 7,
      logStallMinutes: 20,
      silenceTimeoutMinutes: 45,
      maxLaneMinutes: 120,
      operatorAttestation: { by: "  operator@example.invalid  ", reason: "  reviewed dangerous template  " }
    });
    expect(policy.respawn.maxRespawns).toBe(3);
    expect(policy.answers).toEqual([{ questionEquals: "proceed with plan A?", answer: "yes" }]);
    expect(policy.gates["lane-a"]).toEqual({ command: "pnpm vitest run test/x.test.ts", timeoutMinutes: 10 });
    expect(policy.logStallMinutes).toBe(20);
    expect(policy.silenceTimeoutMinutes).toBe(45);
    expect(policy.maxLaneMinutes).toBe(120);
    expect(policy.operatorAttestation).toEqual({
      by: "operator@example.invalid",
      reason: "reviewed dangerous template"
    });
  });

  it("keeps the lane runtime ceiling off when omitted", () => {
    expect(parseConductorPolicy({}).maxLaneMinutes).toBeUndefined();
  });

  it("normalizes the finish-reconcile cadence and the conductor runtime ceiling", () => {
    const policy = parseConductorPolicy({ finishReconcileSeconds: 300, maxConductorHours: 48 });
    expect(policy.finishReconcileSeconds).toBe(300);
    expect(policy.maxConductorHours).toBe(48);
  });

  it("leaves both conductor-lifecycle knobs to the shell when omitted", () => {
    // Omission is NOT "off": the shell derives a cadence and applies its own
    // 24h ceiling, so a policy written in code is bounded too (BL-1743).
    expect(parseConductorPolicy({}).finishReconcileSeconds).toBeUndefined();
    expect(parseConductorPolicy({}).maxConductorHours).toBeUndefined();
  });

  it.each([
    [{ respawn: { maxRespawns: 6 } }, /respawn\.maxRespawns must be between 0 and 5/],
    [{ respawn: { maxRespawns: 1.5 } }, /respawn\.maxRespawns must be an integer/],
    [{ answers: "nope" }, /answers must be an array/],
    [{ answers: [{ questionEquals: "q", answer: "" }] }, /answers\[0\]\.answer must be a non-empty string/],
    [
      {
        answers: [
          { questionEquals: "same?", answer: "a" },
          { questionEquals: "same?", answer: "b" }
        ]
      },
      /answers\[1\] duplicates questionEquals/
    ],
    [{ gates: { "lane-a": { command: "  " } } }, /gates\.lane-a\.command must be a non-empty string/],
    [{ pollFallbackSeconds: 5 }, /pollFallbackSeconds must be between 15 and 600/],
    [{ logStallMinutes: 4 }, /logStallMinutes must be between 5 and 120/],
    [{ logStallMinutes: 121 }, /logStallMinutes must be between 5 and 120/],
    [{ silenceTimeoutMinutes: 0 }, /silenceTimeoutMinutes must be between 1 and 480/],
    [{ maxLaneMinutes: 0 }, /maxLaneMinutes must be between 1 and 720/],
    [{ maxLaneMinutes: -1 }, /maxLaneMinutes must be between 1 and 720/],
    [{ maxLaneMinutes: 1.5 }, /maxLaneMinutes must be an integer/],
    [{ maxLaneMinutes: 721 }, /maxLaneMinutes must be between 1 and 720/],
    [{ finishReconcileSeconds: 29 }, /finishReconcileSeconds must be between 30 and 3600/],
    [{ finishReconcileSeconds: 3_601 }, /finishReconcileSeconds must be between 30 and 3600/],
    [{ finishReconcileSeconds: 60.5 }, /finishReconcileSeconds must be an integer/],
    [{ maxConductorHours: 0 }, /maxConductorHours must be between 1 and 168/],
    [{ maxConductorHours: 169 }, /maxConductorHours must be between 1 and 168/],
    [{ maxConductorHours: 1.5 }, /maxConductorHours must be an integer/],
    [{ operatorAttestation: "trusted skill" }, /operatorAttestation must be an object/],
    [{ operatorAttestation: { by: "", reason: "reviewed" } }, /operatorAttestation\.by must be a non-empty string/],
    [{ operatorAttestation: { by: "operator", reason: "" } }, /operatorAttestation\.reason must be a non-empty string/],
    [{ operatorAttestation: { by: "x".repeat(201), reason: "reviewed" } }, /operatorAttestation\.by exceeds 200 characters/],
    [{ operatorAttestation: { by: "operator", reason: "x".repeat(2_001) } }, /operatorAttestation\.reason exceeds 2000 characters/],
    ["not an object", /document must be an object/]
  ])("rejects invalid input %#", (input, message) => {
    expect(() => parseConductorPolicy(input)).toThrow(message);
  });

  it("rejects oversize answer-rule bodies at the question tax", () => {
    expect(() =>
      parseConductorPolicy({ answers: [{ questionEquals: "x".repeat(8_193), answer: "y" }] })
    ).toThrow(/questionEquals exceeds 8192 characters/);
  });
});

describe("matchConductorAnswer", () => {
  const policy = policyWith({ answers: [{ questionEquals: "use combined tree?", answer: "yes" }] });

  it("matches on trim-then-strict equality only", () => {
    expect(matchConductorAnswer(policy, "  use combined tree?  ")?.answer).toBe("yes");
  });

  it.each([["Use combined tree?"], ["use combined tree"], ["use combined tree? please"]])(
    "near-miss %j escalates instead of matching",
    (body) => {
      expect(matchConductorAnswer(policy, body)).toBeUndefined();
    }
  );
});

describe("conductorReduce — boot and spawn", () => {
  it("registers lanes once, enters running, and checkpoints the start", () => {
    const { state, effects } = fold([registered], policyWith());
    expect(state.phase).toBe("running");
    expect(Object.keys(state.lanes).sort()).toEqual(["lane-a", "lane-b"]);
    expect(state.lanes["lane-b"]!.readOnly).toBe(true);
    expect(effects).toEqual([
      expect.objectContaining({ kind: "record-checkpoint", summary: "fleet-conductor started" })
    ]);
  });

  it("first registration wins for a duplicated laneId and re-registration is ignored", () => {
    const dupes: ConductorEvent = {
      kind: "lanes-registered",
      at: T0,
      lanes: [
        { laneId: "lane-a", taskId: "task-a" },
        { laneId: "lane-a", taskId: "task-OTHER" }
      ]
    };
    const first = fold([dupes], policyWith());
    expect(first.state.lanes["lane-a"]!.taskId).toBe("task-a");
    const again = conductorReduce(first.state, registered, policyWith());
    expect(again.state).toBe(first.state);
  });

  it("lane-spawned marks the lane spawned; terminal lanes ignore it (I4)", () => {
    const { state } = fold([registered, { kind: "lane-spawned", at: T1, laneId: "lane-a", pid: 123 }], policyWith());
    expect(state.lanes["lane-a"]).toMatchObject({ status: "spawned", spawnedAt: T1 });

    const settled = fold(
      [registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }],
      policyWith()
    ).state;
    const after = conductorReduce(settled, { kind: "lane-spawned", at: T2, laneId: "lane-a" }, policyWith());
    expect(after.state.lanes["lane-a"]!.status).toBe("settled");
  });
});

describe("conductorReduce — questions (I1, I2)", () => {
  const question: ConductorEvent = {
    kind: "question",
    at: T1,
    taskId: "task-a",
    messageId: "msg-1",
    body: "use combined tree?",
    options: ["yes", "no"],
    proposedDefault: "yes"
  };
  const tablePolicy = policyWith({ answers: [{ questionEquals: "use combined tree?", answer: "yes" }] });

  it("answers a declared question exactly once with ownerOverride + conductorAnswered", () => {
    const { state, effects } = fold([registered, question, question], tablePolicy);
    const answers = effects.filter((effect) => effect.kind === "answer-question");
    expect(answers).toEqual([
      {
        kind: "answer-question",
        messageId: "msg-1",
        taskId: "task-a",
        answer: "yes",
        ownerOverride: true,
        conductorAnswered: true
      }
    ]);
    expect(state.answerInFlightMessageIds).toEqual(["msg-1"]);
    expect(state.attention).toEqual([]);
  });

  it("answer-posted confirms the in-flight answer and blocks any re-attempt", () => {
    const posted = fold(
      [registered, question, { kind: "answer-posted", at: T2, messageId: "msg-1" }, question],
      tablePolicy
    );
    expect(posted.state.answeredMessageIds).toEqual(["msg-1"]);
    expect(posted.state.answerInFlightMessageIds).toEqual([]);
    expect(posted.effects.filter((effect) => effect.kind === "answer-question")).toHaveLength(1);
  });

  it("answer-failed escalates and the re-delivered question does not re-attempt (I2)", () => {
    const { state, effects } = fold(
      [registered, question, { kind: "answer-failed", at: T2, messageId: "msg-1", error: "boom" }, question],
      tablePolicy
    );
    expect(effects.filter((effect) => effect.kind === "answer-question")).toHaveLength(1);
    const item = state.attention.find((entry) => entry.kind === "answer-error");
    expect(item).toMatchObject({ id: "answer-error:msg-1", messageId: "msg-1" });
    expect(item!.resolvedAt).toBeUndefined();
    expect(item!.summary).toMatch(/boom/);
  });

  it("an undeclared question escalates once, and question-resolved settles it", () => {
    const { state, effects } = fold([registered, question, question], policyWith());
    expect(effects.filter((effect) => effect.kind === "emit-attention")).toHaveLength(1);
    expect(state.attention).toEqual([
      expect.objectContaining({ id: "question:msg-1", kind: "question", laneId: "lane-a" })
    ]);
    expect(state.attention[0]!.resolvedAt).toBeUndefined();

    const resolved = conductorReduce(state, { kind: "question-resolved", at: T2, messageId: "msg-1" }, policyWith());
    expect(resolved.state.attention[0]!.resolvedAt).toBe(T2);
    expect(resolved.state.answeredMessageIds).toEqual(["msg-1"]);
  });

  it("ignores questions on tasks the conductor does not own (I1)", () => {
    const foreign: ConductorEvent = { ...question, taskId: "task-foreign", messageId: "msg-foreign" } as ConductorEvent;
    const { state, effects } = fold([registered, foreign], tablePolicy);
    expect(effects).toHaveLength(1); // only the boot checkpoint
    expect(state.attention).toEqual([]);
    expect(state.answerInFlightMessageIds).toEqual([]);
  });
});

describe("conductorReduce — completions and gates", () => {
  it("settles a succeeded lane without a gate and dedupes repeat completions", () => {
    const completion: ConductorEvent = { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" };
    const { state, effects } = fold([registered, completion, completion], policyWith());
    expect(state.lanes["lane-a"]).toMatchObject({ status: "settled", runStatus: "succeeded", settledAt: T1 });
    expect(state.seenCompletionTaskIds).toEqual(["task-a"]);
    expect(effects.filter((effect) => effect.kind === "emit-attention")).toHaveLength(0);
  });
  it("retains normalized reap metrics and an explicit unavailable marker as additive lane state", () => {
    const observed = fold([
      registered,
      {
        kind: "completion",
        at: T1,
        taskId: "task-a",
        runStatus: "succeeded",
        laneMetrics: {
          usage: { inputTokens: 750, outputTokens: 125, cachedInputTokens: 250, provider: "codex" },
          source: "codex-jsonl",
          recordedAt: T1,
          receiptId: "receipt-lane-a"
        }
      }
    ], policyWith()).state;
    expect(observed.lanes["lane-a"]?.laneMetrics).toEqual({
      usage: { inputTokens: 750, outputTokens: 125, cachedInputTokens: 250, provider: "codex" },
      source: "codex-jsonl",
      recordedAt: T1,
      receiptId: "receipt-lane-a"
    });

    const settledBoth = conductorReduce(
      observed,
      { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" },
      policyWith()
    ).state;
    const unavailable = conductorReduce(
      settledBoth,
      {
        kind: "lane-metrics-recorded",
        at: T3,
        laneId: "lane-b",
        taskId: "task-b",
        laneMetrics: { usage: "unavailable", source: "unavailable", recordedAt: T3, receiptId: "receipt-lane-b" }
      },
      policyWith()
    );
    expect(unavailable.state.lanes["lane-b"]?.laneMetrics).toEqual({
      usage: "unavailable",
      source: "unavailable",
      recordedAt: T3,
      receiptId: "receipt-lane-b"
    });
  });


  it("a non-succeeded settle escalates lane-failed", () => {
    const { state } = fold(
      [registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "failed" }],
      policyWith()
    );
    expect(state.attention).toEqual([
      expect.objectContaining({ kind: "lane-failed", laneId: "lane-a", id: "lane-failed:task-a" })
    ]);
  });

  it("reports a failed lane run in the finish summary and checkpoint without changing the outcome", () => {
    const { state, effects } = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "failed" },
        { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" }
      ],
      policyWith()
    );

    // The count is observability only: the lane already raised `lane-failed`, and the fleet still
    // ran every lane to a durable completion.
    expect(state).toMatchObject({ phase: "finished", outcome: "completed" });
    expect(state.haltReason).toBeUndefined();
    expect(state.attention).toContainEqual(expect.objectContaining({ kind: "lane-failed", laneId: "lane-a" }));
    expect(state.attention).toContainEqual(expect.objectContaining({
      kind: "completed",
      summary: "Fleet completed: 1/2 lanes succeeded, 1 failed."
    }));
    expect(effects).toContainEqual({ kind: "finish", outcome: "completed" });
    expect(effects).toContainEqual(expect.objectContaining({
      kind: "record-checkpoint",
      body: expect.objectContaining({ outcome: "completed", lanes: 2, succeeded: 1, failed: 1 })
    }));
  });

  it.each(["blocked", "cancelled"] as const)("counts a %s lane run as not succeeded", (runStatus) => {
    const { effects } = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus },
        { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" }
      ],
      policyWith()
    );
    expect(effects).toContainEqual(expect.objectContaining({
      kind: "record-checkpoint",
      body: expect.objectContaining({ outcome: "completed", succeeded: 1, failed: 1 })
    }));
  });

  it("reports zero failed lanes, and no failed segment, when every lane run succeeded", () => {
    const { state, effects } = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
        { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" }
      ],
      policyWith()
    );
    expect(state.attention).toContainEqual(expect.objectContaining({
      kind: "completed",
      summary: "Fleet completed: 2/2 lanes succeeded."
    }));
    expect(effects).toContainEqual(expect.objectContaining({
      kind: "record-checkpoint",
      body: expect.objectContaining({ failed: 0 })
    }));
  });

  it("runs the declared gate for a succeeded writable lane, then settles on pass", () => {
    const gated = policyWith({ gates: { "lane-a": { command: "pnpm test:x", timeoutMinutes: 5 } } });
    const run = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
        { kind: "gate-started", at: T2, laneId: "lane-a" },
        { kind: "gate-finished", at: T3, laneId: "lane-a", exitCode: 0 }
      ],
      gated
    );
    expect(run.effects).toContainEqual({
      kind: "run-gate",
      laneId: "lane-a",
      command: "pnpm test:x",
      worktreePath: "/wt/a",
      timeoutMinutes: 5
    });
    expect(run.state.lanes["lane-a"]).toMatchObject({
      status: "settled",
      gate: { command: "pnpm test:x", status: "passed", exitCode: 0 }
    });
    expect(run.state.attention).toEqual([]);
  });

  it("a failing gate settles the lane and escalates gate-failed", () => {
    const gated = policyWith({ gates: { "lane-a": { command: "pnpm test:x" } } });
    const outputTail = { text: "FAIL test/x.test.ts\nexpected true to be false", truncated: false };
    const { state } = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
        { kind: "gate-finished", at: T2, laneId: "lane-a", exitCode: 3, outputTail }
      ],
      gated
    );
    expect(state.lanes["lane-a"]!.gate).toMatchObject({ status: "failed", exitCode: 3, outputTail });
    expect(state.attention).toEqual([
      expect.objectContaining({ kind: "gate-failed", id: "gate-failed:lane-a", outputTail })
    ]);
  });

  it("a failed gate prevents a clean completed outcome when all lanes settle", () => {
    const gated = policyWith({ gates: { "lane-a": { command: "pnpm test:x" } } });
    const { state, effects } = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
        { kind: "gate-finished", at: T2, laneId: "lane-a", exitCode: 3 },
        { kind: "completion", at: T3, taskId: "task-b", runStatus: "succeeded" }
      ],
      gated
    );
    expect(state.phase).toBe("finished");
    expect(state.outcome).toBe("halted");
    expect(state.haltReason).toBe("1 lane gate failed");
    expect(state.attention).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "gate-failed", id: "gate-failed:lane-a" }),
        expect.objectContaining({
          kind: "completed",
          summary: "Fleet halted: 1/2 lanes succeeded, 1 gate failed."
        })
      ])
    );
    expect(effects).toContainEqual({ kind: "finish", outcome: "halted" });
    expect(effects).toContainEqual(
      expect.objectContaining({
        kind: "record-checkpoint",
        body: expect.objectContaining({ outcome: "halted", succeeded: 1, gateFailed: 1 })
      })
    );
  });

  it("never gates a read-only lane even when a gate is declared", () => {
    const gated = policyWith({ gates: { "lane-b": { command: "pnpm test:x" } } });
    const { state, effects } = fold(
      [registered, { kind: "completion", at: T1, taskId: "task-b", runStatus: "succeeded" }],
      gated
    );
    expect(state.lanes["lane-b"]!.status).toBe("settled");
    expect(effects.filter((effect) => effect.kind === "run-gate")).toHaveLength(0);
  });
});

describe("conductorReduce — stalls, respawns, quarantine (I3)", () => {
  const stall: ConductorEvent = {
    kind: "stall",
    at: T1,
    taskId: "task-a",
    stallKind: "never-checked-in",
    stalledSince: T0
  };

  it("respawns a stalled lane under the cap and ignores stalls while spawn-pending", () => {
    const { state, effects } = fold([registered, stall, stall], policyWith());
    expect(effects.filter((effect) => effect.kind === "respawn-lane")).toEqual([
      { kind: "respawn-lane", laneId: "lane-a" }
    ]);
    expect(state.lanes["lane-a"]).toMatchObject({ status: "spawn-pending", respawnCount: 1 });
  });

  it("quarantines and escalates past the respawn cap", () => {
    const capped = policyWith({ respawn: { maxRespawns: 1 } });
    const { state, effects } = fold(
      [registered, stall, { kind: "lane-spawned", at: T2, laneId: "lane-a" }, { ...stall, at: T3 }],
      capped
    );
    expect(state.lanes["lane-a"]).toMatchObject({ status: "quarantined", respawnCount: 1 });
    expect(state.lanes["lane-a"]!.quarantineReason).toMatch(/stalled \(never-checked-in\) after 1 respawns/);
    expect(effects.filter((effect) => effect.kind === "respawn-lane")).toHaveLength(1);
    expect(state.attention).toEqual([expect.objectContaining({ kind: "quarantined", id: "quarantined:lane-a" })]);
  });

  it("a zero-respawn policy quarantines on the first stall", () => {
    const { state } = fold([registered, stall], policyWith({ respawn: { maxRespawns: 0 } }));
    expect(state.lanes["lane-a"]!.status).toBe("quarantined");
  });

  it("ignores stalls on settled lanes and accepts a late completion from quarantine (I4)", () => {
    const settled = fold(
      [registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }, { ...stall, at: T2 }],
      policyWith()
    );
    expect(settled.state.lanes["lane-a"]!.status).toBe("settled");

    const failed = fold(
      [registered, stall, { kind: "respawn-failed", at: T2, laneId: "lane-a", error: "spawn ENOENT" }],
      policyWith()
    );
    expect(failed.state.lanes["lane-a"]).toMatchObject({ status: "quarantined" });
    expect(failed.state.lanes["lane-a"]!.quarantineReason).toMatch(/spawn ENOENT/);

    const completed = conductorReduce(
      failed.state,
      { kind: "completion", at: T3, taskId: "task-a", runStatus: "succeeded" },
      policyWith()
    );
    expect(completed.state.lanes["lane-a"]).toMatchObject({
      status: "settled",
      runStatus: "succeeded",
      quarantineReason: "respawn failed: spawn ENOENT"
    });
    expect(completed.state.phase).toBe("running");
    expect(completed.state.attention).toContainEqual(expect.objectContaining({
      kind: "quarantined",
      laneId: "lane-a",
      resolvedAt: T3
    }));
  });

  it("does not mutate or quarantine a lane in settling-gate status when respawn-failed arrives", () => {
    const policy = policyWith({ gates: { "lane-a": { command: "pnpm test:gate" } } });
    let result = conductorReduce(createInitialConductorState(GROUP), registered, policy);
    result = conductorReduce(
      result.state,
      { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
      policy
    );
    expect(result.state.lanes["lane-a"]!.status).toBe("settling-gate");

    result = conductorReduce(
      result.state,
      { kind: "respawn-failed", at: T2, laneId: "lane-a", error: "spawn ENOENT" },
      policy
    );
    expect(result.state.lanes["lane-a"]!.status).toBe("settling-gate");
  });

  it("completion then stall cannot respawn or quarantine the terminal lane", () => {
    const completed = fold(
      [registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }],
      policyWith({ respawn: { maxRespawns: 0 } })
    );
    const stalled = conductorReduce(
      completed.state,
      { kind: "stall", at: T2, taskId: "task-a", stallKind: "silent", stalledSince: T1 },
      policyWith({ respawn: { maxRespawns: 0 } })
    );

    expect(stalled.state.lanes["lane-a"]).toMatchObject({ status: "settled", runStatus: "succeeded" });
    expect(stalled.state.attention).not.toContainEqual(expect.objectContaining({ kind: "quarantined" }));
    expect(stalled.effects).toEqual([]);
  });

  it("terminal-stall-ignored is an honest journal no-op after durable completion", () => {
    const completed = fold(
      [registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }],
      policyWith()
    ).state;
    const ignored = conductorReduce(
      completed,
      {
        kind: "terminal-stall-ignored",
        at: T2,
        taskId: "task-a",
        runStatus: "succeeded",
        attemptedAction: "respawn"
      },
      policyWith()
    );

    expect(ignored.state).toBe(completed);
    expect(ignored.effects).toEqual([]);
  });

  it("quarantines an overrunning lane immediately without respawn", () => {
    const overrun: ConductorEvent = {
      kind: "lane-overrun",
      at: T3,
      taskId: "task-a",
      laneId: "lane-a",
      spawnedAt: T1,
      limitMinutes: 1
    };
    const { state, effects } = fold(
      [registered, { kind: "lane-spawned", at: T1, laneId: "lane-a" }, overrun],
      policyWith({ respawn: { maxRespawns: 5 } })
    );

    expect(state.lanes["lane-a"]).toMatchObject({
      status: "quarantined",
      respawnCount: 0,
      quarantineReason: "runtime ceiling exceeded after 2 minutes (limit 1 minute)"
    });
    expect(effects.filter((effect) => effect.kind === "respawn-lane")).toEqual([]);
    expect(effects).not.toContainEqual({ kind: "terminate-lane", laneId: "lane-a" });
    expect(state.attention).toContainEqual(expect.objectContaining({
      kind: "quarantined",
      laneId: "lane-a",
      taskId: "task-a",
      summary: "Lane lane-a quarantined: runtime ceiling exceeded after 2 minutes (limit 1 minute)."
    }));
  });

  it("sanitizes invalid or non-finite limitMinutes on lane-overrun to avoid NaN quarantineReason", () => {
    const overrun: ConductorEvent = {
      kind: "lane-overrun",
      at: "invalid-date",
      taskId: "task-a",
      laneId: "lane-a",
      spawnedAt: "invalid-date",
      limitMinutes: NaN
    };
    const { state } = fold(
      [registered, { kind: "lane-spawned", at: T1, laneId: "lane-a" }, overrun],
      policyWith()
    );

    expect(state.lanes["lane-a"]).toMatchObject({
      status: "quarantined",
      quarantineReason: "runtime ceiling exceeded after 0 minutes (limit 0 minutes)"
    });
  });

  it("pluralizes exactly -1 and 1 as minute and handles non-number limitMinutes safely", () => {
    const overrunNeg: ConductorEvent = {
      kind: "lane-overrun",
      at: "2026-07-04T10:02:00.000Z",
      taskId: "task-a",
      laneId: "lane-a",
      spawnedAt: "2026-07-04T10:01:00.000Z",
      limitMinutes: -1
    };
    const { state: stateNeg } = fold(
      [registered, { kind: "lane-spawned", at: "2026-07-04T10:01:00.000Z", laneId: "lane-a" }, overrunNeg],
      policyWith()
    );
    expect(stateNeg.lanes["lane-a"]!.quarantineReason).toBe(
      "runtime ceiling exceeded after 1 minute (limit -1 minute)"
    );

    const overrunNull: ConductorEvent = {
      kind: "lane-overrun",
      at: "invalid-date",
      taskId: "task-a",
      laneId: "lane-a",
      spawnedAt: "invalid-date",
      limitMinutes: null as any
    };
    const { state: stateNull } = fold(
      [registered, { kind: "lane-spawned", at: T1, laneId: "lane-a" }, overrunNull],
      policyWith()
    );
    expect(stateNull.lanes["lane-a"]!.quarantineReason).toBe(
      "runtime ceiling exceeded after 0 minutes (limit 0 minutes)"
    );
  });

  it("ignores overruns for unknown and already terminal lanes", () => {
    const overrun: ConductorEvent = {
      kind: "lane-overrun",
      at: T3,
      taskId: "task-a",
      laneId: "lane-a",
      spawnedAt: T1,
      limitMinutes: 1
    };
    const running = fold(
      [registered, { kind: "lane-spawned", at: T1, laneId: "lane-a" }],
      policyWith()
    ).state;
    const foreign = conductorReduce(
      running,
      { ...overrun, taskId: "task-foreign", laneId: "lane-foreign" },
      policyWith()
    );
    expect(foreign.state).toBe(running);
    expect(foreign.effects).toEqual([]);

    const quarantined = conductorReduce(running, overrun, policyWith()).state;
    const duplicate = conductorReduce(quarantined, { ...overrun, at: T3 }, policyWith());
    expect(duplicate.state).toBe(quarantined);
    expect(duplicate.effects).toEqual([]);

    const settled = fold(
      [registered, { kind: "completion", at: T2, taskId: "task-a", runStatus: "succeeded" }],
      policyWith()
    ).state;
    const terminal = conductorReduce(settled, overrun, policyWith());
    expect(terminal.state).toBe(settled);
    expect(terminal.effects).toEqual([]);
  });

  it("respawn-deferred re-arms liveness without refunding the requested respawn", () => {
    const pending = fold(
      [registered, { kind: "lane-spawned", at: T1, laneId: "lane-a" }, stall],
      policyWith()
    ).state;
    const deferred = conductorReduce(
      pending,
      { kind: "respawn-deferred", at: T2, laneId: "lane-a", reason: "task point-read unavailable" },
      policyWith()
    );

    expect(deferred.state.lanes["lane-a"]).toMatchObject({ status: "spawned", respawnCount: 1 });
    expect(deferred.effects).toEqual([]);
  });
});

describe("conductorReduce — finish and halt (I5)", () => {
  it("finishes exactly once when every lane is terminal, with summary attention + checkpoint", () => {
    const events: ConductorEvent[] = [
      registered,
      { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
      { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" }
    ];
    const { state, effects } = fold(events, policyWith());
    expect(state.phase).toBe("finished");
    expect(state.outcome).toBe("completed");
    expect(effects.filter((effect) => effect.kind === "finish")).toEqual([{ kind: "finish", outcome: "completed" }]);
    const summary = state.attention.find((item) => item.kind === "completed");
    expect(summary!.summary).toMatch(/completed: 2\/2 lanes succeeded/);

    const after = conductorReduce(state, { kind: "cursor-advanced", at: T3, sinceTime: T3 }, policyWith());
    expect(after.effects).toEqual([]);
  });

  it("does not finish before boot lanes exist or while a lane is live", () => {
    const empty = conductorReduce(createInitialConductorState(GROUP), { kind: "halt-requested", at: T0, reason: "x" }, policyWith());
    expect(empty.state.phase).toBe("halting");
    expect(empty.effects).toEqual([]);

    const oneLive = fold([registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }], policyWith());
    expect(oneLive.state.phase).toBe("running");
  });

  it("halt lets live lanes settle and lands outcome halted, counting quarantines", () => {
    const capped = policyWith({ respawn: { maxRespawns: 0 } });
    const { state } = fold(
      [
        registered,
        { kind: "halt-requested", at: T1, reason: "operator stop" },
        { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" },
        { kind: "stall", at: T3, taskId: "task-a", stallKind: "silent", stalledSince: T2 }
      ],
      capped
    );
    expect(state).toMatchObject({ phase: "finished", outcome: "halted", haltReason: "operator stop" });
    const summary = state.attention.find((item) => item.kind === "completed");
    expect(summary!.summary).toMatch(/halted: 1\/2 lanes succeeded, 1 quarantined/);
  });

  // The daemon journals a halt BEFORE stamping the control record consumed, so
  // a crash in that gap leaves an unconsumed request whose halt is already in
  // the journal — the next generation re-consumes it and the reducer folds a
  // second halt-requested. That replay must be a no-op, or the safe ordering
  // would trade a lost halt for a corrupted state.
  it("folds a replayed halt-requested idempotently", () => {
    const once = fold([registered, { kind: "halt-requested", at: T1, reason: "operator stop" }], policyWith());
    const twice = fold(
      [
        registered,
        { kind: "halt-requested", at: T1, reason: "operator stop" },
        { kind: "halt-requested", at: T1, reason: "operator stop" }
      ],
      policyWith()
    );

    expect(twice.state).toEqual(once.state);
    expect(twice.effects).toEqual(once.effects);
  });

  it("ignores a halt-requested that arrives after the journal is finished", () => {
    const finished = fold(
      [
        registered,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
        { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" }
      ],
      policyWith()
    ).state;
    expect(finished).toMatchObject({ phase: "finished", outcome: "completed" });

    const replayed = conductorReduce(finished, { kind: "halt-requested", at: T3, reason: "too late" }, policyWith());

    expect(replayed.state).toEqual(finished);
    expect(replayed.effects).toEqual([]);
  });

  it("keeps a replayed halt-requested idempotent after the fleet already halted", () => {
    const halted = fold(
      [
        registered,
        { kind: "halt-requested", at: T1, reason: "operator stop" },
        { kind: "completion", at: T2, taskId: "task-a", runStatus: "succeeded" },
        { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" }
      ],
      policyWith()
    ).state;
    expect(halted).toMatchObject({ phase: "finished", outcome: "halted", haltReason: "operator stop" });

    const replayed = conductorReduce(halted, { kind: "halt-requested", at: T3, reason: "operator stop" }, policyWith());

    expect(replayed.state).toEqual(halted);
    expect(replayed.effects).toEqual([]);
  });

  it("cursor-advanced records the next watch cursor", () => {
    const { state } = fold([registered, { kind: "cursor-advanced", at: T1, sinceTime: T1 }], policyWith());
    expect(state.sinceTime).toBe(T1);
  });

  it("halt-ignored is an audit-only no-op", () => {
    const running = fold([registered], policyWith()).state;
    const ignored = conductorReduce(running, {
      kind: "halt-ignored",
      at: T2,
      requestedAt: T0,
      reason: "halt predates this conductor generation",
      disposition: "ignored:predates-generation"
    }, policyWith());

    expect(ignored.state).toBe(running);
    expect(ignored.state.phase).toBe("running");
    expect(ignored.effects).toEqual([]);
  });
});

describe("journal codec + replay", () => {
  const policy = policyWith({ answers: [{ questionEquals: "q?", answer: "a" }] });
  const meta: ConductorJournalEntry = { v: 1, kind: "meta", at: T0, group: GROUP, policy, manifestPath: "/tmp/manifest.json" };
  const events: ConductorEvent[] = [
    registered,
    { kind: "question", at: T1, taskId: "task-a", messageId: "msg-1", body: "q?" },
    { kind: "answer-posted", at: T2, messageId: "msg-1" },
    { kind: "completion", at: T2, taskId: "task-a", runStatus: "succeeded" },
    { kind: "completion", at: T3, taskId: "task-b", runStatus: "succeeded" }
  ];

  function journalLines(): string[] {
    const lines = [encodeConductorJournalEntry(meta)];
    for (const event of events) {
      lines.push(encodeConductorJournalEntry({ v: 1, kind: "event", at: event.at, event }));
    }
    // Effect lines are audit color — replay must skip them without effect.
    lines.push(
      encodeConductorJournalEntry({
        v: 1,
        kind: "generation",
        at: T1,
        generation: 2,
        startedAt: T1
      }),
      encodeConductorJournalEntry({
        v: 1,
        kind: "effect",
        at: T1,
        effect: { kind: "respawn-lane", laneId: "lane-a" }
      }),
      encodeConductorJournalEntry({ v: 1, kind: "effect-result", at: T1, effectKind: "respawn-lane", ok: true })
    );
    return lines;
  }

  it("round-trips entries and rejects garbage or unversioned lines", () => {
    const line = encodeConductorJournalEntry(meta);
    expect(decodeConductorJournalLine(line)).toEqual(meta);
    const generation: ConductorJournalEntry = {
      v: 1,
      kind: "generation",
      at: T1,
      generation: 2,
      startedAt: T1
    };
    expect(decodeConductorJournalLine(encodeConductorJournalEntry(generation))).toEqual(generation);
    const programCall: ConductorJournalEntry = {
      v: 1,
      kind: "program-call",
      at: T1,
      callIndex: 0,
      callKind: "lane",
      specHash: "abc123",
      status: "started",
      laneId: "lane-a"
    };
    expect(decodeConductorJournalLine(encodeConductorJournalEntry(programCall))).toEqual(programCall);
    expect(decodeConductorJournalLine("not json {")).toBeUndefined();
    expect(decodeConductorJournalLine(JSON.stringify({ kind: "event" }))).toBeUndefined();
    expect(decodeConductorJournalLine(JSON.stringify({ v: 1, kind: "mystery" }))).toBeUndefined();
    expect(decodeConductorJournalLine("   ")).toBeUndefined();
  });

  it("persists the human dangerous-launch attestation in the journal meta policy", () => {
    const attestedMeta: ConductorJournalEntry = {
      ...meta,
      policy: parseConductorPolicy({
        operatorAttestation: { by: "operator@example.invalid", reason: "reviewed permission-skipped launch" }
      })
    };
    expect(decodeConductorJournalLine(encodeConductorJournalEntry(attestedMeta))).toMatchObject({
      kind: "meta",
      policy: {
        operatorAttestation: {
          by: "operator@example.invalid",
          reason: "reviewed permission-skipped launch"
        }
      }
    });
  });

  it("replay folds to the exact live-fold state and ignores effect lines", () => {
    const live = fold(events, policy);
    const replay = replayConductorJournal(journalLines());
    expect(replay.state).toEqual(live.state);
    expect(replay.eventCount).toBe(events.length);
    expect(replay.warnings).toEqual([]);
    expect(replay.meta?.manifestPath).toBe("/tmp/manifest.json");
    expect(replay.state!.phase).toBe("finished");
  });

  it("replays an older gate-finished event without an output tail", () => {
    const gated = policyWith({ gates: { "lane-a": { command: "pnpm test:x" } } });
    const lines = [
      encodeConductorJournalEntry({
        v: 1,
        kind: "meta",
        at: T0,
        group: GROUP,
        policy: gated,
        manifestPath: "/tmp/manifest.json"
      }),
      encodeConductorJournalEntry({ v: 1, kind: "event", at: T0, event: registered }),
      encodeConductorJournalEntry({
        v: 1,
        kind: "event",
        at: T1,
        event: { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }
      }),
      // This is the exact pre-diagnostic event shape.
      JSON.stringify({
        v: 1,
        kind: "event",
        at: T2,
        event: { kind: "gate-finished", at: T2, laneId: "lane-a", exitCode: 7 }
      })
    ];

    const replay = replayConductorJournal(lines);
    expect(replay.warnings).toEqual([]);
    expect(replay.state?.lanes["lane-a"]?.gate).toEqual({
      command: "pnpm test:x",
      status: "failed",
      failureClassification: "lane-red",
      exitCode: 7
    });
    expect(replay.state?.lanes["lane-a"]?.laneMetrics).toBeUndefined();
    expect(replay.state?.attention).toContainEqual(
      expect.objectContaining({ kind: "gate-failed", laneId: "lane-a" })
    );
  });

  it("replay is deterministic across repeated folds", () => {
    const lines = journalLines();
    expect(replayConductorJournal(lines).state).toEqual(replayConductorJournal(lines).state);
  });

  it("tolerates a corrupt tail line (crash mid-write) with a warning", () => {
    const lines = [...journalLines(), '{"v":1,"kind":"event","at":"2026-07-04T10:0'];
    const replay = replayConductorJournal(lines);
    expect(replay.warnings).toEqual([expect.stringMatching(/corrupt tail line ignored/)]);
    expect(replay.state!.phase).toBe("finished");
  });

  it("warns on events before meta, duplicate meta, and corrupt middle lines", () => {
    const eventLine = encodeConductorJournalEntry({ v: 1, kind: "event", at: T1, event: registered });
    const replay = replayConductorJournal([eventLine, "garbage", encodeConductorJournalEntry(meta), encodeConductorJournalEntry(meta), ""]);
    expect(replay.warnings).toEqual([
      expect.stringMatching(/line 1: event before meta ignored/),
      expect.stringMatching(/line 2: corrupt line ignored/),
      expect.stringMatching(/line 4: duplicate meta entry ignored/)
    ]);
    expect(replay.state!.phase).toBe("boot");
    expect(replay.eventCount).toBe(0);
  });
});

describe("classifyConductorStartup", () => {
  const policy = policyWith();
  const meta: ConductorJournalEntry = { v: 1, kind: "meta", at: T0, group: GROUP, policy, manifestPath: "/tmp/manifest.json" };
  const runningLines = [
    encodeConductorJournalEntry(meta),
    encodeConductorJournalEntry({ v: 1, kind: "event", at: T0, event: registered }),
    '{"v":1,"kind":"event"'
  ];
  const finishedLines = [
    ...runningLines.slice(0, -1),
    encodeConductorJournalEntry({ v: 1, kind: "event", at: T1, event: { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" } }),
    encodeConductorJournalEntry({ v: 1, kind: "event", at: T2, event: { kind: "completion", at: T2, taskId: "task-b", runStatus: "succeeded" } }),
    '{"v":1,"kind":"event"'
  ];

  it.each([
    { name: "fresh with a non-empty torn journal", resume: false, lines: ['{"v":1'], kind: "no-work-refuse" },
    { name: "terminal resume with a torn tail", resume: true, lines: finishedLines, kind: "no-work-terminal" },
    { name: "running resume with a torn tail", resume: true, lines: runningLines, kind: "work-resume" },
    { name: "fresh with an empty journal", resume: false, lines: [""], kind: "work-fresh" }
  ] as const)("classifies $name as $kind", ({ resume, lines, kind }) => {
    expect(classifyConductorStartup({ resume, lines, policy }).kind).toBe(kind);
  });
});

describe("conductorReduce — additive event compatibility", () => {
  it("ignores an event kind from a newer binary", () => {
    const state = fold([registered], policyWith()).state;
    const reduced = conductorReduce(
      state,
      { kind: "handoff-committed", at: T2 } as unknown as ConductorEvent,
      policyWith()
    );

    expect(reduced.state).toBe(state);
    expect(reduced.effects).toEqual([]);
  });
});

describe("Resurrection bugs", () => {
  it("gate-started ignores events for settled and quarantined lanes", () => {
    let state = fold([registered, { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }], policyWith()).state;
    state = conductorReduce(state, { kind: "gate-started", at: T2, laneId: "lane-a" }, policyWith()).state;
    expect(state.lanes["lane-a"]!.status).toBe("settled");
    expect(state.lanes["lane-a"]!.gate).toBeUndefined();
  });

  it.each(["settled", "quarantined"] as const)("gate-baseline-recorded ignores events for %s lanes", (status) => {
    const policy = policyWith({ gates: { "lane-a": { command: "test" } }, respawn: { maxRespawns: 0 } });
    const terminalEvents: ConductorEvent[] = status === "settled"
      ? [{ kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
        { kind: "gate-finished", at: T2, laneId: "lane-a", exitCode: 0 }]
      : [{ kind: "stall", at: T1, taskId: "task-a", stallKind: "silent", stalledSince: T0 }];
    let state = fold([registered, ...terminalEvents], policy).state;
    expect(state.lanes["lane-a"]!.status).toBe(status);
    const terminalState = state;
    state = conductorReduce(state, { kind: "gate-baseline-recorded", at: T2, laneId: "lane-a", exitCode: 0 }, policy).state;
    expect(state).toBe(terminalState);
    expect(state.gateBaselines?.["lane-a"]).toBeUndefined();
  });

  it("lane-metrics-recorded ignores events for settled and quarantined lanes", () => {
    const policy = policyWith({ respawn: { maxRespawns: 0 } });
    let state = fold([registered, { kind: "stall", at: T1, taskId: "task-a", stallKind: "silent", stalledSince: T0 }], policy).state;
    expect(state.lanes["lane-a"]!.status).toBe("quarantined");
    state = conductorReduce(state, { kind: "lane-metrics-recorded", at: T2, laneId: "lane-a", taskId: "task-a", laneMetrics: { usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, provider: "codex" }, source: "codex-jsonl", recordedAt: T2, receiptId: "receipt-1" } }, policy).state;
    expect(state.lanes["lane-a"]!.laneMetrics).toBeUndefined();
  });
});
