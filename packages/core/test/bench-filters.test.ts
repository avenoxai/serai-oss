import { describe, expect, it } from "vitest";
import type { BenchExperimentEventRecord, BenchTraceRecord } from "../src/bench-trace/index.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import {
  benchTraceLimit,
  compareBenchRecords,
  filterBenchExperimentEvents,
  filterBenchLatencySpans,
  filterBenchTraces
} from "../src/store/bench-filters.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const OTHER_PROJECT_ID = "proj_other";

function trace(id: string, overrides: Partial<BenchTraceRecord> = {}): BenchTraceRecord {
  return {
    id,
    at: "2026-06-12T09:00:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: "agent_codex",
    surface: "codex",
    sessionRef: "session-a",
    decisionKind: "hints.skills",
    inputsRef: {},
    payload: { kind: "hints.skills", limit: 3, candidates: [] },
    timingMs: 12,
    tuningVersion: "default",
    codeVersion: "dev",
    ...overrides
  };
}

function experimentEvent(id: string, overrides: Partial<BenchExperimentEventRecord> = {}): BenchExperimentEventRecord {
  return {
    id,
    at: "2026-06-12T09:00:00.000Z",
    completedAt: "2026-06-12T09:01:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    runId: "run-a",
    adapter: "codex",
    battery: "core-v1",
    codeVersion: "abc123",
    tuningVersion: "candidate-v1",
    runStatus: "completed",
    expectedArmCells: 1,
    scenarioId: "scenario-a",
    arm: "hub-candidate",
    scorerVersion: "score-v1",
    seed: "seed-a",
    traceRefs: ["00000000-0000-4000-8000-000000000001"],
    ...overrides
  };
}

function latencySpan(id: string, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id,
    traceId: "trace-a",
    at: "2026-06-12T09:00:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: "agent_codex",
    surface: "codex",
    sessionRef: "session-a",
    unitKind: "subsystem",
    unitName: "retrieval.rank",
    startOffsetMs: 0,
    durationMs: 12,
    status: "ok",
    codeVersion: "dev",
    sampleRate: 1,
    ...overrides
  };
}

describe("benchTraceLimit and compareBenchRecords", () => {
  it.each([
    [undefined, 200],
    [Number.NaN, 200],
    [Number.POSITIVE_INFINITY, 200],
    [2.9, 2],
    [-3, 0],
    [1_500, 1_000]
  ] satisfies Array<[number | undefined, number]>)("normalizes limit %s", (limit, expected) => {
    expect(benchTraceLimit(limit)).toBe(expected);
  });

  it("sorts by timestamp and then id for deterministic pagination", () => {
    const records = [
      { id: "trace-c", at: "2026-06-12T09:00:01.000Z" },
      { id: "trace-b", at: "2026-06-12T09:00:00.000Z" },
      { id: "trace-a", at: "2026-06-12T09:00:00.000Z" }
    ];

    expect([...records].sort(compareBenchRecords).map((record) => record.id)).toEqual(["trace-a", "trace-b", "trace-c"]);
  });
});

describe("filterBenchTraces", () => {
  it("filters by scope, session, decision kind, since, and normalized limit", () => {
    const records = [
      trace("trace-c", {
        at: "2026-06-12T09:00:02.000Z",
        sessionRef: "session-b",
        decisionKind: "retrieval.rank"
      }),
      trace("trace-a", { at: "2026-06-12T09:00:00.000Z" }),
      trace("trace-b", { at: "2026-06-12T09:00:00.000Z" }),
      trace("trace-other-workspace", { workspaceId: "ws_other" }),
      trace("trace-other-project", { projectId: OTHER_PROJECT_ID })
    ];

    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID }).map((record) => record.id)).toEqual([
      "trace-a",
      "trace-b",
      "trace-other-project",
      "trace-c"
    ]);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }).map((record) => record.id)).toEqual([
      "trace-a",
      "trace-b",
      "trace-c"
    ]);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, sessionRef: "session-b" })).toEqual([records[0]]);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, decisionKind: "retrieval.rank" })).toEqual([records[0]]);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, since: "2026-06-12T09:00:02.000Z" })).toEqual([
      records[0]
    ]);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, limit: 2.8 }).map((record) => record.id)).toEqual([
      "trace-a",
      "trace-b"
    ]);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, limit: -1 })).toEqual([]);
  });
});

describe("filterBenchExperimentEvents", () => {
  it("filters events by workspace, scenario, since, ordering, and limit", () => {
    const records = [
      experimentEvent("event-c", { at: "2026-06-12T09:00:02.000Z", scenarioId: "scenario-b" }),
      experimentEvent("event-a", { at: "2026-06-12T09:00:00.000Z" }),
      experimentEvent("event-b", { at: "2026-06-12T09:00:00.000Z" }),
      experimentEvent("event-other-workspace", { workspaceId: "ws_other" })
    ];

    expect(filterBenchExperimentEvents(records, { workspaceId: WORKSPACE_ID }).map((record) => record.id)).toEqual([
      "event-a",
      "event-b",
      "event-c"
    ]);
    expect(filterBenchExperimentEvents(records, { workspaceId: WORKSPACE_ID, scenarioId: "scenario-b" })).toEqual([
      records[0]
    ]);
    expect(filterBenchExperimentEvents(records, { workspaceId: WORKSPACE_ID, since: "2026-06-12T09:00:02.000Z" })).toEqual([
      records[0]
    ]);
    expect(filterBenchExperimentEvents(records, { workspaceId: WORKSPACE_ID, limit: 1 }).map((record) => record.id)).toEqual([
      "event-a"
    ]);
  });

  it("narrows by runId before the limit cap so a recent run survives an old-event backlog", () => {
    // Regression (2026-07-30): with >1000 workspace events and ascending ordering, an
    // un-narrowed capped read returns only the OLDEST rows, so a client-side runId
    // filter on the result finds zero cells for any recent run.
    const backlog = Array.from({ length: 5 }, (_, index) =>
      experimentEvent(`old-${index}`, {
        at: `2026-06-01T00:00:0${index}.000Z`,
        runId: "old-run"
      })
    );
    const recent = [
      experimentEvent("new-a", { at: "2026-07-30T18:23:04.000Z", runId: "fresh-run" }),
      experimentEvent("new-b", { at: "2026-07-30T19:17:01.000Z", runId: "fresh-run" })
    ];

    const withoutRunId = filterBenchExperimentEvents([...backlog, ...recent], {
      workspaceId: WORKSPACE_ID,
      limit: 5
    });
    expect(withoutRunId.map((record) => record.id)).toEqual(["old-0", "old-1", "old-2", "old-3", "old-4"]);

    const withRunId = filterBenchExperimentEvents([...backlog, ...recent], {
      workspaceId: WORKSPACE_ID,
      runId: "fresh-run",
      limit: 5
    });
    expect(withRunId.map((record) => record.id)).toEqual(["new-a", "new-b"]);
  });
});

describe("filterBenchLatencySpans", () => {
  it("filters latency spans by scope, trace, session, unit, since, ordering, and limit", () => {
    const records = [
      latencySpan("span-c", {
        at: "2026-06-12T09:00:02.000Z",
        traceId: "trace-b",
        sessionRef: "session-b",
        unitKind: "store",
        unitName: "supabase.select"
      }),
      latencySpan("span-a", { at: "2026-06-12T09:00:00.000Z" }),
      latencySpan("span-b", { at: "2026-06-12T09:00:00.000Z" }),
      latencySpan("span-other-workspace", { workspaceId: "ws_other" }),
      latencySpan("span-other-project", { projectId: OTHER_PROJECT_ID })
    ];

    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID }).map((record) => record.id)).toEqual([
      "span-a",
      "span-b",
      "span-other-project",
      "span-c"
    ]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }).map((record) => record.id)).toEqual([
      "span-a",
      "span-b",
      "span-c"
    ]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, traceId: "trace-b" })).toEqual([records[0]]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, sessionRef: "session-b" })).toEqual([records[0]]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, unitKind: "store" })).toEqual([records[0]]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, unitName: "supabase.select" })).toEqual([
      records[0]
    ]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, since: "2026-06-12T09:00:02.000Z" })).toEqual([
      records[0]
    ]);
    expect(filterBenchLatencySpans(records, { workspaceId: WORKSPACE_ID, limit: 2 }).map((record) => record.id)).toEqual([
      "span-a",
      "span-b"
    ]);
  });
});

describe("bench since validation", () => {
  const records = [trace("t-1", { at: "2026-06-12T10:00:00.000Z" })];
  const events = [experimentEvent("e-1", { at: "2026-06-12T10:00:00.000Z" })];

  it("rejects an unparseable since on every bench read", () => {
    const bad = { workspaceId: WORKSPACE_ID, since: "not-a-date" };
    expect(() => filterBenchTraces(records, bad)).toThrow(/Bench since must be an ISO-8601 timestamp with a zone/);
    expect(() => filterBenchExperimentEvents(events, bad)).toThrow(/Bench since must be an ISO-8601 timestamp with a zone/);
    expect(() => filterBenchLatencySpans([], bad)).toThrow(/Bench since must be an ISO-8601 timestamp with a zone/);
  });

  it("keeps a bare calendar date as UTC midnight on every bench read", () => {
    const atMidnight = "2026-06-12T00:00:00.000Z";
    const justBefore = "2026-06-11T23:59:59.999Z";
    const query = { workspaceId: WORKSPACE_ID, since: "2026-06-12" };
    expect(filterBenchTraces([trace("t-before", { at: justBefore }), trace("t-on", { at: atMidnight })], query).map((row) => row.id))
      .toEqual(["t-on"]);
    expect(filterBenchExperimentEvents([experimentEvent("e-before", { at: justBefore }), experimentEvent("e-on", { at: atMidnight })], query).map((row) => row.id))
      .toEqual(["e-on"]);
    expect(filterBenchLatencySpans([latencySpan("s-before", { at: justBefore }), latencySpan("s-on", { at: atMidnight })], query).map((row) => row.id))
      .toEqual(["s-on"]);
    // An offset row is placed by its instant: 02:30+03:00 is 23:30Z the day before.
    expect(filterBenchTraces([trace("t-offset", { at: "2026-06-12T02:30:00+03:00" })], query)).toEqual([]);
  });

  it.each(["2026-02-30", "2026-13-01", "2026-06-12T10:00:00", "2026-06", "2026-02-30T10:00:00Z", " 2026-06-12"])(
    "rejects a since that is not a real date or zoned instant (%j)",
    (since) => {
      expect(() => filterBenchTraces(records, { workspaceId: WORKSPACE_ID, since }))
        .toThrow(/^Bench since must be an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date; got ".*"\.$/);
    }
  );

  it("treats an empty since as no bound and keeps the string comparison for a stored row that does not parse", () => {
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, since: "" })).toHaveLength(1);
    const legacy = [trace("t-legacy-late", { at: "2026-06-13" }), trace("t-legacy-early", { at: "2026-06-11" })];
    expect(filterBenchTraces(legacy, { workspaceId: WORKSPACE_ID, since: "2026-06-12T00:00:00Z" }).map((row) => row.id))
      .toEqual(["t-legacy-late"]);
  });

  it("compares a sub-millisecond latency bound exactly", () => {
    const spans = [latencySpan("s-400", { at: "2026-06-12T10:00:00.000400Z" }), latencySpan("s-500", { at: "2026-06-12T10:00:00.000500Z" })];
    expect(filterBenchLatencySpans(spans, { workspaceId: WORKSPACE_ID, since: "2026-06-12T13:00:00.000500+03:00" }).map((row) => row.id))
      .toEqual(["s-500"]);
  });

  it("compares an offset since by instant, not by string", () => {
    // 13:00+03:00 is 10:00Z, so the 10:00Z row sits exactly on the bound; 13:30+03:00 is after it.
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, since: "2026-06-12T13:00:00+03:00" })).toHaveLength(1);
    expect(filterBenchTraces(records, { workspaceId: WORKSPACE_ID, since: "2026-06-12T13:30:00+03:00" })).toHaveLength(0);
    expect(filterBenchExperimentEvents(events, { workspaceId: WORKSPACE_ID, since: "2026-06-12T13:00:00+03:00" })).toHaveLength(1);
  });

  it("orders bench records by instant when timezone offsets differ", () => {
    // 15:00+03:00 is 12:00Z; 13:00Z is 13:00Z.
    // 15:00+03:00 occurred BEFORE 13:00Z.
    const earlier = { id: "a", at: "2026-06-12T15:00:00.000+03:00" };
    const later = { id: "b", at: "2026-06-12T13:00:00.000Z" };

    expect(compareBenchRecords(earlier, later)).toBeLessThan(0);
    expect(compareBenchRecords(later, earlier)).toBeGreaterThan(0);

    const sorted = [later, earlier].sort(compareBenchRecords);
    expect(sorted.map((r) => r.id)).toEqual(["a", "b"]);
  });
});
