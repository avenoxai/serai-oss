import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createReceipt, sha256 } from "@serai/core";
import { loadCorpusDir } from "../../src/corpus.js";
import { measureCorpus } from "../../src/system-measure/corpus.js";
import { compareSystemMeasurements, readSystemMeasureReport, type SystemMeasureReport } from "../../src/system-measure/report.js";
import { runSystemMeasurements, systemMeasureGaps, validateMeasureConfiguration } from "../../src/system-measure/run.js";
import { receiptChainIsValid } from "../../src/system-measure/runtime.js";
import { admitSystemMeasurementReport } from "../../src/system-measure/admission.js";
import { createSystemMeasureContract } from "../../src/system-measure/contract.js";
import { runMeasureAll, type MeasureAllOptions } from "../../src/system-eval/measure-all.js";
import { EVIDENCE_TEST_IDENTITY } from "../system-eval/admission-fixtures.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const configuration = { storeReceipts: 4, timingIterations: 2, warmup: 0 };

/** Exercise the real file/identity bridge; only SystemEval's unrelated probes use test seams. */
function assertDiagnosticSystemEvalJoin(report: SystemMeasureReport, uniqueName: string): void {
  const path = join(root, "reports/system-measure", `${uniqueName}.bridge.json`);
  const foreignPath = join(root, "reports/system-measure", `${uniqueName}.foreign.json`);
  mkdirSync(dirname(path), { recursive: true });
  const options: MeasureAllOptions = { root, latency: false, live: false, pretty: false, verdictMode: "release", noAttribution: true, noPersist: true };
  const deps: Parameters<typeof runMeasureAll>[1] = {
    token: () => ({ meanTokens: 2670.4, medianTokens: 2822.5, allSurvived: true }),
    latency: () => ({ p50Ms: 28 }),
    perf: () => ({ metrics: {}, metricProvenance: {}, quality: { floors: {}, signals: {}, invariants: {}, coverage: {} }, collectors: {}, artifactPaths: [] }),
    captureIdentity: () => structuredClone(EVIDENCE_TEST_IDENTITY),
    git: () => ({ head: EVIDENCE_TEST_IDENTITY.git.head, dirty: false }),
    now: () => new Date(), executionRootMatches: () => true
  };
  try {
    writeFileSync(path, JSON.stringify(report));
    const without = runMeasureAll(options, deps);
    const withSkeleton = runMeasureAll({ ...options, systemMeasurePath: path }, deps);
    expect(withSkeleton.systemMeasure?.admission).toMatchObject({ status: "ADMITTED", releaseEligible: false });
    expect(withSkeleton.systemMeasure?.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(withSkeleton.systemMeasure?.releaseMeasurements).toEqual({});
    expect(withSkeleton.measurement).toEqual(without.measurement);
    expect(withSkeleton.missingAxes).toEqual(without.missingAxes);
    expect(withSkeleton.missingFloors).toEqual(without.missingFloors);
    expect(withSkeleton.diagnosticScore).toBe(without.diagnosticScore);
    expect(withSkeleton).toMatchObject({ commitReady: false, score: null });

    writeFileSync(foreignPath, JSON.stringify({ scenario: "cli.session-start", codeVersion: "b".repeat(40),
      generatedAt: "2000-01-01T00:00:00.000Z", cold: { ok: true }, warm: { p50: 1, n: 100 } }));
    const mixed = runMeasureAll({ ...options, systemMeasurePath: path, coldStartPath: foreignPath }, deps);
    expect(mixed.systemMeasure?.admission.status).toBe("ADMITTED");
    expect(mixed).toMatchObject({ commitReady: false, score: null });
    expect(mixed.inputFreshnessWarnings.some(warning => warning.source === "coldStart")).toBe(true);

    writeFileSync(path, JSON.stringify({ ...report, health: report.health === "PASS" ? "FAIL" : "PASS" }));
    const invalidDiagnostic = runMeasureAll({ ...options, systemMeasurePath: path }, deps);
    expect(invalidDiagnostic.systemMeasure?.admission.status).toBe("INVALID");
    expect(invalidDiagnostic.measurement).toEqual(without.measurement);
    expect(invalidDiagnostic.diagnosticScore).toBe(without.diagnosticScore);
    expect(invalidDiagnostic).toMatchObject({ commitReady: false, score: null });
  } finally { rmSync(path, { force: true }); rmSync(foreignPath, { force: true }); }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("offline system measurement", () => {
  it("claims optional coverage only when the corresponding probes earned it", () => {
    const load = { seedReceipts: 1, writers: 1, operationsPerWriter: 1, readEvery: 1,
      payloadBytes: 1, ledgerCount: 1, hotLedgerPercent: 100, timeoutMs: 1000 };
    const probe = (id: string, status: "PASS" | "UNAVAILABLE") => ({ id, status, fixtureDigest: "fixture", metrics: [], evidence: {} });
    const oneWriter = systemMeasureGaps({ ...configuration, storeLoad: load }, [
      probe("store.load.jsonl", "PASS"), probe("store.load.sqlite", "PASS")
    ]);
    expect(oneWriter.find(gap => gap.startsWith("Store load"))).toMatch(/not contention.*SQL query scaling/);
    const unavailable = systemMeasureGaps({ ...configuration, storeLoad: { ...load, writers: 2 } }, [
      probe("store.load.jsonl", "PASS"), probe("store.load.sqlite", "UNAVAILABLE")
    ]);
    expect(unavailable.find(gap => gap.startsWith("Stores use"))).toMatch(/not contention, SQL query scaling/);
    const contended = systemMeasureGaps({ ...configuration, storeLoad: { ...load, writers: 2 } }, [
      probe("store.load.jsonl", "PASS"), probe("store.load.sqlite", "PASS")
    ]);
    expect(contended.find(gap => gap.startsWith("Store load"))).toMatch(/observed process contention.*SQL query scaling/);
    expect(systemMeasureGaps({ ...configuration, tail: { samples: 256, concurrency: 1, timeoutMs: 1000, maxDurationMs: 1000 } }, [
      probe("runtime.cold-tail", "UNAVAILABLE")
    ]).find(gap => gap.startsWith("Hook times"))).toBeDefined();
  });
  let result: SystemMeasureReport;
  beforeAll(async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline benchmark must not use network"));
    result = await runSystemMeasurements({ root, configuration });
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  }, 90_000);

  it("measures every core loop and leaves real agent benefit unknown", () => {
    expect(result.probes.map(row => row.id)).toEqual([
      "context.frame", "retrieval.recall", "skills.delivery", "tools.delivery", "advantage.arm-contrast",
      "context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity",
      "governance.decisions", "receipts.integrity", "store.jsonl", "store.sqlite", "context.latency", "hooks.core-latency"
    ]);
    expect(result).toMatchObject({ offline: true, agentTaskBenefit: "UNKNOWN" });
    expect(result.probes.every(row => row.status !== "UNAVAILABLE")).toBe(true);
    expect(result.probes.find(row => row.id === "governance.decisions")).toMatchObject({ status: "PASS" });
    expect(readSystemMeasureReport(JSON.parse(JSON.stringify(result)))).toEqual(result);
    expect(compareSystemMeasurements(result, structuredClone(result)).verdict).toBe("NO_REGRESSION");
  });
  it("binds the actual producer's complete metrics to its independently derived observation contract", () => {
    const admission = admitSystemMeasurementReport(result, {
      expectedContract: createSystemMeasureContract(root, configuration), expectedIdentity: result.lineage!.after,
      now: result.generatedAt
    });
    // Other working agents can change source bytes during this fixture suite; those identity
    // refusals are correct. The real emitted probe shape must still satisfy every obligation.
    expect(admission.obligations.every(obligation => obligation.status !== "MISSING")).toBe(true);
    expect(admission.issues.filter(issue => ["METRIC_COHORT_MISMATCH", "METRIC_CONTRACT_MISMATCH", "OBSERVATION_COHORT_MISMATCH",
      "FIXTURE_MISMATCH", "PROBE_STATUS_CONTRADICTION", "OBSERVATION_SHAPE_INVALID", "OBSERVATION_VALUE_MISMATCH", "ENVIRONMENT_IDENTITY_MISMATCH", "EXECUTION_ROOT_MISMATCH"].includes(issue.code))).toEqual([]);
    expect(result.lineage!.before.fileCount).toBeGreaterThan(0);
    expect(result.lineage!.after.fileCount).toBeGreaterThan(0);
  });
  it("stamps the report timing class with the same versioned environment digest admission checks", () => {
    // Admission refuses ENVIRONMENT_IDENTITY_MISMATCH unless these agree; a producer-side
    // recomputation under a different digest recipe would invalidate every fresh report.
    expect(result.environment.timingClass).toMatch(/^[a-f0-9]{64}$/);
    expect(result.environment.timingClass).toBe(result.lineage!.after.environmentDigest);
  });
  it.each(["jsonl", "sqlite"])("measures %s receipts through actual durable replay and deduplication", kind => {
    const store = result.probes.find(row => row.id === `store.${kind}`)!;
    expect(store).toMatchObject({ status: "PASS", evidence: { chainValid: true, deduplicated: true, expectedReceipts: 4 } });
    expect(store.metrics.find(row => row.id === "roundtrip_receipts")?.value).toBe(4);
    expect(store.metrics.find(row => row.id === "append_p95")).toMatchObject({ unit: "ms", samples: 4, value: expect.any(Number) });
  });
  it("checks negative receipt integrity cases, not only happy-path hashes", () => {
    expect(result.probes.find(row => row.id === "receipts.integrity")).toMatchObject({ status: "PASS",
      evidence: { cases: { valid: true, changedHashDetected: true, replayRejected: true } } });
  });
  it("runs the existing ON/OFF claims rather than assigning agent success", () => {
    const advantage = result.probes.find(row => row.id === "advantage.arm-contrast")!;
    expect(advantage.evidence.modelTaskSuccess).toBe("UNKNOWN");
    expect(advantage.metrics.find(row => row.id === "discriminating_claim_rate")?.samples).toBe(8);
    expect(advantage.metrics.some(row => row.id.endsWith("composite_delta"))).toBe(true);
  });
  it("reports authoritative hook budgets and explicit core-only timing boundaries", () => {
    const hooks = result.probes.find(row => row.id === "hooks.core-latency")!;
    expect(hooks.status).toBe("PASS");
    expect(hooks.metrics.find(row => row.id === "SessionStart.p95")?.samples).toBe(2);
    expect(hooks.evidence.boundary).toMatch(/excludes installed launcher/);
    expect(hooks.evidence.events).toEqual(expect.arrayContaining([expect.objectContaining({ eventName: "SessionStart", budgetMs: 15000 })]));
  });
  it("keeps demo seed and fixture identities stable", () => {
    expect(sha256(createDemoDataset())).toBe(sha256(createDemoDataset()));
    const scenarios = loadCorpusDir(join(root, "packages/bench/corpus/public"));
    const scenario = scenarios.find(row => row.decision === "retrieval.rank" && row.knownGap === undefined)!;
    expect(measureCorpus([scenario], "test").fixtureDigest).toBe(measureCorpus([scenario], "test").fixtureDigest);
  });
  it("surfaces a broken requirement and an empty corpus as failure and unavailable evidence", () => {
    const scenario = structuredClone(loadCorpusDir(join(root, "packages/bench/corpus/public")).find(row => row.knownGap === undefined)!);
    scenario.labels.mustNotInclude = [{ kind: "frame-text", ref: "context-frame.v1", why: "Deliberate negative measurement fixture" }];
    expect(measureCorpus([scenario], "test").status).toBe("FAIL");
    expect(measureCorpus([], "test")).toMatchObject({ status: "UNAVAILABLE", metrics: [] });
  });
  it("still reports local store/governance evidence when corpus or host budget files are missing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-measure-empty-"));
    try {
      const missing = await runSystemMeasurements({ root: directory, configuration });
      expect(missing.health).toBe("INCOMPLETE");
      expect(missing.probes.find(row => row.id === "context.frame")).toMatchObject({ status: "UNAVAILABLE", metrics: [] });
      expect(missing.probes.find(row => row.id === "store.sqlite")).toMatchObject({ status: "PASS" });
      expect(missing.probes.find(row => row.id === "hooks.core-latency")).toMatchObject({ status: "UNAVAILABLE", metrics: [] });
      const comparison = compareSystemMeasurements(result, missing);
      expect(comparison.verdict).not.toBe("NO_REGRESSION");
      // An independently observed timing regression may outrank INCOMPARABLE in the
      // aggregate; every missing loop must still retain its incomparable evidence rows.
      expect(comparison.rows.filter(row => row.id.startsWith("context.frame/")).every(row => row.verdict === "INCOMPARABLE")).toBe(true);
      for (const probe of missing.probes.filter(row => row.status === "UNAVAILABLE")) {
        expect(comparison.rows.find(row => row.id === `${probe.id}/@status`)).toMatchObject({ verdict: "INCOMPARABLE", delta: null });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it("rejects invalid workload sizes before running", () => {
    for (const storeReceipts of [0, -1, 1001, 1.5, Number.NaN]) {
      expect(() => validateMeasureConfiguration({ ...configuration, storeReceipts })).toThrow(/storeReceipts/);
    }
  });
  it("refuses a receipt hash or sequence gap", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
    const row = createReceipt({ id: "measurement-receipt", workspaceId: "ws_demo", actorId: "agent_codex",
      toolName: "measure.read", riskLevel: "read", status: "executed", input: {} });
    expect(receiptChainIsValid([{ ...row, sequence: 2 }])).toBe(false);
  });
  it("runs the source CLI and produces a machine-readable report without touching fixture HOME", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-measure-cli-"));
    try {
      const output = join(directory, "report.json");
      const child = spawnSync(process.execPath, ["--import", "tsx", "src/system-measure/cli.ts", "--output", output], {
        cwd: join(root, "packages/bench"), env: { ...process.env, HOME: directory }, encoding: "utf8", timeout: 90_000
      });
      expect(child.error).toBeUndefined();
      expect([0, 1]).toContain(child.status);
      const report = readSystemMeasureReport(JSON.parse(readFileSync(output, "utf8")));
      expect(report.probes).toHaveLength(14);
      expect(child.stdout).toMatch(/System health:/);
      expect(child.stdout).toMatch(/Evidence admission:/);
      expect(report.admission).toMatchObject({ status: "ADMITTED", releaseEligible: false, agentTaskBenefit: "UNKNOWN" });
      assertDiagnosticSystemEvalJoin(report, basename(directory));
      const samePath = spawnSync(process.execPath, ["--import", "tsx", "src/system-measure/cli.ts", "--baseline", output, "--output", output], {
        cwd: join(root, "packages/bench"), env: { ...process.env, HOME: directory }, encoding: "utf8", timeout: 90_000
      });
      expect(samePath.status).toBe(2);
      expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(report);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 120_000);
  it("resolves relative output and baseline paths from the repository root through pnpm", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-measure-relative-"));
    const relativeOutput = `reports/system-measure/${basename(directory)}.json`;
    const legacyOutput = join(root, "packages/bench", relativeOutput);
    try {
      const args = ["--import", "tsx", "src/system-measure/cli.ts", "--root", directory, "--output", relativeOutput];
      const child = spawnSync(process.execPath, args, {
        cwd: join(root, "packages/bench"), env: { ...process.env, HOME: directory }, encoding: "utf8", timeout: 90_000
      });
      // A synthetic root has no corpus/hook table: preserve its INCOMPLETE report.
      expect(child.status).toBe(2);
      const output = join(directory, relativeOutput);
      expect(readSystemMeasureReport(JSON.parse(readFileSync(output, "utf8"))).health).toBe("INCOMPLETE");
      const samePath = spawnSync(process.execPath, [...args, "--baseline", relativeOutput], {
        cwd: join(root, "packages/bench"), env: { ...process.env, HOME: directory }, encoding: "utf8", timeout: 90_000
      });
      expect(samePath.status).toBe(2);
      expect(samePath.stdout).toBe("");
    } finally { rmSync(directory, { recursive: true, force: true }); rmSync(legacyOutput, { force: true }); }
  });
});
