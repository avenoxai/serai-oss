import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { ChildProcess, ExecFileException, ExecFileOptionsWithStringEncoding, SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createExecutedDatabaseFixture, databaseFixtureExpectations, DATABASE_SCOPE, UnsupportedDatabaseFixtureQuery
} from "../../../src/system-eval/perf/collectors/database-fixture.js";
import {
  databaseExecutionSourceDigest, loadDatabaseFixtureReaders, collectExecutedDatabaseMetrics,
  DATABASE_DAO_INPUTS, DATABASE_EXECUTION_METRICS, type DatabaseFixtureReaders, type DatabaseExecutionEvidence
} from "../../../src/system-eval/perf/collectors/database-execution.js";
import {
  collectExecutedDatabaseMetricsBounded, collectExecutedDatabaseMetricsSync, DATABASE_EXECUTION_TIMEOUT_MS
} from "../../../src/system-eval/perf/collectors/database-execution-sync.js";
import {
  measureDatabaseExecution, databaseExecutionContract, validateDatabaseExecutionObservation
} from "../../../src/system-measure/database.js";
import { metric, type MeasureProbe } from "../../../src/system-measure/report.js";

const root = fileURLToPath(new URL("../../../../..", import.meta.url));

/** Keep the real worker and its output; control only when the process deadline is armed.
 * spawnSync cannot observe stdout in this test process, so a tiny bridge observes it instead.
 * Both adapters kill the worker after its complete report, regardless of import/SQL startup cost.
 * The production supervisors still parse, validate and retain (or discard) the actual killed output.
 */
function deadlineAfterReport(directory: string) {
  const spawnSync = childProcess.spawnSync;
  const execFile = childProcess.execFile;
  const bridge = join(directory, "report-deadline.mjs");
  writeFileSync(bridge, `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, process.argv.slice(3), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", reported = false, timer;
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (!reported && stdout.includes("\\n")) {
        reported = true;
        timer = setTimeout(() => child.kill("SIGKILL"), Number(process.argv[2]));
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => { throw error; });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      process.stdout.write(JSON.stringify({ stdout, stderr, status, signal, reported }));
    });
  `);
  const terminations: Array<{ reported: boolean; signal: string | null }> = [];
  const children = new Set<ChildProcess>();
  const sync = vi.spyOn(childProcess, "spawnSync").mockImplementation(((command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
    const result = spawnSync(command, [bridge, String(options.timeout), ...args], {
      ...options, timeout: DATABASE_EXECUTION_TIMEOUT_MS
    });
    if (result.error || result.status !== 0) return result;
    const ended = JSON.parse(result.stdout) as { stdout: string; stderr: string; signal: NodeJS.Signals | null; reported: boolean };
    terminations.push({ reported: ended.reported, signal: ended.signal });
    return { ...result, stdout: ended.stdout, stderr: ended.stderr, status: null, signal: ended.signal,
      error: Object.assign(new Error("Controlled deadline after worker report"), { code: "ETIMEDOUT" }) };
  }) as typeof childProcess.spawnSync);
  const async = vi.spyOn(childProcess, "execFile").mockImplementation(((command: string, args: string[], options: ExecFileOptionsWithStringEncoding,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void) => {
    let stdout = "", reported = false, timer: ReturnType<typeof setTimeout> | undefined;
    const child = execFile(command, args, { ...options, timeout: DATABASE_EXECUTION_TIMEOUT_MS }, (error, output, stderr) => {
      clearTimeout(timer);
      children.delete(child);
      terminations.push({ reported, signal: child.signalCode });
      callback(error, output, stderr);
    });
    children.add(child);
    child.stdout!.on("data", chunk => {
      stdout += chunk;
      if (!reported && stdout.includes("\n")) {
        reported = true;
        timer = setTimeout(() => child.kill("SIGKILL"), options.timeout);
      }
    });
    return child;
  }) as typeof childProcess.execFile);
  // Built-in named ESM exports follow their mutable default object only on explicit sync.
  syncBuiltinESMExports();
  return {
    terminations,
    restore: () => {
      sync.mockRestore();
      async.mockRestore();
      syncBuiltinESMExports();
      for (const child of children) child.kill("SIGKILL");
    }
  };
}

describe("executed DAO work against disposable PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof createExecutedDatabaseFixture>>;
  let readers: DatabaseFixtureReaders;
  beforeAll(async () => {
    readers = await loadDatabaseFixtureReaders(root);
    fixture = await createExecutedDatabaseFixture();
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  it("keeps execution counts unchanged behind a helper and counts added real executions", async () => {
    const direct = await fixture.measure("direct", client => readers.buildActorIndex(client, DATABASE_SCOPE.workspaceId));
    const helper = (client: typeof fixture.client) => readers.buildActorIndex(client, DATABASE_SCOPE.workspaceId);
    const wrapped = await fixture.measure("wrapped", helper);
    const added = await fixture.measure("added", async client => { await helper(client); return helper(client); });
    expect(direct.result.size).toBe(databaseFixtureExpectations().actors);
    expect(wrapped.result).toEqual(direct.result);
    expect(wrapped.observation.sqlExecutions).toBe(1);
    expect(wrapped.observation.queries.map(query => query.sqlDigest)).toEqual(direct.observation.queries.map(query => query.sqlDigest));
    expect(added.observation.sqlExecutions).toBe(2);
    expect(added.observation.returnedRows).toBe(direct.observation.returnedRows * 2);
    expect(added.observation.jsonBytes).toBe(direct.observation.jsonBytes * 2);
  });

  it("measures real scoped totals and serial approval requests separately from parallel panel requests", async () => {
    const actors = await fixture.measure("actors", client => readers.buildActorIndex(client, DATABASE_SCOPE.workspaceId));
    const project = await fixture.measure("project", client =>
      readers.fetchApprovalQueue(client, DATABASE_SCOPE.workspaceId, DATABASE_SCOPE.projectId, actors.result));
    const workspace = await fixture.measure("workspace", client =>
      readers.fetchApprovalQueue(client, DATABASE_SCOPE.workspaceId, undefined, actors.result));
    const parallel = await fixture.measure("parallel", client =>
      readers.fetchQueuePanels(client, DATABASE_SCOPE.workspaceId, DATABASE_SCOPE.projectId, actors.result));
    expect(project.result.pendingCount).toBe(databaseFixtureExpectations(DATABASE_SCOPE.projectId).pendingTotal);
    expect(workspace.result.pendingCount).toBe(databaseFixtureExpectations().pendingTotal);
    expect(project.result.pendingCount).toBeLessThan(workspace.result.pendingCount);
    expect(project.result.rows.map(row => row.id)).toEqual(databaseFixtureExpectations(DATABASE_SCOPE.projectId).approvalIds);
    expect(project.observation.sqlExecutions).toBe(2);
    expect(project.observation.peakRequestedConcurrency).toBe(1);
    expect(project.observation.queries[0]).toMatchObject({ method: "HEAD", rows: 0, jsonBytes: 0, responseBody: null });
    expect(parallel.observation).toMatchObject({ sqlExecutions: 3, returnedRows: 7, peakRequestedConcurrency: 2, peakEngineConcurrency: 1 });
    expect(parallel.observation.queries.every(query => query.sqlEndMs >= query.sqlStartMs && query.requestEndMs >= query.sqlEndMs)).toBe(true);
  });

  it("counts actual returned UTF-8 JSON bytes and requested projections, not source length or table size", async () => {
    const select = (columns: string) => fixture.measure(columns, async client => {
      const result = await client.from("approval_requests").select(columns)
        .eq("workspace_id", DATABASE_SCOPE.workspaceId).eq("status", "pending").limit(2);
      if (result.error) throw result.error;
      return result.data;
    });
    const narrow = await select("id");
    const wide = await select("id,reason");
    expect(narrow.observation.sqlExecutions).toBe(wide.observation.sqlExecutions);
    expect(narrow.observation.returnedRows).toBe(2);
    expect(wide.observation.returnedRows).toBe(2);
    const body = wide.observation.queries[0]!.responseBody!;
    expect(wide.observation.jsonBytes).toBe(Buffer.byteLength(body));
    expect(wide.observation.jsonBytes).toBeGreaterThan(body.length);
    expect(wide.observation.jsonBytes).toBeGreaterThan(narrow.observation.jsonBytes);
  });

  it("fails closed on unsupported read shapes, mutations, and a path that never queries", async () => {
    await expect(fixture.measure("unsupported", async client => client.from("approval_requests").select("*")))
      .rejects.toBeInstanceOf(UnsupportedDatabaseFixtureQuery);
    await expect(fixture.measure("mutation", async client => client.from("approval_requests").insert({ id: "no-write" })))
      .rejects.toBeInstanceOf(UnsupportedDatabaseFixtureQuery);
    await expect(fixture.measure("rpc", async client => client.rpc("context_bundle_tile_summary", {})))
      .rejects.toBeInstanceOf(UnsupportedDatabaseFixtureQuery);
    await expect(fixture.measure("nothing", async () => [])).rejects.toThrow("without executing");
  });

  it("does not schedule retry backoff for a terminal fixture rejection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      const rejected = expect(fixture.measure("terminal-rejection", async client =>
        client.from("approval_requests").select("*"))).rejects.toBeInstanceOf(UnsupportedDatabaseFixtureQuery);
      await vi.runAllTimersAsync();
      await rejected;
      expect(timers).not.toHaveBeenCalled();
    } finally {
      timers.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps unrelated reader errors ahead of an unsupported request", async () => {
    const failure = new Error("reader failed after supported SQL");
    await expect(fixture.measure("mixed-failure", async client => {
      await client.from("approval_requests").select("*");
      await readers.buildActorIndex(client, DATABASE_SCOPE.workspaceId);
      throw failure;
    })).rejects.toBe(failure);
  });

  it("keeps a genuine transport failure ahead of an unsupported query wrapper", async () => {
    await expect(fixture.measure("mixed-transport-failure", async client => {
      const unsupported = await client.from("approval_requests").select("*");
      await Promise.all(Array.from({ length: 65 }, () => client.from("approval_requests").select("id").limit(1)));
      throw new Error(`receipt ledger: ${unsupported.error!.message}`);
    })).rejects.toThrow("Database fixture request budget exceeded");
  });
});

describe("executed database evidence admission", () => {
  let probe: MeasureProbe;
  beforeAll(async () => { probe = await measureDatabaseExecution(root); }, 30_000);

  it("preserves an executed DAO projection failure through both supervised entry points", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-database-failing-reader-"));
    try {
      writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
      symlinkSync(join(root, "node_modules"), join(directory, "node_modules"));
      for (const file of DATABASE_DAO_INPUTS) {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        copyFileSync(join(root, file), join(directory, file));
      }
      const reader = join(directory, "apps/web/lib/dao/control-plane-overview-reads.ts");
      const original = readFileSync(reader, "utf8");
      expect(original).toContain(".limit(4)");
      // Real SQL now returns too few rows; this is an observed failure, not missing execution.
      writeFileSync(reader, original.replace(".limit(4)", ".limit(1)"));
      const sync = collectExecutedDatabaseMetricsSync(directory);
      expect(sync.evidence.status).toBe("failed");
      expect(sync.execution.paths.find(path => path.id === "receipts.project"))
        .toMatchObject({ status: "FAIL", checks: { exactTotal: true, orderedProjection: false }, observation: { returnedRows: 1 } });
      const async = await measureDatabaseExecution(directory);
      expect(async.status).toBe("FAIL");
      expect(validateDatabaseExecutionObservation(async, { expectedDatabaseSourceDigest: databaseExecutionSourceDigest(directory) })).toEqual([]);
      expect(async.metrics.find(item => item.id === "receipts.project.returned_rows")?.value).toBe(1);

      // A complete FAIL report remains authoritative if unrelated module work keeps
      // the worker alive until its supervisor terminates it.
      writeFileSync(reader, `${readFileSync(reader, "utf8")}\nsetInterval(() => {}, 60_000);\n`);
      const deadline = deadlineAfterReport(directory);
      try {
        const timedOutSync = collectExecutedDatabaseMetricsSync(directory, 1);
        const timedOutAsync = await collectExecutedDatabaseMetricsBounded(directory, 1);
        expect(deadline.terminations).toEqual([
          { reported: true, signal: "SIGKILL" },
          { reported: true, signal: "SIGKILL" }
        ]);
        for (const retained of [timedOutSync, timedOutAsync]) {
          expect(retained.evidence).toMatchObject({ status: "failed", reason: expect.stringContaining("terminated after reporting failure") });
          expect(retained.execution.paths.find(path => path.id === "receipts.project"))
            .toMatchObject({ status: "FAIL", observation: { returnedRows: 1 } });
        }
      } finally { deadline.restore(); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 75_000);

  it("preserves unsupported queries wrapped by real readers through both supervised entry points", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-database-unsupported-reader-"));
    try {
      writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
      symlinkSync(join(root, "node_modules"), join(directory, "node_modules"));
      for (const file of DATABASE_DAO_INPUTS) {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        copyFileSync(join(root, file), join(directory, file));
      }
      const reader = join(directory, "apps/web/lib/dao/control-plane-overview-reads.ts");
      const original = readFileSync(reader, "utf8");
      const selection = '"id, actor_id, tool_name, scope, status, receipt_hash, input_hash, started_at"';
      expect(original).toContain(selection);
      // The unchanged production DAO wraps the adapter rejection in `receipt ledger`.
      writeFileSync(reader, original.replace(selection, '"*"'));
      const expectedPaths = ["receipts.project", "receipts.workspace", "queues.project"];
      const sync = collectExecutedDatabaseMetricsSync(directory);
      const async = await measureDatabaseExecution(directory);
      expect(sync.evidence.status).toBe("skipped");
      expect(async.status).toBe("UNAVAILABLE");
      for (const execution of [sync.execution, async.evidence.execution as DatabaseExecutionEvidence]) {
        expect(execution.paths.filter(path => expectedPaths.includes(path.id))).toEqual(expectedPaths.map(id => ({
          id, status: "UNAVAILABLE", reason: "unsupported-fixture-query"
        })));
        expect(execution.paths.filter(path => !expectedPaths.includes(path.id)).every(path => path.status === "PASS")).toBe(true);
      }
      expect(validateDatabaseExecutionObservation(async, { expectedDatabaseSourceDigest: databaseExecutionSourceDigest(directory) })).toEqual([]);
      expect(async.metrics.some(item => item.id.startsWith("receipts."))).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 75_000);

  it("admits every real path and recomputes the declared contract from raw queries and DAO projections", () => {
    expect(probe.status).toBe("PASS");
    expect(validateDatabaseExecutionObservation(probe, { expectedDatabaseSourceDigest: databaseExecutionSourceDigest(root) })).toEqual([]);
    expect(probe.metrics.map(({ value, ...descriptor }) => { void value; return descriptor; }))
      .toEqual(databaseExecutionContract().metrics);
    const execution = probe.evidence.execution as DatabaseExecutionEvidence;
    expect(execution.paths.every(path => Object.values(path.checks ?? {}).every(Boolean))).toBe(true);
    expect(execution.sourceDigest).toBe(execution.sourceDigestAfter);
    expect(execution.engine.version).toContain("PGlite 0.5.8");
    expect(execution.limits.some(limit => limit.includes("PostgREST service"))).toBe(true);
  });

  it("refuses invented query totals, byte totals, overlap, output projections, and selective omission", () => {
    const change = (edit: (copy: MeasureProbe, evidence: DatabaseExecutionEvidence) => void) => {
      const copy = structuredClone(probe);
      edit(copy, copy.evidence.execution as DatabaseExecutionEvidence);
      expect(validateDatabaseExecutionObservation(copy).length).toBeGreaterThan(0);
    };
    change((copy, evidence) => {
      evidence.paths[0]!.observation!.sqlExecutions = 0;
      copy.metrics.find(item => item.id === "actor-index.query_count")!.value = 0;
    });
    change((_copy, evidence) => { evidence.paths[0]!.observation!.queries[0]!.jsonBytes = 0; });
    change((_copy, evidence) => { evidence.paths.at(-1)!.observation!.peakRequestedConcurrency = 1; });
    change((_copy, evidence) => { evidence.paths[1]!.projection!.receipts!.rows = []; });
    change((copy, evidence) => {
      evidence.paths.pop();
      copy.metrics = copy.metrics.filter(item => !item.id.startsWith("queues.project."));
    });
    change((_copy, evidence) => { evidence.sourceDigestAfter = "0".repeat(64); });
    expect(validateDatabaseExecutionObservation(probe, { expectedDatabaseSourceDigest: "0".repeat(64) }))
      .toContain("DATABASE_CURRENT_SOURCE_MISMATCH");
  });

  it("keeps non-projection execution failures visible even when the measured rows are correct", () => {
    const copy = structuredClone(probe);
    const execution = copy.evidence.execution as DatabaseExecutionEvidence;
    execution.paths[0]!.status = "FAIL";
    execution.paths[0]!.reason = "fixture-cleanup-failed";
    copy.status = "FAIL";
    expect(validateDatabaseExecutionObservation(copy)).toEqual([]);
  });

  it("rejects resealed omission of the response rows or count that support the claimed DAO result", () => {
    const replaceMetrics = (copy: MeasureProbe) => {
      const evidence = copy.evidence.execution as DatabaseExecutionEvidence;
      copy.metrics = evidence.paths.flatMap(path => DATABASE_EXECUTION_METRICS.map(([id, field, unit, direction]) =>
        metric(path.id + "." + id, path.observation![field], unit, direction, 1)));
    };
    const erased = structuredClone(probe);
    const actor = (erased.evidence.execution as DatabaseExecutionEvidence).paths[0]!.observation!;
    actor.queries[0]!.responseBody = "[]";
    actor.queries[0]!.rows = actor.returnedRows = 0;
    actor.queries[0]!.jsonBytes = actor.jsonBytes = 2;
    replaceMetrics(erased);
    expect(validateDatabaseExecutionObservation(erased)).toEqual(["DATABASE_RESPONSE_SUPPORT_MISMATCH"]);

    const omitted = structuredClone(probe);
    const approval = (omitted.evidence.execution as DatabaseExecutionEvidence).paths.find(path => path.id === "approvals.project")!.observation!;
    approval.queries = approval.queries.filter(query => query.method !== "HEAD");
    approval.requests = approval.sqlExecutions = approval.queries.length;
    approval.sqlMs = approval.queries.reduce((sum, query) => sum + query.sqlMs, 0);
    approval.queueMs = approval.queries.reduce((sum, query) => sum + query.queueMs, 0);
    replaceMetrics(omitted);
    expect(validateDatabaseExecutionObservation(omitted)).toEqual(["DATABASE_RESPONSE_SUPPORT_MISMATCH"]);
  });

  it("admits a real combined page/count request without freezing the current number of queries", async () => {
    const fixture = await createExecutedDatabaseFixture();
    try {
      const measured = await fixture.measure("approvals.project", async client => {
        const result = await client.from("approval_requests")
          .select("id, workspace_id, project_id, actor_id, tool_name, risk, status, reason, decision_note, requested_at", { count: "exact" })
          .eq("workspace_id", DATABASE_SCOPE.workspaceId).eq("status", "pending")
          .or(`scope.eq.global,project_id.eq.${DATABASE_SCOPE.projectId}`)
          .order("requested_at", { ascending: false, nullsFirst: false }).limit(3);
        if (result.error) throw result.error;
        return result;
      });
      expect(measured.result.count).toBe(databaseFixtureExpectations(DATABASE_SCOPE.projectId).pendingTotal);
      expect(measured.observation).toMatchObject({ sqlExecutions: 1, returnedRows: 3 });
      const copy = structuredClone(probe);
      const evidence = copy.evidence.execution as DatabaseExecutionEvidence;
      const path = evidence.paths.find(row => row.id === "approvals.project")!;
      path.observation = measured.observation;
      copy.metrics = copy.metrics.filter(item => !item.id.startsWith(path.id + "."));
      copy.metrics.push(...DATABASE_EXECUTION_METRICS.map(([id, field, unit, direction]) =>
        metric(path.id + "." + id, measured.observation[field], unit, direction, 1)));
      expect(validateDatabaseExecutionObservation(copy)).toEqual([]);
    } finally { await fixture.close(); }
  }, 30_000);

  it("reports missing/unsafe source as unavailable without substituting structural or zero values", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-database-source-"));
    try {
      const missing = await collectExecutedDatabaseMetrics(directory);
      expect(missing.evidence.status).toBe("skipped");
      expect(missing.metrics).toEqual({});
      expect(missing.execution.paths.every(path => path.status === "UNAVAILABLE")).toBe(true);
      mkdirSync(join(directory, "apps/web/lib/dao"), { recursive: true });
      for (const file of ["control-plane-overview.ts", "control-plane-overview-reads.ts"]) {
        writeFileSync(join(directory, "apps/web/lib/dao", file), "// local source fixture\n");
      }
      symlinkSync(join(root, "apps/web/lib/dao/scope-kit.ts"), join(directory, "apps/web/lib/dao/scope-kit.ts"));
      writeFileSync(join(directory, "apps/web/lib/scope-refs.ts"), "// local source fixture\n");
      expect(() => databaseExecutionSourceDigest(directory)).toThrow("missing, changed or unsafe");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
