import { describe, expect, it } from "vitest";
import {
  conductorReduce,
  createInitialConductorState,
  encodeConductorJournalEntry,
  parseConductorPolicy,
  replayConductorJournal,
  type ConductorEvent,
  type ConductorGroupRef,
  type ConductorJournalEntry,
  type ConductorState
} from "../src/index.js";

const GROUP: ConductorGroupRef = {
  fanOutGroupId: "fog-gate-baseline",
  workspaceId: "ws-gate-baseline",
  projectId: "project-gate-baseline",
  actorId: "actor-gate-baseline",
  surface: "codex"
};
const T0 = "2026-08-23T10:00:00.000Z";
const T1 = "2026-08-23T10:01:00.000Z";
const T2 = "2026-08-23T10:02:00.000Z";
const T3 = "2026-08-23T10:03:00.000Z";
const COMMAND = "pnpm --filter @serai/core test";

function reduce(events: ConductorEvent[]): ConductorState {
  const policy = parseConductorPolicy({ gates: { "lane-a": { command: COMMAND } } });
  let state = createInitialConductorState(GROUP);
  for (const event of events) state = conductorReduce(state, event, policy).state;
  return state;
}

function laneEvents(
  outputTail: string,
  options: { baselineTruncated?: boolean; laneTruncated?: boolean } = {}
): ConductorEvent[] {
  return [
    {
      kind: "gate-baseline-recorded",
      at: T0,
      laneId: "lane-a",
      exitCode: 1,
      outputTail: {
        text: "FAIL packages/core/test/encryption.test.ts > rejects malformed ciphertext\nDuration 8.1s",
        truncated: options.baselineTruncated ?? false
      }
    },
    {
      kind: "lanes-registered",
      at: T1,
      lanes: [{ laneId: "lane-a", taskId: "task-a", worktreePath: "/repo/.serai/worktrees/lane-a" }]
    },
    { kind: "completion", at: T2, taskId: "task-a", runStatus: "succeeded" },
    {
      kind: "gate-finished",
      at: T3,
      laneId: "lane-a",
      exitCode: 1,
      outputTail: { text: outputTail, truncated: options.laneTruncated ?? false }
    }
  ];
}

describe("conductor gate policy", () => {
  it("defaults gate concurrency to one and accepts a bounded override", () => {
    expect(parseConductorPolicy({}).gateConcurrency).toBe(1);
    expect(parseConductorPolicy({ gateConcurrency: 4 }).gateConcurrency).toBe(4);
  });

  it.each([
    [0, /gateConcurrency must be between 1 and 50/],
    [51, /gateConcurrency must be between 1 and 50/],
    [1.5, /gateConcurrency must be an integer/]
  ] as const)("rejects malformed gate concurrency %#", (gateConcurrency, message) => {
    expect(() => parseConductorPolicy({ gateConcurrency })).toThrow(message);
  });
});

describe("conductor gate baseline attribution", () => {
  it.each([false, true])("ignores a baseline without a policy gate (registered=%s)", (isRegistered) => {
    const policy = parseConductorPolicy({});
    let state = createInitialConductorState(GROUP);
    if (isRegistered) {
      state = conductorReduce(state, { kind: "lanes-registered", at: T0,
        lanes: [{ laneId: "lane-a", taskId: "task-a", worktreePath: "/repo/lane-a" }] }, policy).state;
    }

    const result = conductorReduce(state, { kind: "gate-baseline-recorded", at: T1,
      laneId: "lane-a", exitCode: 1, outputTail: { text: "FAIL unknown policy", truncated: false } }, policy);

    expect(result.state).toBe(state);
    expect(result.effects).toEqual([]);
    expect(result.state.gateBaselines?.["lane-a"]).toBeUndefined();
  });

  it("classifies the same pre-existing failure as baseline-red and retains its journal reference", () => {
    const state = reduce(laneEvents(
      "FAIL /repo/.serai/worktrees/lane-a/packages/core/test/encryption.test.ts > rejects malformed ciphertext\nDuration 12.4s"
    ));

    expect(state.gateBaselines?.["lane-a"]).toMatchObject({
      laneId: "lane-a",
      command: COMMAND,
      recordedAt: T0,
      exitCode: 1
    });
    expect(state.lanes["lane-a"]?.gate).toMatchObject({
      status: "failed",
      failureClassification: "baseline-red",
      baseline: { laneId: "lane-a", recordedAt: T0, exitCode: 1 }
    });
    expect(state.attention).toContainEqual(expect.objectContaining({
      kind: "gate-failed",
      laneId: "lane-a",
      failureClassification: "baseline-red",
      baseline: expect.objectContaining({ recordedAt: T0 })
    }));
    expect(state.outcome).toBe("completed");
  });

  it("classifies a novel lane failure as lane-red", () => {
    const state = reduce(laneEvents(
      "FAIL packages/core/test/policy.test.ts > rejects a novel lane regression"
    ));

    expect(state.lanes["lane-a"]?.gate?.failureClassification).toBe("lane-red");
    expect(state.attention).toContainEqual(expect.objectContaining({
      kind: "gate-failed",
      laneId: "lane-a",
      failureClassification: "lane-red"
    }));
    expect(state.outcome).toBe("halted");
  });

  it.each([
    { baselineTruncated: false, laneTruncated: false, classification: "baseline-red", outcome: "completed" },
    { baselineTruncated: true, laneTruncated: false, classification: "lane-red", outcome: "halted" },
    { baselineTruncated: false, laneTruncated: true, classification: "lane-red", outcome: "halted" },
    { baselineTruncated: true, laneTruncated: true, classification: "lane-red", outcome: "halted" }
  ] as const)(
    "requires complete equivalent tails (baseline truncated=$baselineTruncated, lane truncated=$laneTruncated)",
    ({ baselineTruncated, laneTruncated, classification, outcome }) => {
      const state = reduce(laneEvents(
        "FAIL packages/core/test/encryption.test.ts > rejects malformed ciphertext\nDuration 8.1s",
        { baselineTruncated, laneTruncated }
      ));

      expect(state.lanes["lane-a"]?.gate?.failureClassification).toBe(classification);
      expect(state.outcome).toBe(outcome);
    }
  );

  it("does not call an undiagnosed non-zero exit a baseline match", () => {
    const events = laneEvents("FAIL packages/core/test/encryption.test.ts > rejects malformed ciphertext");
    events[0] = { kind: "gate-baseline-recorded", at: T0, laneId: "lane-a", exitCode: 1 };
    const state = reduce(events);

    expect(state.lanes["lane-a"]?.gate?.failureClassification).toBe("lane-red");
  });

  it("replays the baseline reference and classification from additive journal events", () => {
    const policy = parseConductorPolicy({ gates: { "lane-a": { command: COMMAND } } });
    const entries: ConductorJournalEntry[] = [
      {
        v: 1,
        kind: "meta",
        at: T0,
        group: GROUP,
        policy,
        manifestPath: "/repo/.serai/cache/fleets/fog-gate-baseline/manifest.json"
      },
      ...laneEvents("FAIL packages/core/test/encryption.test.ts > rejects malformed ciphertext")
        .map((event): ConductorJournalEntry => ({ v: 1, kind: "event", at: event.at, event }))
    ];

    const replay = replayConductorJournal(entries.map(encodeConductorJournalEntry));

    expect(replay.warnings).toEqual([]);
    expect(replay.state?.gateBaselines?.["lane-a"]?.recordedAt).toBe(T0);
    expect(replay.state?.lanes["lane-a"]?.gate?.failureClassification).toBe("baseline-red");
  });
});
