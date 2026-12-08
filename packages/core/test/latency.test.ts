import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBenchLatencySpanRow,
  mapBenchLatencySpanRow,
  SupabaseHubStore
} from "../src/supabase-store.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  InMemoryHubStore,
  JsonlHubStore
} from "../src/store.js";
import {
  buildLatencyReport,
  createBufferingLatencyTracer,
  createLatencyTracer,
  currentLatencyTracer,
  DEFAULT_MAX_LATENCY_SPANS,
  latencyCaptureEnabled,
  latencyTimestampOrderKey,
  parseLatencyTimestamp,
  resolveLatencyCaptureSampleRate,
  runWithLatencyTracer
} from "../src/latency/index.js";
import type { LatencySpanRecord, LatencyTracerClock } from "../src/latency/index.js";

const WORKSPACE_ID = "5e1a0000-0000-4000-8000-00000000a001";
const PROJECT_ID = "5e1a0000-0000-4000-8000-00000000b002";
const ACTOR_ID = "5e1a0000-0000-4000-8000-00000000c003";
const TRACE_ID = "10000000-0000-4000-8000-000000000001";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function span(id: string, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id,
    traceId: TRACE_ID,
    at: "2026-06-17T12:00:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    sessionRef: "session-a",
    requestId: "session-start",
    unitKind: "subsystem",
    unitName: "context.bundle",
    startOffsetMs: 0,
    durationMs: 10,
    status: "ok",
    sampleRate: 1,
    codeVersion: "dev",
    metadata: {},
    ...overrides
  };
}

describe("latency timestamp contract", () => {
  it.each([
    "",
    ".1",
    ".12",
    ".123",
    ".1234",
    ".12345",
    ".123456"
  ])("accepts an explicit UTC timestamp with %s fractional suffix", (fraction) => {
    expect(parseLatencyTimestamp(`2026-07-01T10:00:00${fraction}Z`).epochMicroseconds)
      .toBeTypeOf("bigint");
  });

  it("maps exact-instant Z and signed-offset aliases to one microsecond key", () => {
    const aliases = [
      "2026-07-01T10:00:00.123456Z",
      "2026-07-01T12:00:00.123456+02:00",
      "2026-06-30T23:00:00.123456-11:00",
      "2026-07-01T10:00:00.123456+00:00",
      "2026-07-01T10:00:00.123456-00:00"
    ];
    expect(new Set(aliases.map(latencyTimestampOrderKey)).size).toBe(1);
  });

  it("supports pre-epoch instants and floors negative hash milliseconds like PostgreSQL", () => {
    expect(parseLatencyTimestamp("1969-12-31T23:59:59.999999Z")).toEqual({
      epochMicroseconds: -1n,
      epochMilliseconds: -1,
      utcMilliseconds: "1969-12-31T23:59:59.999Z"
    });
    expect(parseLatencyTimestamp("1970-01-01T00:00:00Z")).toMatchObject({
      epochMicroseconds: 0n,
      epochMilliseconds: 0,
      utcMilliseconds: "1970-01-01T00:00:00.000Z"
    });
  });

  it("accepts leap-day, offset, and four-digit UTC range boundaries", () => {
    expect(parseLatencyTimestamp("0001-01-01T00:00:00Z").utcMilliseconds)
      .toBe("0001-01-01T00:00:00.000Z");
    expect(parseLatencyTimestamp("2000-02-29T23:59:59.123456+15:59").epochMicroseconds)
      .toBeTypeOf("bigint");
    expect(parseLatencyTimestamp("9999-12-31T23:59:59.999999Z").utcMilliseconds)
      .toBe("9999-12-31T23:59:59.999Z");
  });

  it.each([
    "2026-07-01T10:00:00",
    "2026-07-01T10:00:00z",
    "2026-07-01 10:00:00Z",
    "2026-07-01T10:00:00.Z",
    "2026-07-01T10:00:00.1234567Z",
    "2026-07-01T10:00:00Z trailing",
    "2026-02-29T10:00:00Z",
    "2026-04-31T10:00:00Z",
    "2026-07-01T24:00:00Z",
    "2026-07-01T10:60:00Z",
    "2026-07-01T10:00:60Z",
    "2026-07-01T10:00:00+16:00",
    "0000-12-31T23:59:59Z",
    "0001-01-01T00:00:00+00:01",
    "9999-12-31T23:59:59.999999-00:01"
  ])("rejects noncanonical or unsupported timestamp %s", (timestamp) => {
    expect(() => parseLatencyTimestamp(timestamp)).toThrow(/^Latency timestamp must match /u);
  });

  it.each(["UTC", "Europe/Istanbul"])(
    "rejects timezone-less text and keeps explicit-offset keys stable under TZ=%s",
    (timeZone) => {
      const previous = process.env.TZ;
      try {
        process.env.TZ = timeZone;
        const rejected = [
          "2026-07-01T10:00:00",
          "2026-02-29T10:00:00Z",
          "2026-07-01T10:00:00.1234567Z",
          "2026-07-01T10:00:00Z trailing"
        ];
        const validRow = buildBenchLatencySpanRow(span(uuid(11)));
        for (const at of rejected) {
          expect(() => latencyTimestampOrderKey(at)).toThrow(/^Latency timestamp must match /u);
          expect(() => createBufferingLatencyTracer({
            workspaceId: WORKSPACE_ID,
            sampleRate: 1,
            clock: { now: () => 0, isoNow: () => at }
          })).toThrow(/^Latency timestamp must match /u);
          expect(() => mapBenchLatencySpanRow({ ...validRow, at }))
            .toThrow(/^Latency timestamp must match /u);
        }
        expect(latencyTimestampOrderKey("2026-07-01T10:00:00Z"))
          .toBe(latencyTimestampOrderKey("2026-07-01T13:00:00+03:00"));
      } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      }
    }
  );
});

describe("latency tracing", () => {
  it.each([
    "2026-07-01T10:00:00",
    "2026-02-29T10:00:00Z",
    "2026-07-01T10:00:00.1234567Z",
    "2026-07-01T10:00:00Z trailing"
  ])("rejects an invalid collector wall clock before creating spans: %s", (at) => {
    expect(() => createBufferingLatencyTracer({
      workspaceId: WORKSPACE_ID,
      sampleRate: 1,
      clock: { now: () => 0, isoNow: () => at }
    })).toThrow(/^Latency timestamp must match /u);
  });

  it("does not create a tracer or call the clock when sampled off", () => {
    const throwingClock: LatencyTracerClock = {
      now: () => {
        throw new Error("clock must not be called");
      },
      isoNow: () => {
        throw new Error("clock must not be called");
      }
    };

    expect(createLatencyTracer({ workspaceId: WORKSPACE_ID, sampleRate: 0, clock: throwingClock })).toBeUndefined();
  });

  it("makes one deterministic sampling decision for the request root", () => {
    expect(createLatencyTracer({ workspaceId: WORKSPACE_ID, sampleRate: 0.25, random: () => 0.249 })).toBeDefined();
    expect(createLatencyTracer({ workspaceId: WORKSPACE_ID, sampleRate: 0.25, random: () => 0.25 })).toBeUndefined();
  });

  it.each([
    { name: "durable default", durableRuntime: true, env: {}, expected: 0.25 },
    { name: "ephemeral default", durableRuntime: false, env: {}, expected: 0 },
    { name: "explicit off", durableRuntime: true, env: { SERAI_BENCH_TRACE: "0" }, expected: 0 },
    { name: "explicit full", durableRuntime: false, env: { SERAI_BENCH_TRACE: "1" }, expected: 1 },
    { name: "invalid explicit value fails closed", durableRuntime: true, env: { SERAI_BENCH_TRACE: "yes" }, expected: 0 },
    { name: "legacy sampled override", durableRuntime: false, env: { SERAI_LATENCY_TRACE: "1", SERAI_LATENCY_SAMPLE_RATE: "0.4" }, expected: 0.4 }
  ])("resolves $name latency sampling", ({ durableRuntime, env, expected }) => {
    expect(resolveLatencyCaptureSampleRate({ durableRuntime, env })).toBe(expected);
  });

  it("does not evaluate span arguments on the disabled optional-call hot path", () => {
    let allocated = false;
    const spanHandle = currentLatencyTracer()?.startSpan((allocated = true, { unitKind: "subsystem", unitName: "should-not-allocate" }));

    expect(spanHandle).toBeUndefined();
    expect(allocated).toBe(false);
  });

  it("buffers request, child, and telemetry-overhead spans with request scope", () => {
    let now = 0;
    let id = 0;
    const tracer = createBufferingLatencyTracer({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      sessionRef: "session-a",
      unitName: "cli.session-start",
      sampleRate: 1,
      idFactory: () => uuid(++id),
      clock: {
        now: () => {
          now += 5;
          return now;
        },
        isoNow: () => "2026-06-17T12:00:00.000Z"
      }
    });

    runWithLatencyTracer(tracer, () => {
      expect(currentLatencyTracer()).toBe(tracer);
      const child = currentLatencyTracer()?.startSpan({ unitKind: "subsystem", unitName: "context.bundle" });
      child?.end();
    });
    tracer.finish();

    const records = tracer.drain();
    expect(records.some((record) => record.unitKind === "request" && record.unitName === "cli.session-start")).toBe(true);
    expect(records.some((record) => record.unitKind === "subsystem" && record.unitName === "context.bundle")).toBe(true);
    expect(records.some((record) => record.unitKind === "telemetry" && record.unitName === "latency.collector.overhead")).toBe(true);
    expect(records.every((record) => record.traceId === tracer.traceId)).toBe(true);
  });

  it("preserves an admitted root clock's exact microseconds on derived span timestamps", () => {
    let id = 0;
    const tracer = createBufferingLatencyTracer({
      workspaceId: WORKSPACE_ID,
      sampleRate: 1,
      idFactory: () => uuid(++id),
      clock: {
        now: () => 0,
        isoNow: () => "2026-07-01T10:00:00.123456Z"
      }
    });
    tracer.startSpan({ unitKind: "subsystem", unitName: "microsecond.child" }).end();
    const records = tracer.drain();

    expect(records.map((record) => record.at))
      .toEqual(["2026-07-01T10:00:00.123456Z", "2026-07-01T10:00:00.123456Z"]);
  });

  it("caps retained spans per request while preserving the root and reporting drops", () => {
    let now = 0;
    let id = 0;
    const tracer = createBufferingLatencyTracer({
      workspaceId: WORKSPACE_ID,
      unitName: "cli.session-start",
      sampleRate: 1,
      idFactory: () => uuid(++id),
      clock: {
        now: () => ++now,
        isoNow: () => "2026-06-17T12:00:00.000Z"
      }
    });

    for (let index = 0; index < DEFAULT_MAX_LATENCY_SPANS + 50; index += 1) {
      tracer.startSpan({ unitKind: "subsystem", unitName: `child.${index}` }).end();
    }

    const records = tracer.drain();
    expect(records).toHaveLength(DEFAULT_MAX_LATENCY_SPANS);
    expect(records.find((record) => record.unitName === "cli.session-start")).toMatchObject({
      metadata: { droppedSpans: 51 }
    });
  });

  it("keeps tracer scope across async work while the fast off-path guard is active", async () => {
    const tracer = createBufferingLatencyTracer({
      workspaceId: WORKSPACE_ID,
      unitName: "request",
      sampleRate: 1
    });

    await runWithLatencyTracer(tracer, async () => {
      await Promise.resolve();
      expect(currentLatencyTracer()).toBe(tracer);
      currentLatencyTracer()?.startSpan({ unitKind: "subsystem", unitName: "async.child" }).end();
    });

    const records = tracer.drain();
    expect(records.some((record) => record.unitName === "async.child")).toBe(true);
    expect(currentLatencyTracer()).toBeUndefined();
  });

  it("reports dominant spans and percentile aggregates", () => {
    const root = span(uuid(1), { unitKind: "request", unitName: "cli.session-start", durationMs: 100 });
    const context = span(uuid(2), { parentSpanId: root.id, unitKind: "subsystem", unitName: "context.bundle", durationMs: 60 });
    const retrieval = span(uuid(3), { parentSpanId: context.id, unitKind: "subsystem", unitName: "retrieval.in-memory", durationMs: 20 });
    const overhead = span(uuid(4), { parentSpanId: root.id, unitKind: "telemetry", unitName: "latency.collector.overhead", durationMs: 0.5 });

    const report = buildLatencyReport([root, context, retrieval, overhead]);

    expect(report.totalMs).toBe(100);
    expect(report.telemetryOverheadMs).toBe(0.5);
    expect(report.spans[0]?.unitName).toBe("cli.session-start");
    expect(report.aggregates.find((aggregate) => aggregate.unitName === "context.bundle")).toMatchObject({
      count: 1,
      p50Ms: 60,
      p95Ms: 60,
      p99Ms: 60
    });
  });

  it("reads SERAI_LATENCY_TRACE only when no explicit option is given", () => {
    const previous = process.env.SERAI_LATENCY_TRACE;
    // SERAI_BENCH_TRACE deliberately outranks SERAI_LATENCY_TRACE in
    // latencyCaptureEnabled, so an ambient value (fleet executors export
    // SERAI_BENCH_TRACE=1 into full-suite gates) would flip the assertions
    // below. Neutralize it: this test pins the fallback path only.
    const previousBench = process.env.SERAI_BENCH_TRACE;
    try {
      delete process.env.SERAI_BENCH_TRACE;
      process.env.SERAI_LATENCY_TRACE = "1";
      expect(latencyCaptureEnabled()).toBe(true);
      process.env.SERAI_LATENCY_TRACE = "0";
      expect(latencyCaptureEnabled()).toBe(false);
      expect(latencyCaptureEnabled(true)).toBe(true);
      expect(latencyCaptureEnabled(false)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.SERAI_LATENCY_TRACE;
      else process.env.SERAI_LATENCY_TRACE = previous;
      if (previousBench === undefined) delete process.env.SERAI_BENCH_TRACE;
      else process.env.SERAI_BENCH_TRACE = previousBench;
    }
  });
});

describe("BenchLatencySpan repository", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  function tempStorePath(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-latency-store-"));
    tempDirs.push(dir);
    return join(dir, "hub.jsonl");
  }

  async function exercise(makeStore: () => InMemoryHubStore | JsonlHubStore): Promise<void> {
    const store = makeStore();
    const records = [
      span(uuid(3), { at: "2026-06-17T12:00:02.000Z", sessionRef: "session-b", unitName: "tool.executor" }),
      span(uuid(1), { at: "2026-06-17T12:00:00.000Z" }),
      span(uuid(2), { at: "2026-06-17T12:00:00.000Z", unitKind: "hook", unitName: "hook.SessionStart" }),
      span(uuid(4), { projectId: "99999999-9999-4999-8999-999999999999" })
    ];

    await store.appendBenchLatencySpans(records);
    await store.appendBenchLatencySpans([records[0]!]);

    await expect(store.countBenchLatencySpans({ workspaceId: "missing" })).resolves.toBe(0);
    await expect(store.countBenchLatencySpans({ workspaceId: WORKSPACE_ID })).resolves.toBe(0);
    await expect(store.countBenchLatencySpans({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID })).resolves.toBe(3);
    await expect(store.listBenchLatencySpans({ workspaceId: "missing" })).resolves.toEqual([]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID })).resolves.toEqual([
      records[1],
      records[2],
      records[3],
      records[0]
    ]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID })).resolves.toEqual([
      records[1],
      records[2],
      records[0]
    ]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, sessionRef: "session-b" })).resolves.toEqual([records[0]]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, traceId: TRACE_ID })).resolves.toHaveLength(4);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, unitKind: "hook" })).resolves.toEqual([records[2]]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, unitName: "tool.executor" })).resolves.toEqual([records[0]]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, since: "2026-06-17T12:00:01.000Z" })).resolves.toEqual([records[0]]);
    await expect(store.listBenchLatencySpans({ workspaceId: WORKSPACE_ID, limit: 2.8 })).resolves.toEqual([records[1], records[2]]);
  }

  it("round-trips latency spans through the in-memory side-channel", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await exercise(() => store);
    expect(store.snapshot().benchLatencySpans).toHaveLength(4);
  });

  it("round-trips latency spans through JSONL sibling files", async () => {
    const filePath = tempStorePath();
    await exercise(() => new JsonlHubStore(createDemoDataset(), filePath));

    expect(existsSync(`${filePath}.bench-latency-spans.jsonl`)).toBe(true);
    expect(existsSync(filePath)).toBe(false);
    expect(new JsonlHubStore(createDemoDataset(), filePath).snapshot().benchLatencySpans).toHaveLength(4);
  });

  it("maps latency span rows to and from Supabase snake_case", () => {
    const record = span(uuid(9), {
      parentSpanId: uuid(8),
      unitKind: "tool",
      unitName: "hub.invoke_tool",
      durationMs: 42,
      metadata: { route: "hub" }
    });

    const row = buildBenchLatencySpanRow(record);

    expect(row).toMatchObject({
      id: record.id,
      trace_id: record.traceId,
      parent_span_id: record.parentSpanId,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      actor_id: ACTOR_ID,
      unit_kind: "tool",
      unit_name: "hub.invoke_tool",
      duration_ms: 42,
      metadata: { route: "hub" }
    });
    expect(mapBenchLatencySpanRow(row)).toEqual(record);
  });

  it.each([
    "2026-07-01T10:00:00",
    "2026-02-29T10:00:00Z",
    "2026-07-01T10:00:00.1234567Z",
    "2026-07-01T10:00:00Z trailing"
  ])("rejects noncanonical timestamps at both Supabase row-mapper directions: %s", (at) => {
    const record = span(uuid(10), { at });
    expect(() => buildBenchLatencySpanRow(record)).toThrow(/^Latency timestamp must match /u);

    const validRow = buildBenchLatencySpanRow(span(uuid(10)));
    expect(() => mapBenchLatencySpanRow({ ...validRow, at }))
      .toThrow(/^Latency timestamp must match /u);
  });

  it("counts Supabase latency usage with one head-only exact query", async () => {
    const calls: Array<{ operation: string; args: unknown[] }> = [];
    const makeBuilder = () => {
      const builder: Record<string, unknown> = {
        select: (...args: unknown[]) => {
          calls.push({ operation: "select", args });
          return builder;
        },
        eq: (...args: unknown[]) => {
          calls.push({ operation: "eq", args });
          return builder;
        },
        is: (...args: unknown[]) => {
          calls.push({ operation: "is", args });
          return builder;
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: null, count: 420_000, error: null }).then(onFulfilled, onRejected)
      };
      return builder;
    };
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "test-only-service-role-value",
      client: { from: () => makeBuilder() } as never
    });

    await expect(store.countBenchLatencySpans({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    })).resolves.toBe(420_000);
    expect(calls).toContainEqual({
      operation: "select",
      args: ["*", { count: "exact", head: true }]
    });
    expect(calls).toContainEqual({ operation: "eq", args: ["workspace_id", WORKSPACE_ID] });
    expect(calls).toContainEqual({ operation: "eq", args: ["project_id", PROJECT_ID] });
  });
});
