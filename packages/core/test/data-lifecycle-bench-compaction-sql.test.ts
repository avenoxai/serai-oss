import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildBenchLatencyRollups,
  planBenchTelemetryCompaction,
  type BenchLatencyRollup,
  type BenchCompactionPlan
} from "../src/data-lifecycle/compaction.js";
import {
  latencyTimestampOrderKey,
  parseLatencyTimestamp
} from "../src/latency/timestamp.js";
import type { LatencySpanRecord } from "../src/latency/types.js";

const MIGRATION = "20260830120000_bench_compaction_ts_parity.sql";
const DISPOSABLE_POSTGRES_PORT = "55432";
const MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES = 103;
const sql = readFileSync(join(import.meta.dirname, "..", "..", "..", "supabase", "migrations", MIGRATION), "utf8");
const contentHashSql = readFileSync(
  join(
    import.meta.dirname,
    "..",
    "..",
    "..",
    "supabase",
    "migrations",
    "20260808161000_bench_compaction_content_hash.sql"
  ),
  "utf8"
);

function between(start: string, end: string): string {
  const from = sql.indexOf(start);
  const to = sql.indexOf(end, from + start.length);
  expect(from, `missing SQL boundary: ${start}`).toBeGreaterThanOrEqual(0);
  expect(to, `missing SQL boundary: ${end}`).toBeGreaterThan(from);
  return sql.slice(from, to);
}

describe("live bench compaction SQL matches the TypeScript lifecycle contract", () => {
  it("ships through linked migration transport as one dynamically executed statement", () => {
    const compactSql = sql.replace(/\s+/gu, " ").trim();

    expect(compactSql).toMatch(/^--[\s\S]+ do \$migration\$ begin /i);
    expect(sql.match(/\bdo \$migration\$/giu)).toHaveLength(1);
    expect(compactSql).toContain(
      "execute $semantic_row_definition$ create or replace function public.bench_rollup_semantic_row_v1("
    );
    expect(compactSql).toContain(
      "execute $plan_definition$ create or replace function public.plan_bench_telemetry_compaction("
    );
    expect(compactSql).toContain(
      "$plan_definition$; execute $apply_definition$ create or replace function public.apply_frozen_bench_telemetry_compaction("
    );
    expect(compactSql).toContain(
      "execute $revoke_plan$ revoke execute on function public.plan_bench_telemetry_compaction"
    );
    expect(compactSql).toContain(
      "execute $revoke_apply$ revoke execute on function public.apply_frozen_bench_telemetry_compaction"
    );
    expect(compactSql).toContain(
      "execute $revoke_semantic_row$ revoke execute on function public.bench_rollup_semantic_row_v1"
    );
    expect(compactSql).toContain(
      "execute $grant_plan$ grant execute on function public.plan_bench_telemetry_compaction"
    );
    expect(compactSql).toContain(
      "execute $grant_apply$ grant execute on function public.apply_frozen_bench_telemetry_compaction"
    );
    expect(compactSql).toContain(
      "execute $grant_semantic_row$ grant execute on function public.bench_rollup_semantic_row_v1"
    );
    expect(compactSql).toMatch(/\$grant_apply\$; end; \$migration\$;$/i);
  });

  it("ships as a forward-only replacement with closed service-role execution", () => {
    expect(MIGRATION).toMatch(/^20260830\d{6}_bench_compaction_ts_parity\.sql$/);
    expect(sql).toMatch(/create or replace function public\.plan_bench_telemetry_compaction\(/i);
    expect(sql).toMatch(/create or replace function public\.apply_frozen_bench_telemetry_compaction\(/i);
    expect(sql).toMatch(/revoke execute on function public\.plan_bench_telemetry_compaction[\s\S]+from public, anon, authenticated/i);
    expect(sql).toMatch(/grant execute on function public\.plan_bench_telemetry_compaction[\s\S]+to service_role/i);
    expect(sql).toMatch(/revoke execute on function public\.apply_frozen_bench_telemetry_compaction[\s\S]+from public, anon, authenticated/i);
    expect(sql).toMatch(/grant execute on function public\.apply_frozen_bench_telemetry_compaction[\s\S]+to service_role/i);
  });

  it("uses the same coarse span-kind grain and excludes high-cardinality dimensions", () => {
    const stage = between(
      "create temporary table serai_bench_rollup_stage",
      "select count(*) into v_eligible"
    );
    expect(sql).toMatch(/unit_name in \('hook\.SessionStart', 'cli\.session-start'\)[\s\S]+then 'session_start'/i);
    expect(sql).toMatch(/span\.unit_kind = 'hook' or span\.unit_name like 'hook\.%'/i);
    expect(sql).toMatch(/replace\(span\.unit_kind, '-', '_'\)/i);
    expect(stage).toMatch(
      /group by[\s\S]+workspace_id, project_id, resolution, bucket_start, bucket_end, surface, span_kind/i
    );
    expect(stage).not.toMatch(/group by[\s\S]+unit_name/i);
    expect(stage).not.toMatch(/group by[\s\S]+tool_dim/i);
    expect(stage).not.toMatch(/group by[\s\S]+experiment_dim/i);

    const insert = between("insert into public.metric_snapshots", "with required_metrics as");
    expect(insert).toContain("'spanKind', stage.span_kind");
    expect(insert).not.toContain("'unitName'");
    expect(insert).not.toContain("'tool'");
    expect(insert).not.toContain("'experiment'");
  });

  it("uses nearest-rank percentiles and exact JavaScript four-decimal rounding", () => {
    const stage = between(
      "create temporary table serai_bench_rollup_stage",
      "select count(*) into v_eligible"
    );

    expect(stage).not.toMatch(/\bpercentile_cont\b/iu);
    expect(stage.match(/\bpercentile_disc\(/giu)).toHaveLength(3);
    expect(stage).not.toMatch(/\bround\(/iu);
    expect(stage.match(/pg_catalog\.float8send\(/giu)).toHaveLength(1);
    expect(stage).toMatch(/pg_catalog\.div\(/iu);
    expect(stage).toContain("Number(value.toFixed(4))");
    expect(stage).toMatch(/sum\([\s\S]+order by id[\s\S]+as estimated_volume_input/iu);
    for (const alias of [
      "estimated_volume",
      "error_rate",
      "p50_ms",
      "p95_ms",
      "p99_ms",
      "min_ms",
      "max_ms"
    ]) {
      expect(stage).toMatch(
        new RegExp(`filter \\(where metric_name = '${alias}'\\) as ${alias}\\b`, "iu")
      );
    }
  });

  it("pins the versioned semantic source hash to binary length framing and IEEE-754 bits", () => {
    const semanticRow = between(
      "create or replace function public.bench_rollup_semantic_row_v1",
      "create or replace function public.plan_bench_telemetry_compaction"
    );
    const stage = between(
      "create temporary table serai_bench_rollup_stage",
      "select count(*) into v_eligible"
    );

    expect(semanticRow).toMatch(/returns bytea/iu);
    expect(semanticRow).toMatch(/date_trunc\('milliseconds',[\s\S]+at time zone 'UTC'/iu);
    expect(semanticRow.match(/pg_catalog\.float8send\(/giu)).toHaveLength(2);
    expect(semanticRow).toMatch(/pg_catalog\.int4send\(-1\)/iu);
    expect(semanticRow).toMatch(/pg_catalog\.octet_length\(/iu);
    expect(stage).toContain("serai-bench-rollup-source-v1");
    expect(stage).toMatch(/string_agg\([\s\S]+order by[\s\S]+semantic_row/iu);
    expect(stage).toMatch(/extensions\.digest\([\s\S]+source_hash/iu);
  });

  it("derives canonical UTC buckets and fixed-duration ends", () => {
    const stage = between(
      "create temporary table serai_bench_rollup_stage",
      "select count(*) into v_eligible"
    );

    expect(sql.match(/date_trunc\('(day|hour)', span\.at at time zone 'UTC'\)/giu))
      .toHaveLength(2);
    expect(stage).toContain("interval '24 hours'");
    expect(stage).not.toContain("interval '1 day'");
    expect(stage.match(/YYYY-MM-DD"T"HH24:MI:SS\.MS"Z"/gu)).toHaveLength(2);
  });

  it("requires strict negative row economics for the entire day cohort", () => {
    expect(sql).toMatch(/\(span_count - error_sample_count\)[^\n]*as retired_row_count/i);
    expect(sql).toMatch(/\(\(hour_bucket_count \+ 1\) \* 8\)[^\n]*as rollup_row_cost/i);
    expect(sql).toMatch(/priced\.rollup_row_cost < priced\.retired_row_count/i);
    expect(sql).toContain("'sub_cost_cohorts'");
    expect(sql).toContain("'net_row_delta'");
    // One hour with ten raw spans costs sixteen append-only metric rows, so it cannot pay.
    expect(sql).toContain("strictly fewer rollup rows than retired raw rows");
  });

  it("retains the five newest deterministic error samples and deletes only paying candidates", () => {
    expect(sql).toMatch(/row_number\(\) over \([\s\S]+order by candidate\.at desc, candidate\.id asc/i);
    expect(sql).toMatch(/error_rank <= 5/i);
    expect(sql).toMatch(/create temporary table serai_bench_deletable_candidates/i);
    expect(sql).toMatch(/delete from public\.bench_latency_spans span[\s\S]+using pg_temp\.serai_bench_deletable_candidates candidate/i);
    expect(sql).not.toMatch(/delete from public\.bench_latency_spans span[\s\S]+using pg_temp\.serai_bench_plan_candidates candidate/i);
  });

  it("keeps planning durable-write free and content-binds plan to apply", () => {
    const planner = between(
      "create or replace function public.plan_bench_telemetry_compaction",
      "create or replace function public.apply_frozen_bench_telemetry_compaction"
    );
    expect(planner).not.toMatch(/insert into public\./i);
    expect(planner).not.toMatch(/delete from public\./i);
    expect(sql).toMatch(/row_fingerprint/i);
    expect(sql).toMatch(/bench compaction coverage changed after planning/i);
  });
});

const REQUIRED_POSTGRES_BINARIES = ["postgres", "initdb", "pg_ctl", "psql"] as const;

function disposableExecutableEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PGOPTIONS: "-c client_min_messages=warning",
    PGTZ: "UTC"
  };
}

function disposablePostgresAvailable(): boolean {
  if (process.platform === "win32" || (process.getuid?.() ?? 1) === 0) return false;
  const probeHome = mkdtempSync(join(tmpdir(), "serai-bench-pg-probe-"));
  try {
    const env = disposableExecutableEnvironment(probeHome);
    return REQUIRED_POSTGRES_BINARIES.every((binary) =>
      spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0
    );
  } finally {
    rmSync(probeHome, { force: true, recursive: true });
  }
}

const localPostgresAvailable = disposablePostgresAvailable();
const describePostgres = localPostgresAvailable ? describe : describe.skip;

const BEFORE = "2026-07-15T00:00:00.000Z";
const OBSERVED_THROUGH = "2026-07-16T00:00:00.000Z";
const CREATED_AT = "2026-07-02T00:00:00.000Z";
const WORKSPACE_ID = "10000000-0000-4000-8000-000000000001";
const PROJECT_ID = "20000000-0000-4000-8000-000000000001";
const TRACE_ID = "30000000-0000-4000-8000-000000000001";
const NON_UTC_TIME_ZONES = ["America/New_York", "Europe/Berlin"] as const;

interface DisposablePostgres {
  sql: (statement: string) => string;
  stop: () => void;
}

interface SqlBenchPlan {
  eligible_rows: number;
  pinned_rows: number;
  blocked_rows: number;
  error_sample_rows: number;
  sub_cost_cohorts: number;
  invalid_cohorts: number;
  invalid_rows: number;
  rollup_groups: number;
  rollup_row_cost: number;
  retired_row_count: number;
  net_row_delta: number;
  coverage_hash: string;
}

interface SqlBenchApply {
  bench_latency_spans: number;
  bench_traces: number;
  bench_experiment_events: number;
  rollup_rows: number;
  error_sample_rows: number;
  sub_cost_cohorts: number;
  invalid_cohorts: number;
  invalid_rows: number;
  net_row_delta: number;
}

interface SqlRollupMetric {
  dims: Record<string, unknown>;
  metricKey: string;
  runRef: string;
  value: number;
  valueBits: string;
  window: string;
}

function rollupMetricValues(rollup: BenchLatencyRollup): Record<string, number> {
  return {
    "bench.rollup.count": rollup.count,
    "bench.rollup.estimated_volume": rollup.estimatedVolume,
    "bench.rollup.error_rate": rollup.errorRate,
    "bench.rollup.p50_ms": rollup.p50Ms,
    "bench.rollup.p95_ms": rollup.p95Ms,
    "bench.rollup.p99_ms": rollup.p99Ms,
    "bench.rollup.min_ms": rollup.minMs,
    "bench.rollup.max_ms": rollup.maxMs
  };
}

function expectRollupMetricValueParity(
  actual: readonly SqlRollupMetric[],
  spans: readonly LatencySpanRecord[]
): void {
  const expectedRollups = (["hour", "day"] as const)
    .flatMap((resolution) => buildBenchLatencyRollups(spans, resolution));
  expect(actual).toHaveLength(expectedRollups.length * 8);

  for (const rollup of expectedRollups) {
    const matching = actual.filter((metric) => {
      const bucketStart = metric.dims.bucketStart;
      const bucketEnd = metric.dims.bucketEnd;
      return metric.window === rollup.resolution &&
        metric.dims.resolution === rollup.resolution &&
        typeof bucketStart === "string" &&
        typeof bucketEnd === "string" &&
        bucketStart === rollup.bucketStart &&
        bucketEnd === rollup.bucketEnd &&
        metric.dims.surface === rollup.surface &&
        metric.dims.spanKind === rollup.spanKind;
    });
    expect(matching).toHaveLength(8);
    for (const metric of matching) {
      expect(metric.dims.sourceHash).toBe(rollup.sourceHash);
      expect(metric.runRef).toBe(`bench-rollup:${rollup.resolution}:${rollup.sourceHash}`);
    }
    for (const [metricKey, expectedValue] of Object.entries(rollupMetricValues(rollup))) {
      const metric = matching.find((candidate) => candidate.metricKey === metricKey);
      expect(metric).toBeDefined();
      if (Object.is(expectedValue, -0)) {
        expect(metric?.valueBits).toBe("8000000000000000");
      } else {
        expect(metric?.value).toBe(expectedValue);
      }
    }
  }
}

const DISPOSABLE_SCHEMA_SQL = `
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create role anon;
create role authenticated;
create role service_role;

create table public.bench_latency_spans (
  id uuid primary key,
  trace_id uuid not null,
  parent_span_id uuid,
  at timestamptz not null,
  workspace_id uuid not null,
  project_id uuid,
  actor_id uuid,
  surface text,
  session_ref text,
  request_id text,
  unit_kind text not null,
  unit_name text not null,
  start_offset_ms double precision not null default 0,
  duration_ms double precision not null default 0,
  status text not null default 'ok',
  sample_rate double precision not null default 1,
  code_version text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table public.metric_snapshots (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  project_id uuid,
  metric_key text not null,
  dims jsonb not null default '{}'::jsonb,
  value double precision not null,
  "window" text not null,
  code_version text,
  tuning_version text,
  run_ref text,
  source text not null,
  recorded_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint metric_snapshots_value_finite check (
    value not in ('NaN'::double precision, 'Infinity'::double precision, '-Infinity'::double precision)
  )
);

create or replace function public.active_global_lifecycle_hold_count()
returns bigint
language sql
stable
set search_path = pg_catalog
as $$ select 0::bigint $$;

create or replace function public.assert_no_active_global_lifecycle_holds()
returns void
language plpgsql
set search_path = pg_catalog
as $$
begin
  return;
end;
$$;
`;

function executableFailure(error: unknown): Error {
  const failure = error as Error & { stderr?: Buffer | string };
  const stderr = String(failure.stderr ?? "").trim();
  return new Error(stderr || failure.message);
}

function postgresStartupFailure(error: unknown, log: string): Error {
  const commandFailure = executableFailure(error).message;
  try {
    const postgresLog = readFileSync(log, "utf8").trim();
    return new Error(postgresLog ? `${commandFailure}\n${postgresLog}` : commandFailure);
  } catch {
    return new Error(commandFailure);
  }
}

function createDisposablePostgresSocketDirectory(): string {
  const socketBase = process.platform === "win32" ? tmpdir() : "/tmp";
  const socket = mkdtempSync(join(socketBase, "serai-bench-pg-s-"));
  const socketFile = join(socket, `.s.PGSQL.${DISPOSABLE_POSTGRES_PORT}`);
  if (Buffer.byteLength(socketFile, "utf8") > MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES) {
    rmSync(socket, { force: true, recursive: true });
    throw new Error(
      `Disposable PostgreSQL socket path exceeds ${MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES} bytes`
    );
  }
  return socket;
}

function runExecutable(command: string, args: string[], fixtureHome: string, input?: string): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      env: disposableExecutableEnvironment(fixtureHome),
      input,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000
    });
  } catch (error) {
    throw executableFailure(error);
  }
}

function startDisposablePostgres(): DisposablePostgres {
  const root = mkdtempSync(join(tmpdir(), "serai-bench-pg-"));
  const data = join(root, "data");
  const home = join(root, "home");
  const log = join(root, "postgres.log");
  let socket = "";
  let started = false;
  mkdirSync(home, { recursive: true });
  try {
    socket = createDisposablePostgresSocketDirectory();
    runExecutable("initdb", [
      "--pgdata", data,
      "--auth", "trust",
      "--username", "postgres",
      "--encoding", "UTF8",
      "--no-locale"
    ], home);
    try {
      runExecutable("pg_ctl", [
        "-D", data,
        "-l", log,
        "-o", `-F -p ${DISPOSABLE_POSTGRES_PORT} -k ${socket} -c listen_addresses=''`,
        "-w",
        "start"
      ], home);
    } catch (error) {
      throw postgresStartupFailure(error, log);
    }
    started = true;
    const sqlCommand = (statement: string): string => runExecutable("psql", [
      "-X",
      "-qAt",
      "-v", "ON_ERROR_STOP=1",
      "-h", socket,
      "-p", DISPOSABLE_POSTGRES_PORT,
      "-U", "postgres",
      "-d", "postgres"
    ], home, statement);
    return {
      sql: sqlCommand,
      stop: () => {
        try {
          if (started) {
            runExecutable("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], home);
            started = false;
          }
        } finally {
          rmSync(root, { force: true, recursive: true });
          rmSync(socket, { force: true, recursive: true });
        }
      }
    };
  } catch (error) {
    if (started) {
      try {
        runExecutable("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], home);
      } catch {
        // Preserve the original setup failure; this directory is an isolated test fixture.
      }
    }
    rmSync(root, { force: true, recursive: true });
    if (socket) rmSync(socket, { force: true, recursive: true });
    throw error;
  }
}

function predecessorFingerprintSql(): string {
  const start = contentHashSql.indexOf("create or replace function public.bench_compaction_row_fingerprint");
  const end = contentHashSql.indexOf(
    "create or replace function public.plan_bench_telemetry_compaction",
    start
  );
  if (start < 0 || end <= start) throw new Error("bench compaction fingerprint SQL boundaries are missing");
  return contentHashSql.slice(start, end);
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function sqlDouble(value: number): string {
  if (Number.isNaN(value)) return "'NaN'::double precision";
  if (value === Number.POSITIVE_INFINITY) return "'Infinity'::double precision";
  if (value === Number.NEGATIVE_INFINITY) return "'-Infinity'::double precision";
  if (Object.is(value, -0)) return "'-0'::double precision";
  return `${value}::double precision`;
}

function testUuid(sequence: number): string {
  return `40000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function span(sequence: number, overrides: Partial<LatencySpanRecord> = {}): LatencySpanRecord {
  return {
    id: testUuid(sequence),
    traceId: TRACE_ID,
    at: `2026-07-01T10:${String(sequence % 60).padStart(2, "0")}:00.000Z`,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    surface: "codex",
    unitKind: "tool",
    unitName: "hub.get_context",
    startOffsetMs: sequence,
    durationMs: sequence + 1,
    status: "ok",
    sampleRate: 1,
    codeVersion: "disposable-postgres-test",
    metadata: { toolName: "hub.get_context", experimentId: "parity-a" },
    ...overrides
  };
}

function highCardinalityCohort(): LatencySpanRecord[] {
  const units = ["hub.get_context", "hub.invoke_tool", "hub.search"];
  return Array.from({ length: 24 }, (_, index) => {
    const unitName = units[index % units.length]!;
    return span(index + 1, {
      unitName,
      metadata: {
        toolName: `${unitName}.${index}`,
        experimentId: `high-cardinality-${index}`
      }
    });
  });
}

function exactCostCohort(): LatencySpanRecord[] {
  return Array.from({ length: 16 }, (_, index) => span(index + 101));
}

function errorHeavyCohort(): LatencySpanRecord[] {
  const mixedOffsetErrors = [
    "2026-07-01T23:00:00.000001+13:00",
    "2026-06-30T23:00:00.000002-11:00",
    "2026-07-01T12:00:00.000003+02:00",
    "2026-07-01T05:00:00.000004-05:00",
    "2026-07-01T20:00:00.000005+10:00",
    "2026-07-01T10:00:00.000006Z",
    "2026-07-01T05:00:00.000007-05:00"
  ];
  return [
    ...Array.from({ length: 25 }, (_, index) => span(index + 201)),
    ...mixedOffsetErrors.map((at, index) => span(index + 1, { at, status: "error" }))
  ];
}

function equalInstantErrorHeavyCohort(): LatencySpanRecord[] {
  const exactInstantAliases = [
    "2026-07-01T10:00:00.123456Z",
    "2026-07-01T12:00:00.123456+02:00",
    "2026-06-30T23:00:00.123456-11:00",
    "2026-07-01T10:00:00.123456+00:00",
    "2026-07-01T10:00:00.123456-00:00",
    "2026-07-01T05:00:00.123456-05:00",
    "2026-07-01T23:00:00.123456+13:00"
  ];
  return [
    ...Array.from({ length: 25 }, (_, index) => span(index + 201)),
    ...exactInstantAliases.map((at, index) => span(index + 1, { at, status: "error" }))
  ];
}

function preEpochSemanticHashCohort(): LatencySpanRecord[] {
  return Array.from({ length: 24 }, (_, index) => span(index + 70_001, {
    at: index % 2 === 0
      ? "1969-12-31T23:59:59.999001Z"
      : "1970-01-01T01:59:59.999999+02:00"
  }));
}

function decimalHalfCohort(): LatencySpanRecord[] {
  const spanCount = 20_000;
  const sampleRateForOnePointZeroZeroZeroZeroFive = 1 / 1.00005;
  return Array.from({ length: spanCount }, (_, index) => span(index + 1_001, {
    at: "2026-07-01T10:30:00.000Z",
    durationMs: 10.00005,
    status: index >= spanCount - 3 ? "error" : "ok",
    sampleRate: index === spanCount - 1 ? sampleRateForOnePointZeroZeroZeroZeroFive : 1
  }));
}

function dstBoundaryCohort(): LatencySpanRecord[] {
  // America/New_York advances from 01:59:59 to 03:00:00 local time at 07:00Z.
  return Array.from({ length: 32 }, (_, index) => {
    const hour = index < 16 ? "06" : "07";
    const minute = String(index % 16).padStart(2, "0");
    return span(index + 30_001, {
      at: `2026-03-08T${hour}:${minute}:00.000Z`,
      durationMs: 10.00005
    });
  });
}

function negativeZeroCohort(): LatencySpanRecord[] {
  return Array.from({ length: 17 }, (_, index) => span(index + 40_001, {
    durationMs: -0.000001
  }));
}

function semanticHashAdversarialCohort(): LatencySpanRecord[] {
  return Array.from({ length: 24 }, (_, index) => span(index + 50_001, {
    at: index === 0
      ? "2026-07-01T12:00:00+02:00"
      : `2026-07-01T10:${String(index).padStart(2, "0")}:00.000Z`,
    unitName: `hub.|ölçüm:${index}:🚀`,
    durationMs: index === 0 ? -0 : index === 1 ? 0 : index + 0.25,
    sampleRate: index === 2 ? -0 : index === 3 ? 0 : 1
  }));
}

function invalidMetricCohort(invalid: Partial<LatencySpanRecord>): LatencySpanRecord[] {
  return Array.from({ length: 24 }, (_, index) => span(index + 60_001, {
    ...(index === 7 ? invalid : {})
  }));
}

function expectedPlan(spans: readonly LatencySpanRecord[]): BenchCompactionPlan {
  return planBenchTelemetryCompaction({
    spans,
    rollups: [
      ...buildBenchLatencyRollups(spans, "hour"),
      ...buildBenchLatencyRollups(spans, "day")
    ],
    cutoff: BEFORE
  });
}

function insertSpans(database: DisposablePostgres, spans: readonly LatencySpanRecord[]): void {
  const values = spans.map((record) => `(
    ${sqlString(record.id)}::uuid,
    ${sqlString(record.traceId)}::uuid,
    ${sqlString(record.at)}::timestamptz,
    ${sqlString(CREATED_AT)}::timestamptz,
    ${sqlString(record.workspaceId)}::uuid,
    ${record.projectId ? `${sqlString(record.projectId)}::uuid` : "null"},
    ${record.surface ? sqlString(record.surface) : "null"},
    ${sqlString(record.unitKind)},
    ${sqlString(record.unitName)},
    ${sqlDouble(record.startOffsetMs)},
    ${sqlDouble(record.durationMs)},
    ${sqlString(record.status)},
    ${sqlDouble(record.sampleRate)},
    ${sqlString(record.codeVersion)},
    ${sqlString(JSON.stringify(record.metadata ?? {}))}::jsonb
  )`).join(",\n");
  database.sql(`
    truncate table public.metric_snapshots, public.bench_latency_spans;
    insert into public.bench_latency_spans (
      id, trace_id, at, created_at, workspace_id, project_id, surface, unit_kind, unit_name,
      start_offset_ms, duration_ms, status, sample_rate, code_version, metadata
    ) values ${values};
  `);
}

function insertLargeFiniteCohort(database: DisposablePostgres, rowCount: number): void {
  database.sql(`
    truncate table public.metric_snapshots, public.bench_latency_spans;
    insert into public.bench_latency_spans (
      id, trace_id, at, created_at, workspace_id, project_id, surface, unit_kind, unit_name,
      start_offset_ms, duration_ms, status, sample_rate, code_version, metadata
    )
    select
      ('70000000-0000-4000-8000-' || pg_catalog.lpad(sequence::text, 12, '0'))::uuid,
      ${sqlString(TRACE_ID)}::uuid,
      ${sqlString("2026-07-01T10:00:00.000Z")}::timestamptz
        + sequence * interval '1 millisecond',
      ${sqlString(CREATED_AT)}::timestamptz,
      ${sqlString(WORKSPACE_ID)}::uuid,
      ${sqlString(PROJECT_ID)}::uuid,
      'codex',
      'tool',
      'hub.get_context',
      sequence::double precision,
      ((sequence % 1000) + 1)::double precision,
      'ok',
      1::double precision,
      'disposable-postgres-100k-probe',
      '{}'::jsonb
    from pg_catalog.generate_series(1, ${rowCount}) generated(sequence);
  `);
}

function sqlPlan(database: DisposablePostgres, timeZone = "UTC"): SqlBenchPlan {
  return JSON.parse(database.sql(`
    set time zone ${sqlString(timeZone)};
    select public.plan_bench_telemetry_compaction(
      ${sqlString(BEFORE)}::timestamptz,
      ${sqlString(OBSERVED_THROUGH)}::timestamptz
    )::text;
  `).trim()) as SqlBenchPlan;
}

function sqlApply(
  database: DisposablePostgres,
  coverageHash: string,
  timeZone = "UTC"
): SqlBenchApply {
  return JSON.parse(database.sql(`
    set time zone ${sqlString(timeZone)};
    select public.apply_frozen_bench_telemetry_compaction(
      ${sqlString(BEFORE)}::timestamptz,
      ${sqlString(OBSERVED_THROUGH)}::timestamptz,
      ${sqlString(coverageHash)}
    )::text;
  `).trim()) as SqlBenchApply;
}

function remainingSpanIds(database: DisposablePostgres): string[] {
  const value = database.sql(`
    select coalesce(jsonb_agg(id::text order by id::text), '[]'::jsonb)::text
    from public.bench_latency_spans;
  `).trim();
  return JSON.parse(value) as string[];
}

function postgresTimestampOrderKeys(
  database: DisposablePostgres,
  timestamps: readonly string[],
  timeZone = "UTC"
): bigint[] {
  const values = timestamps.map(sqlString).join(", ");
  const result = database.sql(`
    set time zone ${sqlString(timeZone)};
    select coalesce(
      jsonb_agg(
        ((extract(epoch from value::timestamptz) * 1000000)::bigint)::text
        order by ordinal
      ),
      '[]'::jsonb
    )::text
    from pg_catalog.unnest(array[${values}]::text[]) with ordinality input(value, ordinal);
  `).trim();
  return (JSON.parse(result) as string[]).map((value) => BigInt(value));
}

function rollupMetrics(database: DisposablePostgres): SqlRollupMetric[] {
  const value = database.sql(`
    select coalesce(jsonb_agg(jsonb_build_object(
      'dims', dims,
      'metricKey', metric_key,
      'runRef', run_ref,
      'value', value,
      'valueBits', encode(pg_catalog.float8send(value), 'hex'),
      'window', "window"
    ) order by run_ref, metric_key), '[]'::jsonb)::text
    from public.metric_snapshots;
  `).trim();
  return JSON.parse(value) as SqlRollupMetric[];
}

function expectPlanParity(actual: SqlBenchPlan, expected: BenchCompactionPlan): void {
  expect(actual.eligible_rows).toBe(expected.rawCandidateIds.length);
  expect(actual.pinned_rows).toBe(expected.pinnedIds.length);
  expect(actual.blocked_rows).toBe(expected.blockedIds.length);
  expect(actual.error_sample_rows).toBe(expected.errorSampleIds.length);
  expect(actual.sub_cost_cohorts).toBe(expected.subCostCohorts);
  expect(actual.invalid_cohorts).toBe(expected.invalidCohorts);
  expect(actual.invalid_rows).toBe(expected.invalidSpanIds.length);
  expect(actual.rollup_groups).toBe(expected.rollupIds.length);
  expect(actual.rollup_row_cost).toBe(expected.rollupRowCost);
  expect(actual.retired_row_count).toBe(expected.retiredRowCount);
  expect(actual.net_row_delta).toBe(expected.netRowDelta);
  expect(actual.coverage_hash).toMatch(/^[a-f0-9]{64}$/);
}

it("keeps disposable PostgreSQL subprocesses on a minimal fixture-backed environment", () => {
  const fixtureHome = join(tmpdir(), "serai-bench-pg-fixture-home");
  expect(disposableExecutableEnvironment(fixtureHome)).toEqual({
    PATH: process.env.PATH ?? "",
    HOME: fixtureHome,
    USERPROFILE: fixtureHome,
    TMPDIR: fixtureHome,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PGOPTIONS: "-c client_min_messages=warning",
    PGTZ: "UTC"
  });

  const socket = createDisposablePostgresSocketDirectory();
  try {
    expect(
      Buffer.byteLength(join(socket, `.s.PGSQL.${DISPOSABLE_POSTGRES_PORT}`), "utf8")
    ).toBeLessThanOrEqual(MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES);
  } finally {
    rmSync(socket, { force: true, recursive: true });
  }
});

it("requires executable local Postgres when the release-evidence gate requests it", () => {
  if (process.env.SERAI_REQUIRE_DISPOSABLE_POSTGRES !== "1") return;
  expect(
    localPostgresAvailable,
    `missing non-root Unix disposable Postgres prerequisites: ${REQUIRED_POSTGRES_BINARIES.join(", ")}`
  ).toBe(true);
});

describePostgres("bench compaction migration on disposable PostgreSQL", () => {
  let database: DisposablePostgres;

  beforeAll(() => {
    database = startDisposablePostgres();
    database.sql(`${DISPOSABLE_SCHEMA_SQL}\n${predecessorFingerprintSql()}\n${sql}`);
  }, 30_000);

  afterAll(() => {
    database?.stop();
  }, 30_000);

  it("matches PostgreSQL epoch-microsecond keys across the admitted timestamp contract", () => {
    const timestamps = [
      "0001-01-01T00:00:00Z",
      "1969-12-31T23:59:59.999999Z",
      "2026-07-01T10:00:00Z",
      "2026-07-01T10:00:00.1Z",
      "2026-07-01T10:00:00.12Z",
      "2026-07-01T10:00:00.123Z",
      "2026-07-01T10:00:00.1234Z",
      "2026-07-01T10:00:00.12345Z",
      "2026-07-01T10:00:00.123456Z",
      "2026-07-01T12:00:00.123456+02:00",
      "2026-06-30T23:00:00.123456-11:00",
      "2000-02-29T23:59:59.123456+15:59",
      "9999-12-31T23:59:59.999999Z"
    ];
    const expected = timestamps.map(latencyTimestampOrderKey);

    expect(postgresTimestampOrderKeys(database, timestamps, "UTC")).toEqual(expected);
    expect(postgresTimestampOrderKeys(database, timestamps, "Europe/Istanbul")).toEqual(expected);
  });

  it("rejects precision PostgreSQL would accept by rounding beyond six fractional digits", () => {
    const beyondPrecision = [
      "2026-07-01T10:00:00.0000004Z",
      "2026-07-01T10:00:00.0000006Z"
    ];
    for (const timestamp of beyondPrecision) {
      expect(() => parseLatencyTimestamp(timestamp)).toThrow(/^Latency timestamp must match /u);
    }

    expect(JSON.parse(database.sql(`
      select jsonb_build_object(
        'roundsDown',
        '2026-07-01T10:00:00.0000004Z'::timestamptz =
          '2026-07-01T10:00:00.000000Z'::timestamptz,
        'roundsUp',
        '2026-07-01T10:00:00.0000006Z'::timestamptz =
          '2026-07-01T10:00:00.000001Z'::timestamptz
      )::text;
    `).trim())).toEqual({ roundsDown: true, roundsUp: true });
  });

  it("collapses high-cardinality dimensions and applies the same paying plan as TypeScript", () => {
    const spans = highCardinalityCohort();
    const expected = expectedPlan(spans);
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(planned).toMatchObject({
      eligible_rows: 24,
      blocked_rows: 0,
      rollup_groups: 2,
      rollup_row_cost: 16,
      retired_row_count: 24,
      net_row_delta: -8
    });

    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 24,
      rollup_rows: 16,
      error_sample_rows: 0,
      net_row_delta: -8
    });
    expect(remainingSpanIds(database)).toEqual([]);

    const metrics = rollupMetrics(database);
    expect(metrics).toHaveLength(16);
    expectRollupMetricValueParity(metrics, spans);
    expect(new Set(metrics.map((metric) => metric.runRef)).size).toBe(2);
    expect(new Set(metrics.map((metric) => metric.window))).toEqual(new Set(["hour", "day"]));
    for (const metric of metrics) {
      expect(metric.dims).toMatchObject({ spanKind: "tool", sourceCount: 24 });
      expect(metric.dims).not.toHaveProperty("unitName");
      expect(metric.dims).not.toHaveProperty("tool");
      expect(metric.dims).not.toHaveProperty("experiment");
    }
  });

  it("plans and prices a 100k-row finite cohort with the framed semantic hash", () => {
    insertLargeFiniteCohort(database, 100_000);

    const planned = sqlPlan(database);
    expect(planned).toMatchObject({
      eligible_rows: 100_000,
      blocked_rows: 0,
      error_sample_rows: 0,
      sub_cost_cohorts: 0,
      invalid_cohorts: 0,
      invalid_rows: 0,
      rollup_groups: 2,
      rollup_row_cost: 16,
      retired_row_count: 100_000,
      net_row_delta: -99_984
    });
    expect(planned.coverage_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(remainingSpanIds(database)).toHaveLength(100_000);
    expect(rollupMetrics(database)).toEqual([]);
  }, 60_000);

  it("refuses the exact-cost cohort under strict negative economics in plan and apply", () => {
    const spans = exactCostCohort();
    const expected = expectedPlan(spans);
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(planned).toMatchObject({
      eligible_rows: 0,
      blocked_rows: 16,
      sub_cost_cohorts: 1,
      rollup_groups: 0,
      rollup_row_cost: 0,
      retired_row_count: 0,
      net_row_delta: 0
    });

    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 0,
      rollup_rows: 0,
      sub_cost_cohorts: 1,
      net_row_delta: 0
    });
    expect(remainingSpanIds(database)).toEqual(spans.map((record) => record.id).sort());
    expect(rollupMetrics(database)).toEqual([]);
  });

  it("keeps exact newest-five microsecond mixed-offset errors in TypeScript and PostgreSQL", () => {
    const spans = errorHeavyCohort();
    const newestFiveErrorIds = [3, 4, 5, 6, 7].map(testUuid).sort();
    const permutations = [
      spans,
      [...spans].reverse(),
      [
        ...spans.filter((_, index) => index % 2 === 0),
        ...spans.filter((_, index) => index % 2 === 1)
      ]
    ];

    for (const permuted of permutations) {
      const expected = expectedPlan(permuted);
      expect(expected.errorSampleIds).toEqual(newestFiveErrorIds);
      expect(expected.rawCandidateIds).toHaveLength(27);
      insertSpans(database, permuted);

      const planned = sqlPlan(database);
      expectPlanParity(planned, expected);
      expect(planned).toMatchObject({
        eligible_rows: 27,
        blocked_rows: 0,
        error_sample_rows: 5,
        rollup_groups: 2,
        rollup_row_cost: 16,
        retired_row_count: 27,
        net_row_delta: -11
      });

      expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
        bench_latency_spans: 27,
        rollup_rows: 16,
        error_sample_rows: 5,
        net_row_delta: -11
      });
      expect(remainingSpanIds(database)).toEqual(newestFiveErrorIds);

      const metrics = rollupMetrics(database);
      expect(metrics).toHaveLength(16);
      expectRollupMetricValueParity(metrics, permuted);
      expect(metrics.filter((metric) => metric.metricKey === "bench.rollup.error_rate"))
        .toHaveLength(2);
      for (const metric of metrics.filter((candidate) => candidate.metricKey === "bench.rollup.error_rate")) {
        expect(metric.value).toBe(0.2188);
        expect(metric.dims).toMatchObject({ sourceCount: 32, spanKind: "tool" });
      }
    }
  }, 30_000);

  it("breaks equal PostgreSQL instant error-sample ties by ID ascending", () => {
    const spans = [...equalInstantErrorHeavyCohort()].reverse();
    const expected = expectedPlan(spans);
    const expectedErrorIds = [1, 2, 3, 4, 5].map(testUuid).sort();
    expect(expected.errorSampleIds).toEqual(expectedErrorIds);
    expect(expected.rawCandidateIds).toEqual(expect.arrayContaining([testUuid(6), testUuid(7)]));
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 27,
      error_sample_rows: 5,
      rollup_rows: 16,
      net_row_delta: -11
    });
    expect(remainingSpanIds(database)).toEqual(expectedErrorIds);
  });

  it("matches Number(toFixed(4)) at adversarial decimal halves for all seven metrics", () => {
    const spans = decimalHalfCohort();
    const reversedSpans = [...spans].reverse();
    const expected = expectedPlan(spans);
    expect(expectedPlan(reversedSpans)).toEqual(expected);
    const expectedRollups = (["hour", "day"] as const)
      .flatMap((resolution) => buildBenchLatencyRollups(spans, resolution));
    expect(Number((3 / 20_000).toFixed(4))).toBe(0.0001);
    for (const rollup of expectedRollups) {
      expect(rollup).toMatchObject({
        estimatedVolume: 20_000,
        errorRate: 0.0001,
        p50Ms: 10,
        p95Ms: 10,
        p99Ms: 10,
        minMs: 10,
        maxMs: 10
      });
    }
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(planned).toMatchObject({
      eligible_rows: 19_997,
      error_sample_rows: 3,
      rollup_groups: 2,
      rollup_row_cost: 16,
      retired_row_count: 19_997,
      net_row_delta: -19_981
    });

    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 19_997,
      rollup_rows: 16,
      error_sample_rows: 3,
      net_row_delta: -19_981
    });
    const metrics = rollupMetrics(database);
    expectRollupMetricValueParity(metrics, spans);
    expect(remainingSpanIds(database)).toHaveLength(3);

    insertSpans(database, reversedSpans);
    const reversedPlan = sqlPlan(database);
    expectPlanParity(reversedPlan, expected);
    expect(sqlApply(database, reversedPlan.coverage_hash)).toMatchObject({
      bench_latency_spans: 19_997,
      rollup_rows: 16,
      error_sample_rows: 3,
      net_row_delta: -19_981
    });
    const reversedMetrics = rollupMetrics(database);
    expectRollupMetricValueParity(reversedMetrics, reversedSpans);
    expect(reversedMetrics).toEqual(metrics);
  }, 60_000);

  it("matches canonical sourceHash and runRef for Unicode, delimiters, signed zero, and permutations", () => {
    const spans = semanticHashAdversarialCohort();
    const reversedSpans = [...spans].reverse();
    const expected = expectedPlan(spans);
    expect(expectedPlan(reversedSpans)).toEqual(expected);
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 24,
      rollup_rows: 16,
      invalid_cohorts: 0,
      invalid_rows: 0,
      net_row_delta: -8
    });
    const metrics = rollupMetrics(database);
    expectRollupMetricValueParity(metrics, spans);
    expect(new Set(metrics.map((metric) => metric.dims.sourceHash))).toEqual(
      new Set(buildBenchLatencyRollups(spans, "hour")
        .concat(buildBenchLatencyRollups(spans, "day"))
        .map((rollup) => rollup.sourceHash))
    );

    insertSpans(database, reversedSpans);
    const reversedPlan = sqlPlan(database);
    expectPlanParity(reversedPlan, expected);
    expect(sqlApply(database, reversedPlan.coverage_hash)).toMatchObject({
      bench_latency_spans: 24,
      rollup_rows: 16,
      invalid_cohorts: 0,
      invalid_rows: 0,
      net_row_delta: -8
    });
    const reversedMetrics = rollupMetrics(database);
    expectRollupMetricValueParity(reversedMetrics, reversedSpans);
    expect(reversedMetrics).toEqual(metrics);
  });

  it("matches PostgreSQL semantic hashes for negative pre-epoch millisecond truncation", () => {
    const spans = preEpochSemanticHashCohort();
    const expected = expectedPlan(spans);
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 24,
      rollup_rows: 16,
      net_row_delta: -8
    });
    expectRollupMetricValueParity(rollupMetrics(database), spans);
  });

  it.each(NON_UTC_TIME_ZONES)(
    "keeps UTC bucket starts and ends invariant in %s across a DST boundary",
    (timeZone) => {
      const spans = dstBoundaryCohort();
      const expected = expectedPlan(spans);
      insertSpans(database, spans);

      const utcPlan = sqlPlan(database);
      const zonedPlan = sqlPlan(database, timeZone);
      expect(zonedPlan).toEqual(utcPlan);
      expectPlanParity(zonedPlan, expected);
      expect(sqlApply(database, zonedPlan.coverage_hash, timeZone)).toMatchObject({
        bench_latency_spans: 32,
        rollup_rows: 24,
        net_row_delta: -8
      });

      const metrics = rollupMetrics(database);
      expect(metrics).toHaveLength(24);
      expectRollupMetricValueParity(metrics, spans);
      expect([...new Set(metrics.map((metric) => metric.dims.bucketStart))].sort()).toEqual([
        "2026-03-08T00:00:00.000Z",
        "2026-03-08T06:00:00.000Z",
        "2026-03-08T07:00:00.000Z"
      ]);
      expect([...new Set(metrics.map((metric) => metric.dims.bucketEnd))].sort()).toEqual([
        "2026-03-08T07:00:00.000Z",
        "2026-03-08T08:00:00.000Z",
        "2026-03-09T00:00:00.000Z"
      ]);
    },
    30_000
  );

  it("preserves JavaScript negative zero when a finite metric rounds to zero", () => {
    const spans = negativeZeroCohort();
    const expectedRollups = (["hour", "day"] as const)
      .flatMap((resolution) => buildBenchLatencyRollups(spans, resolution));
    for (const rollup of expectedRollups) {
      for (const value of [
        rollup.p50Ms,
        rollup.p95Ms,
        rollup.p99Ms,
        rollup.minMs,
        rollup.maxMs
      ]) {
        expect(Object.is(value, -0)).toBe(true);
      }
    }
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 17,
      rollup_rows: 16,
      net_row_delta: -1
    });
    const metrics = rollupMetrics(database);
    expectRollupMetricValueParity(metrics, spans);
    for (const metric of metrics.filter((candidate) =>
      /\.(?:p50|p95|p99|min|max)_ms$/u.test(candidate.metricKey)
    )) {
      expect(metric.valueBits).toBe("8000000000000000");
    }
  });

  it.each([
    ["NaN duration", { durationMs: Number.NaN }],
    ["positive-infinite duration", { durationMs: Number.POSITIVE_INFINITY }],
    ["negative-infinite duration", { durationMs: Number.NEGATIVE_INFINITY }],
    ["NaN sample rate", { sampleRate: Number.NaN }],
    ["positive-infinite sample rate", { sampleRate: Number.POSITIVE_INFINITY }],
    ["negative-infinite sample rate", { sampleRate: Number.NEGATIVE_INFINITY }]
  ] as const)("blocks a mixed cohort containing %s before any write or deletion", (_label, invalid) => {
    const spans = invalidMetricCohort(invalid);
    const expected = expectedPlan(spans);
    const allIds = spans.map((record) => record.id).sort();
    insertSpans(database, spans);

    const planned = sqlPlan(database);
    expectPlanParity(planned, expected);
    expect(planned).toMatchObject({
      eligible_rows: 0,
      blocked_rows: 24,
      error_sample_rows: 0,
      sub_cost_cohorts: 0,
      invalid_cohorts: 1,
      invalid_rows: 24,
      rollup_groups: 0,
      rollup_row_cost: 0,
      retired_row_count: 0,
      net_row_delta: 0
    });

    expect(sqlApply(database, planned.coverage_hash)).toMatchObject({
      bench_latency_spans: 0,
      rollup_rows: 0,
      error_sample_rows: 0,
      sub_cost_cohorts: 0,
      invalid_cohorts: 1,
      invalid_rows: 24,
      net_row_delta: 0
    });
    expect(remainingSpanIds(database)).toEqual(allIds);
    expect(rollupMetrics(database)).toEqual([]);
  });

  it.each([
    ["created_at", "created_at = created_at + interval '1 millisecond'"],
    ["tool metadata", "metadata = pg_catalog.jsonb_set(metadata, '{toolName}', '\"changed-tool\"'::jsonb, true)"],
    ["experiment metadata", "metadata = pg_catalog.jsonb_set(metadata, '{experimentId}', '\"changed-experiment\"'::jsonb, true)"]
  ] as const)("keeps the stronger coverage fence bound to %s", (_label, assignment) => {
    const spans = highCardinalityCohort();
    insertSpans(database, spans);
    const planned = sqlPlan(database);
    database.sql(`
      update public.bench_latency_spans
      set ${assignment}
      where id = ${sqlString(spans[0]!.id)}::uuid;
    `);

    expect(() => sqlApply(database, planned.coverage_hash))
      .toThrow(/bench compaction coverage changed after planning/i);
    expect(sqlPlan(database).coverage_hash).not.toBe(planned.coverage_hash);
    expect(remainingSpanIds(database)).toEqual(spans.map((record) => record.id).sort());
    expect(rollupMetrics(database)).toEqual([]);
  });

  it("refuses stale content hashes before writing rollups or deleting raw evidence", () => {
    const spans = highCardinalityCohort();
    insertSpans(database, spans);
    const planned = sqlPlan(database);
    database.sql(`
      update public.bench_latency_spans
      set duration_ms = duration_ms + 1
      where id = ${sqlString(spans[0]!.id)}::uuid;
    `);

    expect(() => sqlApply(database, planned.coverage_hash))
      .toThrow(/bench compaction coverage changed after planning/i);
    expect(sqlPlan(database).coverage_hash).not.toBe(planned.coverage_hash);
    expect(remainingSpanIds(database)).toEqual(spans.map((record) => record.id).sort());
    expect(rollupMetrics(database)).toEqual([]);
  });
});
