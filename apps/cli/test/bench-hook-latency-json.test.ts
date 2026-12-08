import { execFile } from "node:child_process";
import { setImmediate, clearImmediate } from "node:timers";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSearchableRecords, persistMirrorSnapshot, redactDiagnosticsValue, type HubDataset } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";

// bench-hook-latency.mjs --json contract. The script's human run is console-only and
// gated behind SERAI_RUN_PERF; --json adds a machine-readable mode so the system-eval
// measure step can ingest REAL hook latency (cli_hook_warm_p50 / cli_hook_hotpath_p50)
// instead of a frozen Phase-0 estimate. The shape it emits is consumed by
// system-eval's mapHookLatencyReport (packages/bench) — see the sibling assertion in
// packages/bench/test/system-eval/measurements-map.test.ts for the mapping half.
//
// Two layers: a structural guard (always runs) pins the --json contract from source so
// a refactor that drops the emit trips CI regardless of machine; the spawn layer (build-
// gated, skippable) proves the real script emits valid, mapper-shaped JSON on stdout.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(cliRoot, "scripts", "bench-hook-latency.mjs");
const distHubHook = join(cliRoot, "dist", "hub-hook.js");
const distBuilt = existsSync(distHubHook);

// A single production-shaped run can outlive Vitest's 60s worker RPC deadline on
// shared CI hardware. Keep the real benchmark and its child watchdog, but let the
// worker process progress acknowledgements while the child does all the heavy work.
function runBenchmark(args: string[], timeout: number, maxBuffer = 1024 * 1024): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(process.execPath, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") rejectRun(error);
      else resolveRun({ status: error && typeof error.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

describe("bench-hook-latency --json (structural contract)", () => {
  it("emits the two mapper-read fields (warm.p50, hotPath.p50) on stdout in --json mode", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(script, "utf8");
    // --json must route human output to stderr and print one JSON object to stdout.
    expect(source).toContain("process.stdout.write(`${JSON.stringify(report)}\\n`)");
    // The object must carry the fields the system-eval mapper reads.
    expect(source).toContain('scenario: "cli.hook-latency"');
    expect(source).toContain("codeVersion: resolveCodeVersion()");
    expect(source).toContain("warm: { p50: aPrompt.p50");
    expect(source).toContain("hotPath: { p50: hpDemo.p50");
    expect(source).toContain("hotPathBreakdown: {");
    expect(source).toContain("context: { p50: hpBreakdown.context.p50");
    // Extra diagnostics are allowed, but keep the live-daemon registry probe visible.
    expect(source).toContain("syncRegistry: {");
    expect(source).toContain("fresh: { p50: syncRegistry.fresh.p50");
    expect(source).toContain("freshness,");
    expect(source).toContain('expectedMode: bundleFresh ? "bundle" : distFresh ? "dist" : "source"');
  });
});

describe.skipIf(!!process.env.SERAI_SKIP_PERF || !distBuilt)("bench-hook-latency --json (emit)", () => {
  it("prints one pure JSON object shaped for system-eval's hook-latency mapper", async () => {
    // Regression: a synchronous child finishes all assertions yet strands worker IPC.
    let advanced = false;
    const checkpoint = setImmediate(() => { advanced = true; });
    let res: Awaited<ReturnType<typeof runBenchmark>>;
    try {
      res = await runBenchmark([script, "--json", "--iters", "2", "--warmup", "1"], 180_000);
    } finally {
      clearImmediate(checkpoint);
    }
    expect(advanced, "worker I/O must advance while the benchmark child runs").toBe(true);
    expect(res.status).toBe(0);
    // stdout is PURE json — the human log goes to stderr in --json mode.
    const report = JSON.parse(res.stdout.trim()) as {
      scenario: string;
      codeVersion: string;
      freshness: { expectedMode: string; bundleFresh: boolean; distFresh: boolean };
      warm: { p50: number };
      hotPath: { p50: number };
      hotPathBreakdown: {
        construct: { p50: number };
        context: { p50: number };
        append: { p50: number };
        total: { p50: number };
      };
      syncRegistry: { fresh: { p50: number }; rewrite: { p50: number } };
      zeroNetwork: boolean;
      error: string | null;
    };
    expect(report.scenario).toBe("cli.hook-latency");
    expect(typeof report.codeVersion).toBe("string");
    expect(report.codeVersion.length).toBeGreaterThan(0);
    expect(["bundle", "dist", "source"]).toContain(report.freshness.expectedMode);
    expect(typeof report.freshness.bundleFresh).toBe("boolean");
    expect(typeof report.freshness.distFresh).toBe("boolean");
    expect(typeof report.warm.p50).toBe("number");
    expect(report.warm.p50).toBeGreaterThan(0);
    expect(typeof report.hotPath.p50).toBe("number");
    expect(report.hotPath.p50).toBeGreaterThan(0);
    expect(typeof report.hotPathBreakdown.construct.p50).toBe("number");
    expect(report.hotPathBreakdown.construct.p50).toBeGreaterThanOrEqual(0);
    expect(typeof report.hotPathBreakdown.context.p50).toBe("number");
    expect(report.hotPathBreakdown.context.p50).toBeGreaterThanOrEqual(0);
    expect(typeof report.hotPathBreakdown.append.p50).toBe("number");
    expect(report.hotPathBreakdown.append.p50).toBeGreaterThanOrEqual(0);
    expect(typeof report.hotPathBreakdown.total.p50).toBe("number");
    expect(report.hotPathBreakdown.total.p50).toBeGreaterThan(0);
    expect(typeof report.syncRegistry.fresh.p50).toBe("number");
    expect(report.syncRegistry.fresh.p50).toBeGreaterThanOrEqual(0);
    expect(typeof report.syncRegistry.rewrite.p50).toBe("number");
    expect(report.syncRegistry.rewrite.p50).toBeGreaterThan(0);
    // Zero-network local-first proof must hold (no Supabase env in the harness).
    expect(report.zeroNetwork).toBe(true);
    expect(report.error).toBeNull();
  }, 180_000);
});

// Daemon-lifecycle contract for the perf harness (regression: two sync daemons stranded
// 2026-07-30 -> 2026-08-03). This script exports a throwaway HOME into the real hook binary
// and deletes it on exit, so anything it spawns outlives its own home. Source-shaped on
// purpose: the script's measurement run is gated behind SERAI_RUN_PERF and spawns the hook
// dozens of times, so asserting the behavior live is not viable in the suite — but these two
// lines are exactly what failed, and silently losing either one recreates the orphan.
describe("bench-hook-latency daemon lifecycle contract", () => {
  const source = readFileSync(script, "utf8");

  it("disables sync-daemon supervision in the benched hook environment", () => {
    expect(source).toMatch(/SERAI_SYNC_DAEMON:\s*"0"/);
  });

  it("reaps processes holding a temp root BEFORE unlinking it", () => {
    const reapAt = source.indexOf("reapProcessesHoldingRoot(d)");
    const rmAt = source.indexOf("rmSync(d, { recursive: true, force: true })", reapAt);
    expect(reapAt).toBeGreaterThan(-1);
    expect(rmAt).toBeGreaterThan(reapAt);
  });

  it("matches on the command line rather than a pidfile", () => {
    // The orphans wedged before writing a pidfile, which is why the pidfile-shaped reaper in
    // handlers/bench.ts could not see them. A pidfile-based reap here would repeat that miss.
    expect(source).toMatch(/ps",\s*\["-axo",\s*"pid=,command="\]/);
  });
});

// --fixture production (C-OPT-hookbench-prodshape). The default fixture is the 119 KB demo mirror,
// which cannot show a hook optimization at the size hooks really run at. The opt-in fixture is
// synthetic and seeded: these cases pin that it is reproducible byte for byte, that it has the
// shape the measurements are quoted against, and that the default report cannot grow by accident.
// Structural on purpose (no hook spawn, no time budget): the numbers themselves are noise under
// fleet load, the fixture is not.
interface ProductionShapeSummary {
  records: number;
  observations: number;
  distinctSummaries: number;
  embeddedObservations: number;
  observationSessions: number;
  sessions: number;
  receipts: number;
  hookEvents: number;
  searchableReceiptsAndChats: number;
  approvals: number;
}
interface BenchModule {
  PRODUCTION_SHAPE_DEFAULT_SEED: number;
  PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES: number;
  productionShapeDataset(seed?: number): HubDataset;
  productionShapeSummary(dataset: HubDataset): ProductionShapeSummary;
}
const loadBench = async (): Promise<BenchModule> => (await import(pathToFileURL(script).href)) as BenchModule;
const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

describe("bench-hook-latency productionShapeDataset (structural, no spawn)", () => {
  const tmpDirs: string[] = [];
  // Share only an immutable digest from the independently verified seed-7 build.
  // Every dataset is still fresh; implicit/explicit default builds remain independent.
  let verifiedSeedSevenHash: string | undefined;
  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("importing the script measures nothing and exposes the fixture builder", async () => {
    const bench = await loadBench();
    expect(typeof bench.productionShapeDataset).toBe("function");
    expect(typeof bench.productionShapeSummary).toBe("function");
    expect(bench.PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES).toBe(40 * 1024 * 1024);
  });

  it("builds identical bytes for the same seed, whatever the clock says", async () => {
    const bench = await loadBench();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-04T00:00:00.000Z"));
    const first = sha256(JSON.stringify(bench.productionShapeDataset(7)));
    vi.setSystemTime(new Date("2027-03-01T09:30:00.000Z"));
    const second = sha256(JSON.stringify(bench.productionShapeDataset(7)));
    expect(second).toBe(first);
    verifiedSeedSevenHash = first;
  });

  it("builds different content for a different seed, and uses the default seed when none is given", async () => {
    const bench = await loadBench();
    const seeded = verifiedSeedSevenHash ?? sha256(JSON.stringify(bench.productionShapeDataset(7)));
    const other = sha256(JSON.stringify(bench.productionShapeDataset(8)));
    expect(other).not.toBe(seeded);
    const implicit = sha256(JSON.stringify(bench.productionShapeDataset()));
    const explicit = sha256(JSON.stringify(bench.productionShapeDataset(bench.PRODUCTION_SHAPE_DEFAULT_SEED)));
    expect(implicit).toBe(explicit);
  });

  it("meets the production shape floors", async () => {
    const bench = await loadBench();
    const dataset = bench.productionShapeDataset();
    const summary = bench.productionShapeSummary(dataset);
    expect(summary.observations).toBeGreaterThanOrEqual(1_800);
    expect(summary.distinctSummaries).toBeGreaterThanOrEqual(900);
    expect(summary.distinctSummaries).toBeLessThan(summary.observations);
    // A stored vector on a few rows only: every other observation has to be embedded by the hook.
    expect(summary.embeddedObservations).toBeGreaterThan(0);
    expect(summary.embeddedObservations / summary.observations).toBeLessThanOrEqual(0.02);
    expect(summary.observationSessions).toBeGreaterThanOrEqual(250);
    expect(summary.searchableReceiptsAndChats).toBeGreaterThanOrEqual(7_000);
    expect(summary.approvals).toBeGreaterThanOrEqual(45);
    expect(summary.approvals).toBeLessThanOrEqual(60);
  });

  it("counts receipts and chats the way the hook's own retrieval indexes them", async () => {
    const bench = await loadBench();
    const dataset = bench.productionShapeDataset();
    const summary = bench.productionShapeSummary(dataset);
    const records = buildSearchableRecords(dataset, { ...SCOPE, actorId: "agent_claude_code", surface: "claude-code" });
    const receipts = records.filter((record) => record.id.startsWith("retr_receipt_"));
    const chats = records.filter((record) => record.sourceKind === "chats");
    expect(receipts.length + chats.length).toBeGreaterThanOrEqual(7_000);
    expect(receipts.length).toBe(summary.receipts);
    expect(chats.length).toBe(summary.hookEvents);
    // "About 1 KB" of searchable text per record, as an average over the synthetic rows.
    const synthetic = [...receipts, ...chats].filter((record) => record.sourceId.startsWith("ps_"));
    const meanChars = synthetic.reduce((sum, record) => sum + record.content.length, 0) / synthetic.length;
    expect(meanChars).toBeGreaterThanOrEqual(700);
    expect(meanChars).toBeLessThanOrEqual(1_600);
  });

  it("carries no credential-shaped text: the diagnostics scrubber leaves the synthetic rows untouched", async () => {
    const bench = await loadBench();
    const dataset = bench.productionShapeDataset();
    const synthetic = {
      observations: dataset.skillForgeObservations.filter((row) => row.id.startsWith("ps_")).slice(0, 40)
        // The scrubber also bounds arrays at 80 entries; that is truncation, not a credential hit,
        // so the vector is dropped, the receipt-id fan-out is sampled and rows are scrubbed one by one.
        .map(({ embedding: _vector, ...row }) => ({ ...row, sourceReceiptIds: row.sourceReceiptIds.slice(0, 40) })),
      receipts: dataset.receipts.filter((row) => row.id.startsWith("ps_")).slice(0, 200),
      hookEvents: dataset.hookEvents.filter((row) => row.id.startsWith("ps_")).slice(0, 200),
      approvals: dataset.approvals.filter((row) => row.id.startsWith("ps_"))
    };
    expect(synthetic.observations.length).toBe(40);
    expect(synthetic.observations.every((row) => row.sourceReceiptIds.length === 40)).toBe(true);
    for (const [kind, rows] of Object.entries(synthetic)) {
      expect(rows.length, kind).toBeGreaterThan(0);
      expect(rows.map((row) => redactDiagnosticsValue(row)), kind).toEqual(rows);
    }
  });

  it("writes a snapshot of at least 40 MB through the real mirror writer, identical for the same seed", async () => {
    const bench = await loadBench();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-04T00:00:00.000Z"));
    const write = (): { bytes: number; hash: string } => {
      const dir = mkdtempSync(join(tmpdir(), "serai-bench-shape-test-"));
      tmpDirs.push(dir);
      const cache = join(dir, "cache");
      persistMirrorSnapshot(cache, bench.productionShapeDataset(), SCOPE);
      const file = join(cache, "snapshot.json");
      return { bytes: statSync(file).size, hash: sha256(readFileSync(file)) };
    };
    const first = write();
    const second = write();
    expect(first.bytes).toBeGreaterThanOrEqual(bench.PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES);
    expect(second.hash).toBe(first.hash);
  }, 120_000);
});

describe("bench-hook-latency --fixture (source contract)", () => {
  const source = readFileSync(script, "utf8");

  it("defaults to the demo fixture and attaches productionShape only on request", () => {
    expect(source).toContain('if (i < 0) return "demo";');
    expect(source).toContain('const productionShape = fixture === "production" ?');
    expect(source).toContain("if (productionShape) report.productionShape = productionShape;");
    // The report literal itself must not name the key: a default run stays byte-compatible.
    const literal = source.slice(source.indexOf("const report = {"), source.indexOf("if (productionShape) report.productionShape"));
    expect(literal).toContain("warm: { p50: aPrompt.p50");
    expect(literal).not.toContain("productionShape");
  });

  it("keeps the accounted hooks offline: env allowlist, no env file, no sync daemon", () => {
    const start = source.indexOf("function accountedHookEnv(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain('SERAI_ENV_FILE: "/dev/null"');
    expect(body).toContain('SERAI_SYNC_DAEMON: "0"');
    // An ambient store credential must not reach hook-start, which boots the full runtime.
    expect(body).not.toContain("...process.env");
  });

  it("reports only CPU and RSS numbers from the child, never its arguments or environment", () => {
    const start = source.indexOf("const RESOURCE_PRELOAD_SOURCE = [");
    const preload = source.slice(start, source.indexOf('].join("\\n");', start));
    expect(start).toBeGreaterThan(-1);
    expect(preload).toContain("process.resourceUsage()");
    expect(preload).not.toMatch(/argv|process\.env|execArgv|title/);
  });

  it("no longer quotes the stale ~0.13ms freshness-walk figure as current", () => {
    expect(source).not.toMatch(/measured ~0\.13ms/);
    expect(source).not.toContain("freshness check (~0.13ms)");
  });
});

describe.skipIf(!!process.env.SERAI_SKIP_PERF || !distBuilt)("bench-hook-latency --fixture (emit)", () => {
  it("rejects an unknown fixture with exit 2 and no JSON on stdout", async () => {
    const res = await runBenchmark([script, "--json", "--fixture", "staging"], 60_000);
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).toMatch(/--fixture expects one of demo\|production, got "staging"/);
  }, 60_000);

  it("adds productionShape with wall, CPU and RSS for the five hook events", async () => {
    const res = await runBenchmark([script, "--json", "--iters", "1", "--warmup", "1", "--fixture", "production"], 540_000, 16 * 1024 * 1024);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout.trim()) as {
      scenario: string;
      warm: { p50: number };
      hotPath: { p50: number };
      productionShape: {
        seed: number;
        fixture: { snapshotBytes: number; snapshotBytesAfter: number; pendingOutbox: number; observations: number };
        events: Record<string, { wallP50Ms: number; cpuP50Ms: number; maxRssP50Kb: number; error: string | null }>;
        demoEvents: Record<string, { wallP50Ms: number; cpuP50Ms: number; maxRssP50Kb: number; error: string | null }>;
      };
    };
    // The default series are still there, under the same keys.
    expect(report.scenario).toBe("cli.hook-latency");
    expect(report.warm.p50).toBeGreaterThan(0);
    expect(report.hotPath.p50).toBeGreaterThan(0);
    const shape = report.productionShape;
    expect(shape.fixture.snapshotBytes).toBeGreaterThanOrEqual(40 * 1024 * 1024);
    expect(shape.fixture.snapshotBytesAfter).toBeGreaterThanOrEqual(40 * 1024 * 1024);
    expect(shape.fixture.pendingOutbox).toBeGreaterThanOrEqual(1_800);
    const events = ["hook-start", "hook-prompt", "hook-pretool", "hook-posttool", "hook-stop"];
    expect(Object.keys(shape.events).sort()).toEqual([...events].sort());
    type EventSeries = (typeof shape.events)[string];
    const row = (series: Record<string, EventSeries>, event: string): EventSeries => {
      const value = series[event];
      if (!value) throw new Error(`productionShape has no ${event} series`);
      return value;
    };
    for (const series of [shape.events, shape.demoEvents]) {
      for (const event of events) {
        expect(row(series, event).error, event).toBeNull();
        expect(row(series, event).wallP50Ms, event).toBeGreaterThan(0);
        expect(row(series, event).cpuP50Ms, event).toBeGreaterThan(0);
        expect(row(series, event).maxRssP50Kb, event).toBeGreaterThan(0);
      }
    }
    // Ordering, not a budget: parsing a 40 MB mirror cannot use less memory than parsing 119 KB.
    expect(row(shape.events, "hook-pretool").maxRssP50Kb).toBeGreaterThan(row(shape.demoEvents, "hook-pretool").maxRssP50Kb);
  }, 560_000);
});
