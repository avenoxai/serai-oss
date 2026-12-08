import { realpathSync, appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ATTRIBUTION_MEASUREMENT_VERSION,
  ATTRIBUTION_SCHEMA_VERSION,
  readDelayLedger,
  type AttributionInterpretationInput
} from "../../src/system-eval/attribution-contract.js";
import {
  buildDelayLedger,
  compareLedgerHistory,
  compareLedgers,
  inspectAttributionHistory,
  ledgerHistoryPath,
  loadPreviousLedger,
  persistLedger,
  renderAttributionReport,
  runAttribution
} from "../../src/system-eval/attribution.js";
import type { PathInput } from "../../src/system-eval/attribution-types.js";
import { captureAttributionWorkloadDigest } from "../../src/system-eval/attribution-bridge.js";

// Happy-path roots must be ordinary paths: macOS may spell tmpdir through a symlink.
const roots: string[] = [];
const BEFORE = "2026-10-09T10:00:00.000Z";
const AFTER = "2026-10-09T11:00:00.000Z";
const context: AttributionInterpretationInput = {
  inputMode: "live",
  workloadDigest: "a".repeat(64),
  environmentDigest: "b".repeat(64),
  codeIdentityDigest: "c".repeat(64),
  sourceContracts: { latency: "warm-p50-linear-interpolation.v1", localIo: "operations-div-1000.v1" }
};

function fixturePaths(slow = 1000): PathInput[] {
  return [
    { path: "slow", stages: [{ stage: "work", cause: "work", ms: slow, source: "measured" }] },
    { path: "small", stages: [{ stage: "queue", cause: "queue", ms: 10, source: "estimate" }] }
  ];
}

function root(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-attribution-history-"));
  roots.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("versioned attribution history", () => {
  it("binds actual fixed estimator inputs while allowing candidate source changes outside the recipe", () => {
    const directory = root();
    const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    for (const source of ["packages/core/src/tokenizer.ts", "packages/bench/src/micro", "packages/bench/src/system-eval"]) {
      mkdirSync(dirname(join(directory, source)), { recursive: true });
      cpSync(join(repository, source), join(directory, source), { recursive: true });
    }
    const initial = captureAttributionWorkloadDigest(directory);
    expect(initial.errors).toEqual([]);
    expect(initial.digest).toMatch(/^[a-f0-9]{64}$/);
    const candidateSource = join(directory, "packages/core/src/context/frame.ts");
    mkdirSync(dirname(candidateSource), { recursive: true });
    writeFileSync(candidateSource, "// Candidate implementation changed, workload unchanged.\n", "utf8");
    expect(captureAttributionWorkloadDigest(directory)).toEqual(initial);
    const estimator = join(directory, "packages/bench/src/system-eval/perf/microbenches.ts");
    appendFileSync(estimator, "\n// New estimator recipe requires a continuity break.\n", "utf8");
    const changed = captureAttributionWorkloadDigest(directory);
    expect(changed.digest).not.toBe(initial.digest);
    const compared = compareLedgerHistory(
      buildDelayLedger(fixturePaths(), AFTER, { ...context, workloadDigest: changed.digest }),
      buildDelayLedger(fixturePaths(), BEFORE, { ...context, workloadDigest: initial.digest })
    );
    expect(compared.comparability).toEqual({ status: "BREAK", reasons: ["WORKLOAD_CHANGED"] });
    unlinkSync(estimator);
    expect(captureAttributionWorkloadDigest(directory)).toMatchObject({ digest: null, errors: expect.any(Array) });
  });

  it("emits an independently named measurement version and no synthetic first-run delta", () => {
    const ledger = buildDelayLedger(fixturePaths(), BEFORE, context);
    expect(ledger.schemaVersion).toBe(ATTRIBUTION_SCHEMA_VERSION);
    expect(ledger.interpretation?.measurementVersion).toBe(ATTRIBUTION_MEASUREMENT_VERSION);
    const first = compareLedgerHistory(ledger, null);
    expect(first.comparability).toEqual({ status: "NO_PREVIOUS", reasons: ["NO_PREVIOUS_LEDGER"] });
    expect(first.totalMsDelta).toBeNull();
    expect(first.stageDeltas).toEqual([]);
  });

  it("preserves raw numeric comparison when the historical meaning is compatible", () => {
    const previous = buildDelayLedger(fixturePaths(1000), BEFORE, context);
    const current = buildDelayLedger(fixturePaths(1040), AFTER, { ...context, codeIdentityDigest: "d".repeat(64) });
    const compared = compareLedgerHistory(current, previous);
    expect(compared.comparability).toEqual({ status: "COMPARABLE", reasons: [] });
    const { comparability: _admission, ...numeric } = compared;
    expect(numeric).toEqual(compareLedgers(current, previous));
    expect(compared.regressions).toEqual([expect.objectContaining({ path: "slow", deltaMs: 40 })]);
  });

  it("cannot manufacture a speedup by omitting the slowest path", () => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    const current = buildDelayLedger(fixturePaths().slice(1), AFTER, context);
    expect(compareLedgers(current, previous).totalMsDelta).toBe(-1000); // arithmetic remains available
    const compared = compareLedgerHistory(current, previous);
    expect(compared.comparability).toEqual({ status: "BREAK", reasons: ["ATTRIBUTION_LAYOUT_CHANGED"] });
    expect(compared.totalMsDelta).toBeNull();
    expect(compared.pathDeltas).toEqual([]);
    expect(renderAttributionReport(current, compared)).toContain("BREAK — ATTRIBUTION_LAYOUT_CHANGED");
    expect(renderAttributionReport(current, compared)).not.toContain("No stage regressions");
  });

  it("cannot substitute an estimate for a measurement while keeping stage names", () => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    const changed = fixturePaths();
    changed[0]!.stages[0]!.source = "estimate";
    const current = buildDelayLedger(changed, AFTER, context);
    expect(compareLedgerHistory(current, previous).comparability).toEqual({ status: "BREAK", reasons: ["ATTRIBUTION_LAYOUT_CHANGED"] });
  });

  it.each([
    ["inputMode", "demo", "ATTRIBUTION_INPUT_MODE_CHANGED"],
    ["workloadDigest", "d".repeat(64), "WORKLOAD_CHANGED"],
    ["environmentDigest", "d".repeat(64), "TIMING_ENVIRONMENT_CHANGED"],
    ["sourceContracts", { latency: "nearest-rank/new-cohort.v2" }, "SOURCE_CONTRACTS_CHANGED"]
  ] as const)("reports a %s change explicitly", (key, value, reason) => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    const current = buildDelayLedger(fixturePaths(), AFTER, { ...context, [key]: value });
    expect(compareLedgerHistory(current, previous).comparability).toEqual({ status: "BREAK", reasons: [reason] });
  });

  it("cannot silently continue after an estimator or measurement version change", () => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    const current = buildDelayLedger(fixturePaths(), AFTER, context);
    previous.interpretation!.estimatorVersion = "delay-attribution-estimators.v1";
    previous.interpretation!.measurementVersion = "delay-attribution.v1";
    const compared = compareLedgerHistory(current, previous);
    expect(compared.comparability).toMatchObject({
      status: "BREAK", reasons: expect.arrayContaining(["ATTRIBUTION_ESTIMATOR_CHANGED", "ATTRIBUTION_MEASUREMENT_VERSION_CHANGED"])
    });
    expect(compared.totalMsDelta).toBeNull();
  });

  it("reads the last unversioned shape without applying the new estimator meaning to it", () => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    delete previous.schemaVersion;
    delete previous.interpretation;
    const decoded = readDelayLedger(JSON.parse(JSON.stringify(previous)));
    expect(decoded).toEqual(previous);
    const compared = compareLedgerHistory(buildDelayLedger(fixturePaths(), AFTER, context), decoded);
    expect(compared.comparability).toEqual({ status: "UNKNOWN", reasons: ["ATTRIBUTION_LEGACY_OR_INVALID_INTERPRETATION"] });
    expect(compared.totalMsDelta).toBeNull();
    expect(renderAttributionReport(previous)).toContain("Interpretation: legacy/unversioned");
  });

  it("requires caller identity instead of guessing from a directory or similar numbers", () => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE);
    const current = buildDelayLedger(fixturePaths(), AFTER);
    expect(compareLedgerHistory(current, previous).comparability).toMatchObject({
      status: "UNKNOWN", reasons: expect.arrayContaining(["WORKLOAD_IDENTITY_MISSING", "CODE_IDENTITY_MISSING", "ATTRIBUTION_INPUT_MODE_MISSING"])
    });
  });

  it("detects changed observations under a retained history identity", () => {
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    previous.paths[0]!.stages[0]!.ms = 0;
    const compared = compareLedgerHistory(buildDelayLedger(fixturePaths(), AFTER, context), previous);
    expect(compared.comparability).toMatchObject({
      status: "UNKNOWN", reasons: expect.arrayContaining(["ATTRIBUTION_OBSERVATION_IDENTITY_MISMATCH"])
    });
    expect(compared.totalMsDelta).toBeNull();
  });

  it("cannot collapse repeated causes into a false stage regression or improvement", () => {
    const paths = [{ path: "double", stages: [
      { stage: "first", cause: "same", ms: 5 }, { stage: "second", cause: "same", ms: 20 }
    ] }];
    const compared = compareLedgerHistory(buildDelayLedger(paths, AFTER, context), buildDelayLedger(paths, BEFORE, context));
    expect(compared.comparability).toEqual({ status: "UNKNOWN", reasons: ["ATTRIBUTION_LAYOUT_AMBIGUOUS"] });
  });

  it("does not compare future observations or empty evidence as a prior baseline", () => {
    const current = buildDelayLedger(fixturePaths(), BEFORE, context);
    const future = buildDelayLedger(fixturePaths(), AFTER, context);
    expect(compareLedgerHistory(current, future).comparability).toEqual({ status: "BREAK", reasons: ["ATTRIBUTION_PREVIOUS_NOT_EARLIER"] });
    const empty = compareLedgerHistory(buildDelayLedger([], AFTER, context), buildDelayLedger([], BEFORE, context));
    expect(empty.comparability).toEqual({ status: "UNKNOWN", reasons: ["ATTRIBUTION_OBSERVATIONS_MISSING"] });
  });
});

describe("history publication and inspection", () => {
  it("publishes atomically without replacing a different run at the same stamp", () => {
    const directory = root();
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    const file = persistLedger(previous, directory);
    const bytes = readFileSync(file, "utf8");
    expect(persistLedger(previous, directory)).toBe(file);
    expect(() => persistLedger(buildDelayLedger(fixturePaths(5), BEFORE, context), directory)).toThrow("already exists with different evidence");
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(readdirSync(dirname(file))).toEqual([file.split("/").at(-1)]);
  });

  it("refuses distinct stamps that sanitize to the same filename", () => {
    const directory = root();
    persistLedger(buildDelayLedger(fixturePaths(), "2026:10", context), directory);
    expect(() => persistLedger(buildDelayLedger(fixturePaths(), "2026/10", context), directory)).toThrow("different evidence");
  });

  it("does not follow a history file or directory symlink", () => {
    const directory = root();
    const outside = join(root(), "outside.json");
    writeFileSync(outside, "untouched", "utf8");
    const file = ledgerHistoryPath(directory, BEFORE);
    mkdirSync(dirname(file), { recursive: true });
    symlinkSync(outside, file);
    expect(() => persistLedger(buildDelayLedger(fixturePaths(), BEFORE, context), directory)).toThrow();
    expect(inspectAttributionHistory(directory).issues).toContain("ATTRIBUTION_HISTORY_ARTIFACT_UNREADABLE");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    const second = root();
    symlinkSync(root(), join(second, ".bench"));
    expect(() => persistLedger(buildDelayLedger(fixturePaths(), BEFORE, context), second)).toThrow("ordinary directories");
  });

  it("keeps completed history usable while a temporary publication is incomplete", () => {
    const directory = root();
    const previous = buildDelayLedger(fixturePaths(), BEFORE, context);
    const file = persistLedger(previous, directory);
    writeFileSync(join(dirname(file), ".attribution-interrupted.tmp"), "{unfinished", "utf8");
    const result = runAttribution({ paths: fixturePaths(1030), capturedAt: AFTER, root: directory, interpretation: context });
    expect(result.comparison.comparability.status).toBe("COMPARABLE");
    expect(result.comparison.totalMsDelta).toBe(30);
  });

  it("reports malformed or foreign completed artifacts instead of borrowing an older valid comparison", () => {
    const directory = root();
    persistLedger(buildDelayLedger(fixturePaths(), BEFORE, context), directory);
    const foreign = ledgerHistoryPath(directory, "2026-10-09T10:30:00Z");
    writeFileSync(foreign, JSON.stringify({ capturedAt: "2026-10-09T10:30:00Z", health: "PASS" }), "utf8");
    const inspection = inspectAttributionHistory(directory);
    expect(inspection.previous?.capturedAt).toBe(BEFORE);
    expect(inspection.issues).toEqual(["ATTRIBUTION_HISTORY_ARTIFACT_INVALID"]);
    const result = runAttribution({ paths: fixturePaths(1), capturedAt: AFTER, root: directory, interpretation: context });
    expect(result.comparison.comparability).toEqual({ status: "UNKNOWN", reasons: ["ATTRIBUTION_HISTORY_ARTIFACT_INVALID"] });
    expect(result.comparison.totalMsDelta).toBeNull();
    expect(result.ledger.totalMs).toBe(11);
    expect(existsSync(result.historyPath!)).toBe(true);
  });

  it("retains legacy history for reading and reports its explicit break on the first new run", () => {
    const directory = root();
    const previous = buildDelayLedger(fixturePaths(), BEFORE);
    delete previous.schemaVersion;
    delete previous.interpretation;
    persistLedger(previous, directory);
    expect(loadPreviousLedger(directory)).toEqual(previous);
    const result = runAttribution({ paths: fixturePaths(1), capturedAt: AFTER, root: directory, interpretation: context });
    expect(result.comparison.comparability.status).toBe("UNKNOWN");
    expect(result.comparison.totalMsDelta).toBeNull();
  });
});
