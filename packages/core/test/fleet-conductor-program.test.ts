import { describe, expect, it } from "vitest";
import {
  buildProgramCallCache,
  conductorReduce,
  createInitialConductorState,
  encodeConductorJournalEntry,
  hashProgramCallSpec,
  parseConductorPolicy,
  replayConductorJournal,
  validateConductorLaneSeeds,
  type ConductorEffect,
  type ConductorEvent,
  type ConductorGroupRef,
  type ConductorJournalEntry,
  type ConductorLaneSeed,
  type ConductorPolicy,
  type ConductorState
} from "../src/index.js";

const GROUP: ConductorGroupRef = {
  fanOutGroupId: "fog-program",
  workspaceId: "ws-1",
  projectId: "proj-1",
  actorId: "actor-1",
  surface: "codex",
  parentRunId: "run-parent"
};

const T0 = "2026-07-04T12:00:00.000Z";
const T1 = "2026-07-04T12:01:00.000Z";
const T2 = "2026-07-04T12:02:00.000Z";
const T3 = "2026-07-04T12:03:00.000Z";
const PROGRAM_PATH = "fleets/store-carve-v2.mjs";

const seedA: ConductorLaneSeed = { laneId: "lane-a", taskId: "task-a", runId: "run-a", worktreePath: "/wt/a" };
const seedB: ConductorLaneSeed = { laneId: "lane-b", taskId: "task-b", runId: "run-b", worktreePath: "/wt/b" };

function policyWith(overrides: Record<string, unknown> = {}): ConductorPolicy {
  return parseConductorPolicy(overrides);
}

interface FoldResult {
  state: ConductorState;
  effects: ConductorEffect[];
}

function fold(events: ConductorEvent[], policy: ConductorPolicy = policyWith(), from?: ConductorState): FoldResult {
  let state = from ?? createInitialConductorState(GROUP);
  const effects: ConductorEffect[] = [];
  for (const event of events) {
    const result = conductorReduce(state, event, policy);
    state = result.state;
    effects.push(...result.effects);
  }
  return { state, effects };
}

function programBoot(lanes: ConductorLaneSeed[] = [seedA]): ConductorEvent[] {
  return [
    { kind: "program-declared", at: T0, programPath: PROGRAM_PATH },
    { kind: "lanes-registered", at: T0, lanes }
  ];
}

describe("conductorReduce program declaration", () => {
  it("program-declared is boot-only and sets program mode/path", () => {
    const declared = conductorReduce(createInitialConductorState(GROUP), {
      kind: "program-declared",
      at: T0,
      programPath: PROGRAM_PATH
    }, policyWith());
    expect(declared.state).toMatchObject({ phase: "boot", mode: "program", programPath: PROGRAM_PATH });
    expect(declared.effects).toEqual([]);

    const running = fold([{ kind: "lanes-registered", at: T0, lanes: [seedA] }]).state;
    const ignored = conductorReduce(running, { kind: "program-declared", at: T1, programPath: "fleets/late.mjs" }, policyWith());
    expect(ignored.state).toBe(running);
    expect(ignored.effects).toEqual([]);
  });

  it("P0 event sequences keep policy mode and otherwise fold as before", () => {
    const events: ConductorEvent[] = [
      { kind: "lanes-registered", at: T0, lanes: [seedA] },
      { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }
    ];
    const { state } = fold(events);
    const { mode, ...stateWithoutMode } = state;
    expect(mode).toBe("policy");
    expect(stateWithoutMode).toMatchObject({
      phase: "finished",
      outcome: "completed",
      lanes: { "lane-a": { status: "settled", runStatus: "succeeded" } }
    });
  });
});

describe("conductorReduce lanes-added", () => {
  it("registers new lanes mid-run and keeps first registration for existing lane ids", () => {
    const { state } = fold([
      ...programBoot([seedA]),
      { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
      {
        kind: "lanes-added",
        at: T2,
        lanes: [
          { laneId: "lane-a", taskId: "task-OTHER" },
          { ...seedB, programPhase: "carve", answers: [{ questionEquals: "q?", answer: "lane" }], gate: { command: "pnpm test:b" } },
          { laneId: "lane-b", taskId: "task-OTHER-2" }
        ]
      }
    ]);
    expect(state.lanes["lane-a"]).toMatchObject({ taskId: "task-a", status: "settled" });
    expect(state.lanes["lane-b"]).toMatchObject({
      taskId: "task-b",
      status: "delegated",
      programPhase: "carve",
      seedGate: { command: "pnpm test:b" }
    });
    expect(state.lanes["lane-b"]!.answers).toEqual([{ questionEquals: "q?", answer: "lane" }]);
  });

  it("does not resurrect settled or quarantined lanes", () => {
    const settled = fold([
      ...programBoot([seedA]),
      { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" },
      { kind: "lanes-added", at: T2, lanes: [{ laneId: "lane-a", taskId: "task-new" }] }
    ]).state;
    expect(settled.lanes["lane-a"]).toMatchObject({ taskId: "task-a", status: "settled" });

    const quarantined = fold(
      [
        ...programBoot([seedA]),
        { kind: "stall", at: T1, taskId: "task-a", stallKind: "silent", stalledSince: T0 },
        { kind: "lanes-added", at: T2, lanes: [{ laneId: "lane-a", taskId: "task-new" }] }
      ],
      policyWith({ respawn: { maxRespawns: 0 } })
    ).state;
    expect(quarantined.lanes["lane-a"]).toMatchObject({ taskId: "task-a", status: "quarantined" });
  });

  it("ignores lanes-added in boot, halting, and finished phases", () => {
    const boot = conductorReduce(createInitialConductorState(GROUP), { kind: "lanes-added", at: T0, lanes: [seedA] }, policyWith());
    expect(boot.state.lanes).toEqual({});

    const halting = fold([...programBoot([seedA]), { kind: "halt-requested", at: T1, reason: "stop" }]).state;
    const afterHalting = conductorReduce(halting, { kind: "lanes-added", at: T2, lanes: [seedB] }, policyWith());
    expect(afterHalting.state.lanes["lane-b"]).toBeUndefined();

    const finished = fold([...programBoot([]), { kind: "program-finished", at: T1 }]).state;
    const afterFinished = conductorReduce(finished, { kind: "lanes-added", at: T2, lanes: [seedB] }, policyWith());
    expect(afterFinished.state.lanes["lane-b"]).toBeUndefined();
  });
});

describe("conductorReduce program finish invariant I6", () => {
  it.each([
    {
      name: "program mode with all lanes terminal but program not done",
      events: [...programBoot([seedA]), { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" } as ConductorEvent],
      expectedPhase: "running",
      finishEffects: 0
    },
    {
      name: "program mode with all lanes terminal and program done",
      events: [
        ...programBoot([seedA]),
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" } as ConductorEvent,
        { kind: "program-finished", at: T2 } as ConductorEvent
      ],
      expectedPhase: "finished",
      finishEffects: 1
    },
    {
      name: "policy mode unchanged",
      events: [
        { kind: "lanes-registered", at: T0, lanes: [seedA] } as ConductorEvent,
        { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" } as ConductorEvent
      ],
      expectedPhase: "finished",
      finishEffects: 1
    }
  ])("$name", ({ events, expectedPhase, finishEffects }) => {
    const { state, effects } = fold(events);
    expect(state.phase).toBe(expectedPhase);
    expect(effects.filter((effect) => effect.kind === "finish")).toHaveLength(finishEffects);
  });
});

describe("conductorReduce program escalation", () => {
  it("emits escalation attention once and finishes halted with the escalation reason", () => {
    const reason = "integration conflict needs orchestrator";
    const { state, effects } = fold([
      ...programBoot([seedA]),
      { kind: "program-escalated", at: T1, reason },
      { kind: "program-escalated", at: T1, reason },
      { kind: "program-finished", at: T2 },
      { kind: "completion", at: T3, taskId: "task-a", runStatus: "succeeded" }
    ]);
    expect(state).toMatchObject({
      phase: "finished",
      outcome: "halted",
      haltReason: reason,
      programDone: true,
      programOutcome: "escalated",
      escalationReason: reason
    });
    expect(state.attention.filter((item) => item.kind === "escalation")).toHaveLength(1);
    expect(effects.filter((effect) => effect.kind === "emit-attention" && effect.itemId.startsWith("escalation:"))).toHaveLength(1);
  });
});

describe("conductorReduce program branching on a failed lane", () => {
  it("keeps the program's own completed outcome when it finished after a lane run failed", () => {
    // A fleet program may read a failed lane result and branch on it (fleet-program-contract).
    // Its declared outcome, not the lane's run status, decides how the fleet finishes.
    const { state, effects } = fold([
      ...programBoot([seedA]),
      { kind: "completion", at: T1, taskId: "task-a", runStatus: "failed" },
      { kind: "program-finished", at: T2 }
    ]);
    expect(state).toMatchObject({ phase: "finished", outcome: "completed", programOutcome: "completed" });
    expect(state.haltReason).toBeUndefined();
    expect(effects).toContainEqual({ kind: "finish", outcome: "completed" });
    expect(effects).toContainEqual(expect.objectContaining({
      kind: "record-checkpoint",
      body: expect.objectContaining({ outcome: "completed", succeeded: 0, failed: 1, programOutcome: "completed" })
    }));
  });
});

describe("conductorReduce zero-lane programs", () => {
  it("allows an empty program to finish completed with a 0/0 summary", () => {
    const { state, effects } = fold([...programBoot([]), { kind: "program-finished", at: T1 }]);
    expect(state).toMatchObject({ phase: "finished", outcome: "completed", mode: "program" });
    expect(effects.filter((effect) => effect.kind === "finish")).toEqual([{ kind: "finish", outcome: "completed" }]);
    expect(state.attention.find((item) => item.kind === "completed")!.summary).toMatch(/completed: 0\/0 lanes succeeded/);
  });
});

describe("conductorReduce per-lane declarations", () => {
  it("checks lane answer tables before the policy answer table", () => {
    const lane: ConductorLaneSeed = {
      ...seedA,
      answers: [{ questionEquals: "use combined tree?", answer: "lane answer" }]
    };
    const policy = policyWith({ answers: [{ questionEquals: "use combined tree?", answer: "policy answer" }] });
    const { effects } = fold(
      [
        ...programBoot([lane]),
        { kind: "question", at: T1, taskId: "task-a", messageId: "msg-1", body: "  use combined tree?  " }
      ],
      policy
    );
    expect(effects.find((effect) => effect.kind === "answer-question")).toMatchObject({ answer: "lane answer" });
  });

  it("falls back to policy answers and escalates when both tables are near misses", () => {
    const lane: ConductorLaneSeed = {
      ...seedA,
      answers: [{ questionEquals: "lane exact?", answer: "lane" }]
    };
    const policy = policyWith({ answers: [{ questionEquals: "policy exact?", answer: "policy" }] });
    const policyHit = fold(
      [...programBoot([lane]), { kind: "question", at: T1, taskId: "task-a", messageId: "msg-1", body: "policy exact?" }],
      policy
    );
    expect(policyHit.effects.find((effect) => effect.kind === "answer-question")).toMatchObject({ answer: "policy" });

    const miss = fold(
      [...programBoot([lane]), { kind: "question", at: T1, taskId: "task-a", messageId: "msg-2", body: "policy exact? please" }],
      policy
    );
    expect(miss.effects.filter((effect) => effect.kind === "answer-question")).toHaveLength(0);
    expect(miss.state.attention).toEqual([expect.objectContaining({ kind: "question", id: "question:msg-2" })]);
  });

  it("uses a seed gate when policy has no lane gate and lets policy gates win", () => {
    const lane: ConductorLaneSeed = { ...seedA, gate: { command: "pnpm seed-gate", timeoutMinutes: 8 } };
    const seeded = fold([...programBoot([lane]), { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }]);
    expect(seeded.effects).toContainEqual({
      kind: "run-gate",
      laneId: "lane-a",
      command: "pnpm seed-gate",
      worktreePath: "/wt/a",
      timeoutMinutes: 8
    });

    const policy = policyWith({ gates: { "lane-a": { command: "pnpm policy-gate", timeoutMinutes: 3 } } });
    const policyWins = fold(
      [...programBoot([lane]), { kind: "completion", at: T1, taskId: "task-a", runStatus: "succeeded" }],
      policy
    );
    expect(policyWins.effects).toContainEqual({
      kind: "run-gate",
      laneId: "lane-a",
      command: "pnpm policy-gate",
      worktreePath: "/wt/a",
      timeoutMinutes: 3
    });
  });
});

describe("conductorReduce program phase", () => {
  it("records program phase state and emits a checkpoint", () => {
    const { state, effects } = fold([...programBoot([]), { kind: "program-phase", at: T1, name: "verify" }]);
    expect(state.programPhase).toBe("verify");
    expect(effects).toContainEqual({
      kind: "record-checkpoint",
      summary: "fleet-program phase: verify",
      body: { programPath: PROGRAM_PATH, phase: "verify" }
    });
  });

  it("ignores program-phase once finished", () => {
    const finished = fold([...programBoot([]), { kind: "program-finished", at: T1 }]).state;
    const after = conductorReduce(finished, { kind: "program-phase", at: T2, name: "late" }, policyWith());
    expect(after.state).toBe(finished);
    expect(after.effects).toEqual([]);
  });
});

describe("program-call journal helpers", () => {
  const meta: ConductorJournalEntry = { v: 1, kind: "meta", at: T0, group: GROUP, policy: policyWith(), manifestPath: "/tmp/manifest.json" };
  const start: ConductorJournalEntry = {
    v: 1,
    kind: "program-call",
    at: T1,
    callIndex: 0,
    callKind: "lane",
    specHash: "hash-a",
    status: "started",
    laneId: "lane-a"
  };
  const finish: ConductorJournalEntry = {
    v: 1,
    kind: "program-call",
    at: T2,
    callIndex: 0,
    callKind: "lane",
    specHash: "hash-a-finished",
    status: "finished",
    taskId: "task-a",
    result: { runStatus: "succeeded" }
  };

  it("replay skips program-call lines and folds only events", () => {
    const eventLine = encodeConductorJournalEntry({ v: 1, kind: "event", at: T0, event: { kind: "lanes-registered", at: T0, lanes: [seedA] } });
    const without = replayConductorJournal([encodeConductorJournalEntry(meta), eventLine]);
    const withProgramCalls = replayConductorJournal([encodeConductorJournalEntry(meta), encodeConductorJournalEntry(start), eventLine, encodeConductorJournalEntry(finish)]);
    expect(withProgramCalls.state).toEqual(without.state);
    expect(withProgramCalls.eventCount).toBe(1);
    expect(withProgramCalls.warnings).toEqual([]);
  });

  it("builds a cache, warns on orphan finished entries, and keeps the first finished result", () => {
    const orphan: ConductorJournalEntry = {
      v: 1,
      kind: "program-call",
      at: T1,
      callIndex: 1,
      callKind: "gate",
      specHash: "hash-b",
      status: "finished",
      error: "gate failed"
    };
    const duplicateFinish: ConductorJournalEntry = {
      ...finish,
      at: T3,
      result: { runStatus: "failed" }
    };
    const cache = buildProgramCallCache([
      "not json",
      encodeConductorJournalEntry(start),
      encodeConductorJournalEntry(finish),
      encodeConductorJournalEntry(orphan),
      encodeConductorJournalEntry(duplicateFinish)
    ]);

    expect(cache.calls.get(0)).toEqual({
      callIndex: 0,
      callKind: "lane",
      specHash: "hash-a-finished",
      started: true,
      finished: true,
      laneId: "lane-a",
      taskId: "task-a",
      result: { runStatus: "succeeded" },
      error: undefined
    });
    expect(cache.calls.get(1)).toMatchObject({
      callIndex: 1,
      callKind: "gate",
      specHash: "hash-b",
      started: false,
      finished: true,
      error: "gate failed"
    });
    expect(cache.warnings).toEqual([
      "program-call 1: finished without a started entry",
      "program-call 0: duplicate finished entry ignored"
    ]);
  });
});

describe("hashProgramCallSpec", () => {
  it("is key-order insensitive for objects and key-order sensitive for arrays", () => {
    expect(hashProgramCallSpec({ a: 1, b: 2 })).toBe(hashProgramCallSpec({ b: 2, a: 1 }));
    expect(hashProgramCallSpec([1, 2])).not.toBe(hashProgramCallSpec([2, 1]));
  });

  it("sorts nested objects, drops undefined object fields, and separates distinct specs", () => {
    expect(hashProgramCallSpec({ z: { b: 2, a: 1 }, u: undefined })).toBe(hashProgramCallSpec({ z: { a: 1, b: 2 } }));
    expect(hashProgramCallSpec({ z: { a: 1, b: 2 } })).not.toBe(hashProgramCallSpec({ z: { a: 1, b: 3 } }));
  });
});

describe("validateConductorLaneSeeds", () => {
  const valid: ConductorLaneSeed = { laneId: "lane-a", taskId: "task-a" };

  it("accepts valid bounded lane seeds", () => {
    expect(() => validateConductorLaneSeeds([valid])).not.toThrow();
  });

  it.each([
    [Array.from({ length: 33 }, (_, index) => ({ laneId: `lane-${index}`, taskId: `task-${index}` })), /exceeds 32 lanes per batch/],
    [[{ ...valid, laneId: " " }], /laneId must be a non-empty string/],
    [[{ ...valid, taskId: "" }], /taskId must be a non-empty string/],
    [[{ ...valid, answers: Array.from({ length: 21 }, () => ({ questionEquals: "q", answer: "a" })) }], /answers exceeds 20 rules/],
    [[{ ...valid, answers: [{ questionEquals: "q".repeat(8_193), answer: "a" }] }], /questionEquals exceeds 8192 characters/],
    [[{ ...valid, answers: [{ questionEquals: "q", answer: "a".repeat(8_193) }] }], /answer exceeds 8192 characters/],
    [[{ ...valid, gate: { command: "x".repeat(4_097) } }], /gate\.command exceeds 4096 characters/],
    [[{ ...valid, gate: { command: " " } }], /gate\.command must be a non-empty string/]
  ])("rejects invalid lane seeds %#", (lanes, message) => {
    expect(() => validateConductorLaneSeeds(lanes as ConductorLaneSeed[])).toThrow(message);
  });
});
