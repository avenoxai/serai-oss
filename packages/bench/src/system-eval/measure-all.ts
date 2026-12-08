import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isL2ReleaseEvidence } from "../l2/report.js";
import { discoverFrontendApiProbes, discoverFrontendRoutes } from "../frontend/discovery.js";
import {
  captureMeasurementIdentity, captureFrontendBuildIdentity, compareMeasurementIdentity, measurementIdentityDigest,
  type MeasurementInputIdentity
} from "../measurement-identity.js";
import { readL0DiagnosticAdmission, type L0DiagnosticAdmission, type L0DiagnosticCoverage } from "../diagnostic-coverage.js";
import { measureTokenMicroBench } from "../micro/token.js";
import { measureLatencyMicroBench } from "../micro/latency.js";
import { collectPerfEvidence } from "./perf/collectors/index.js";
import { computeSystemEval, type SystemEvalMeasurement, type SystemEvalScore } from "./score.js";
import { SYSTEM_EVAL_SPEC, type SystemEvalAxis, type SystemEvalFloor } from "./spec.js";
import {
  assessSystemEvalAdmission, SYSTEM_EVAL_FRONTEND_SCOPE,
  type SystemEvalAdmission, type SystemEvalEvidenceSource, type SystemEvalTruthSource, type SystemEvalFrontendCohort
} from "./admission.js";
import { assessSystemEvalEvidence, bindSystemEvalEvidence } from "./evidence-envelope.js";
import { readOfflineSystemEvidence, type OfflineSystemEvidence } from "./offline-source.js";
import {
  createSystemEvalInterpretation, normalizeSystemEvalMeasurement,
  type HistoryComparability, type MeasurementInterpretationContext, type SystemEvalInterpretation
} from "./history-contract.js";
import { captureMeasureAllHistoryContext, type MeasureAllHistorySafety } from "./measure-all-history.js";
import { buildLivePaths } from "./attribution-bridge.js";
import { runAttribution, type AttributionRunResult } from "./attribution.js";
import type { AntipatternEntry, RankedCause } from "./attribution-types.js";
import {
  FRONTEND_FULL_GATE_MEASUREMENT_KEYS,
  SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS,
  flattenCaptureMetrics,
  mapBenchLatencyReport,
  mapColdStartReport,
  mapFrontendReport,
  mapGovernanceReport,
  mapHookLatencyReport,
  mapL2Report,
  type FlatMeasurement
} from "./measurements-map.js";
import { readContainedStableJson, stableJsonValue } from "./perf/report-reader.js";
import type { PerfCollectorEvidence, PerfQualityEvidence } from "./perf/types.js";
import {
  verifyWebBudgetReport,
  type WebBuildProvenanceVerification
} from "./perf/web-build-evidence.js";

/**
 * measure-all — the CAPSTONE. The single "measure everything → commitReady"
 * entry point that bridges the two disjoint MEASURE lanes:
 *
 *   (1) the inner-loop micro probes (token always, latency on demand),
 *   (2) the perf collectors' cheap SYSTEM metrics + quality floors,
 *   (3) the optional external $$ truth-harness reports (bench-l2, the CLI bench
 *       scripts, the web build-budget check, the frontend bench), INGESTED from
 *       files. `--live` is the one explicit exception: it launches bench-l2 live,
 *       writes a report, then feeds that report through the same `--l2` mapper.
 *   (4) explicit `--measurements <file>` gap-fill values. They may supply axes
 *       not covered by source reports, but cannot silently replace source-backed
 *       measurements; conflicts are reported and block commitReady.
 *
 * It assembles ONE flat `SystemEvalMeasurement`, runs the frozen
 * `computeSystemEval`, and emits a single JSON verdict. Honest by construction:
 * with no report files supplied, `commitReady` is false and the missing $$
 * truth axes/floors are listed; with all of them supplied, `commitReady`
 * reflects the real floors.
 *
 *   tsx src/system-eval/measure-all.ts \
 *     [--latency] [--live] [--live-report-path <f>] \
 *     [--l2 <f>] [--web-budget <f>] [--cold-start <f>] [--hook-latency <f>] \
 *     [--bench-latency <f>] [--frontend <f>] [--governance <f>] \
 *     [--battery <dir>] [--arms <csv>] [--reps <n>] [--seed <n>] \
 *     [--concurrency <n>] [--adapter <codex|claude>] [--model <id>] [--runId <id>] \
 *     [--measurements <f>] [--root <dir>] [--out <path>] [--pretty] \
 *     [--no-attribution] [--no-persist] [--stamp <iso>]
 *
 * Precedence (lowest → highest): micro probes < perf collectors < external
 * reports (l2/web-budget/cold-start/hook-latency/frontend/governance). `--measurements`
 * fills still-missing keys only.
 *
 * After scoring, measure-all ALSO runs the delay-attribution layer — REUSING the
 * perf evidence + latency result it already computed (no double-collection) — so
 * every `measure-all` produces a live delay ledger (top causes, anti-patterns,
 * per-path/per-stage moves vs the previous run) persisted under `.bench/history`.
 * Opt out with `--no-attribution` (skip entirely) or `--no-persist` (compute but
 * don't write history). `--cold-start` / `--hook-latency` reports, when supplied,
 * additionally feed the big-path totals into the ledger.
 */

export interface MeasureAllOptions {
  latency: boolean;
  /** Explicitly launch the paid/live L2 harness before scoring. Default false. */
  live: boolean;
  /**
   * How the JSON verdict should be interpreted. `steering` is an inner-loop
   * optimization signal; `candidate` expects most truth reports; `release`
   * expects the full freshness-checked gate.
   */
  verdictMode?: MeasureAllVerdictMode;
  root?: string;
  /** Offline skeleton evidence is namespaced diagnostics, never a release source. */
  systemMeasurePath?: string;
  /** Raises-only failures from a caller that just attempted to produce these reports. */
  producerEvidenceFailures?: Partial<Record<SystemEvalTruthSource, readonly string[]>>;
  l2Path?: string;
  /** Output path for the live L2 report. Defaults under `.bench/reports/`. */
  liveReportPath?: string;
  liveBattery?: string;
  liveArms?: string;
  liveReps?: string;
  liveSeed?: string;
  liveConcurrency?: string;
  liveAdapter?: string;
  liveModel?: string;
  liveRunId?: string;
  webBudgetPath?: string;
  coldStartPath?: string;
  hookLatencyPath?: string;
  benchLatencyPath?: string;
  frontendPath?: string;
  /** Optional governance-eligibility report; contributes diagnostic-only gov_* keys. */
  governancePath?: string;
  measurementsPath?: string;
  outPath?: string;
  pretty: boolean;
  /** Skip the attribution layer entirely. Default false (attribution ON). */
  noAttribution?: boolean;
  /** Compute attribution but do NOT write the history ledger. Default false. */
  noPersist?: boolean;
  /**
   * Caller-supplied stamp for the attribution ledger's `capturedAt`. The CLI
   * main() supplies wall-clock; tests inject a fixed stamp for determinism.
   */
  stamp?: string;
}

/** Which report sources contributed to the assembled measurement. */
export interface MeasureAllSources {
  micro: { token: true; latency: boolean };
  perf: boolean;
  l2: boolean;
  webBudget: boolean;
  coldStart: boolean;
  hookLatency: boolean;
  benchLatency: boolean;
  frontend: boolean;
  /** Additive diagnostic source marker; runMeasureAll always emits it. */
  governance?: boolean;
  measurements: boolean;
}

export interface MeasureAllAxisSummary {
  key: string;
  present: boolean;
  value: number | null;
  progress: number | null;
}

/** Perf quality substrate attached to the score for report auditability. */
export interface MeasureAllQualityEvidence {
  l0DiagnosticCoverage: L0DiagnosticCoverage | null;
  /** Independent of the existing frozen release scalar and comparator. */
  l0DiagnosticAdmission: L0DiagnosticAdmission;
  floors: Record<string, number | boolean>;
  signals: Record<string, number>;
  invariants: Record<string, string>;
  coverage: Record<string, number>;
  collectors: Record<string, PerfCollectorEvidence>;
  artifactPaths: string[];
}

export type MeasureAllExternalInputSource =
  | "l2"
  | "webBudget"
  | "coldStart"
  | "hookLatency"
  | "benchLatency"
  | "frontend"
  | "governance"
  | "measurements";

export interface MeasureAllInputFingerprint {
  source: MeasureAllExternalInputSource;
  path: string;
  exists: boolean;
  bytes?: number;
  mtimeMs?: number;
  sha256?: string;
  semantic?: MeasureAllInputSemanticProvenance;
  error?: string;
}

export interface MeasureAllInputConflict {
  key: string;
  source: "measurements";
  incumbentSource: string;
  incumbentValue: number | boolean;
  attemptedValue: number | boolean;
}

export type MeasureAllInputFreshnessStatus = "fresh" | "stale" | "unknown";

export interface MeasureAllInputSemanticProvenance {
  freshness: MeasureAllInputFreshnessStatus;
  reason?: string;
  runId?: string;
  startedAt?: string;
  scoredAt?: string;
  generatedAt?: string;
  codeVersion?: string;
  statsVersion?: string;
  batteryVersion?: string;
  reportFreshness?: Record<string, string | number | boolean>;
}

export interface MeasureAllInputFreshnessWarning {
  source: MeasureAllExternalInputSource;
  path: string;
  reason: string;
}

export type MeasureAllTruthInputSource = Exclude<MeasureAllExternalInputSource, "governance" | "measurements">;

export interface MeasureAllInputCoverageWarning {
  source: MeasureAllExternalInputSource;
  path: string;
  reason: string;
}

export interface MeasureAllGitProvenance {
  head: string;
  dirty: boolean;
  error?: string;
}

export interface MeasureAllProvenance {
  root: string;
  stamp: string | null;
  git: MeasureAllGitProvenance;
  inputs: MeasureAllInputFingerprint[];
  executionIdentity: {
    before: MeasurementInputIdentity;
    after: MeasurementInputIdentity;
    stable: boolean;
    reasons: string[];
  };
}

/** Compact delay-attribution summary attached to a measure-all run. */
export interface MeasureAllAttribution {
  /** Hub-wide total ms of the live delay ledger. */
  totalMs: number;
  /** Top-N ranked delay causes (default top 3). */
  rankedCauses: RankedCause[];
  /** Path-qualified anti-pattern entries the ledger flagged. */
  antipatterns: AntipatternEntry[];
  /** Compact rolling-compare summary vs the previous ledger. */
  comparison: {
    hasPrevious: boolean;
    prevCapturedAt: string | null;
    totalMsDelta: number | null;
    comparability: HistoryComparability;
    /** Human "path X +Nms" lines for paths that moved. */
    pathMoves: string[];
    /** Human "path/stage <cause>: +Nms" lines for regressed stages. */
    regressions: string[];
  };
  /** Which live inputs fed the ledger (perf, latency, coldStart, hookLatency). */
  sources: ReturnType<typeof buildLivePaths>["sources"];
  /** Absolute history file written (null when persistence disabled). */
  historyPath: string | null;
  /** The full rendered human report. */
  report: string;
}

export interface MeasureAllLiveL2Summary {
  reportPath: string;
  command: string[];
  runId?: string;
  mode?: string;
  adapter?: string;
  model?: string;
}

export interface MeasureAllLiveSummary {
  l2?: MeasureAllLiveL2Summary;
}

export type MeasureAllVerdictMode = "steering" | "candidate" | "release";

export type MeasureAllVerdictStatus =
  | "steering-ready"
  | "steering-only"
  | "candidate-ready"
  | "candidate-incomplete"
  | "release-ready"
  | "release-blocked"
  | "rejected";

export type MeasureAllVerdictTrust = "full-gate" | "partial" | "invalid";

export interface MeasureAllVerdict {
  mode: MeasureAllVerdictMode;
  status: MeasureAllVerdictStatus;
  trust: MeasureAllVerdictTrust;
  commitReady: boolean;
  floorsOk: boolean;
  reasons: string[];
}

export type MeasureAllMetricClass = "release" | "diagnostic-observability";

export interface MeasureAllMetricClassification {
  release: string[];
  diagnosticObservability: string[];
}

export interface MeasureAllEvidenceQuality {
  source: MeasureAllTruthInputSource;
  metricClass: "release";
  sampleCount: number;
  minimumSampleCount: number;
  confidence: "sufficient" | "insufficient";
  freshness: MeasureAllInputFreshnessStatus;
  codeVersion?: string;
  provenance: "verified" | "missing";
  artifactSha256: string;
}

export interface MeasureAllMissingEvidence {
  source: MeasureAllExternalInputSource | "latency";
  keys: string[];
  harness: string;
  command: string;
}

export interface MeasureAllWorstAxisExplanation {
  key: string;
  label: string;
  value: number | null;
  progress: number | null;
  harness: string;
  command: string;
}

export interface MeasureAllContextQualityExplanation {
  status: "covered" | "missing";
  requiredBenchLatencyScenarios: string[];
  command: string;
}

export interface MeasureAllExplain {
  summary: string;
  blockingReasons: string[];
  nextActions: string[];
  missingEvidence: MeasureAllMissingEvidence[];
  worstAxis: MeasureAllWorstAxisExplanation | null;
  sourceCommands: Record<string, string>;
  contextQuality: MeasureAllContextQualityExplanation;
  l0Diagnostics: { status: L0DiagnosticAdmission["status"]; measuredClaims: number; expectedClaims: number; missingMechanisms: string[]; failedMechanisms: string[]; knownGapScenarios: string[]; command: string };
}

export interface MeasureAllOutput {
  systemMeasure?: OfflineSystemEvidence | null;
  schemaVersion: "serai.system-eval-report.v1";
  admission: SystemEvalAdmission;
  interpretation: SystemEvalInterpretation;
  /** Published only when the complete release contract passes. */
  score: number | null;
  /** Partial composite retained for steering/debugging and explicitly non-release. */
  diagnosticScore: number;
  floorsOk: boolean;
  commitReady: boolean;
  verdict: MeasureAllVerdict;
  explain: MeasureAllExplain;
  presentAxisCount: number;
  missingAxes: string[];
  missingFloors: string[];
  floorViolations: string[];
  worstAxisKey: string | null;
  axes: MeasureAllAxisSummary[];
  measurement: SystemEvalMeasurement;
  inputConflicts: MeasureAllInputConflict[];
  /** Source-specific read failures; unsafe paths still fail before ingestion. */
  inputReadFailures?: Partial<Record<MeasureAllExternalInputSource, string>>;
  inputFreshnessWarnings: MeasureAllInputFreshnessWarning[];
  inputCoverageWarnings: MeasureAllInputCoverageWarning[];
  quality: MeasureAllQualityEvidence;
  sources: MeasureAllSources;
  metricClasses: MeasureAllMetricClassification;
  evidenceQuality: MeasureAllEvidenceQuality[];
  provenance: MeasureAllProvenance;
  live: MeasureAllLiveSummary | null;
  /** Live delay-attribution summary; null when `--no-attribution` is set. */
  attribution: MeasureAllAttribution | null;
}

function normalizeQualityEvidence(
  perf: ReturnType<typeof collectPerfEvidence>
): MeasureAllQualityEvidence {
  const quality: Partial<PerfQualityEvidence> = perf.quality ?? {};
  return {
    l0DiagnosticCoverage: quality.l0DiagnosticCoverage ?? null,
    l0DiagnosticAdmission: readL0DiagnosticAdmission(quality.l0DiagnosticCoverage),
    floors: { ...(quality.floors ?? {}) },
    signals: { ...(quality.signals ?? {}) },
    invariants: { ...(quality.invariants ?? {}) },
    coverage: { ...(quality.coverage ?? {}) },
    collectors: { ...perf.collectors },
    artifactPaths: [...perf.artifactPaths]
  };
}

export function parseMeasureAllArgs(argv: string[]): MeasureAllOptions {
  const opts: MeasureAllOptions = { latency: false, live: false, pretty: false };
  const value = (i: number): { v: string | undefined; next: number } => {
    const arg = argv[i] ?? "";
    const eq = arg.indexOf("=");
    if (eq >= 0) return { v: arg.slice(eq + 1), next: i };
    return { v: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    const head = arg.split("=", 1)[0];
    if (arg === "--latency") opts.latency = true;
    else if (arg === "--live") opts.live = true;
    else if (arg === "--steering") opts.verdictMode = "steering";
    else if (arg === "--candidate") opts.verdictMode = "candidate";
    else if (arg === "--release") opts.verdictMode = "release";
    else if (arg === "--pretty") opts.pretty = true;
    else if (arg === "--no-attribution") opts.noAttribution = true;
    else if (arg === "--no-persist") opts.noPersist = true;
    else if (head === "--stamp") { const r = value(i); opts.stamp = r.v; i = r.next; }
    else if (head === "--verdict-mode") {
      const r = value(i);
      if (r.v === "steering" || r.v === "candidate" || r.v === "release") opts.verdictMode = r.v;
      else throw new Error(`unknown --verdict-mode ${r.v ?? ""}; expected steering, candidate, or release`);
      i = r.next;
    }
    else if (head === "--root") { const r = value(i); opts.root = r.v; i = r.next; }
    else if (head === "--system-measure") { const r = value(i); opts.systemMeasurePath = r.v; i = r.next; }
    else if (head === "--l2") { const r = value(i); opts.l2Path = r.v; i = r.next; }
    else if (head === "--live-report-path") { const r = value(i); opts.liveReportPath = r.v; i = r.next; }
    else if (head === "--battery") { const r = value(i); opts.liveBattery = r.v; i = r.next; }
    else if (head === "--arms") { const r = value(i); opts.liveArms = r.v; i = r.next; }
    else if (head === "--reps") { const r = value(i); opts.liveReps = r.v; i = r.next; }
    else if (head === "--seed") { const r = value(i); opts.liveSeed = r.v; i = r.next; }
    else if (head === "--concurrency") { const r = value(i); opts.liveConcurrency = r.v; i = r.next; }
    else if (head === "--adapter") { const r = value(i); opts.liveAdapter = r.v; i = r.next; }
    else if (head === "--model") { const r = value(i); opts.liveModel = r.v; i = r.next; }
    else if (head === "--runId") { const r = value(i); opts.liveRunId = r.v; i = r.next; }
    else if (head === "--web-budget") { const r = value(i); opts.webBudgetPath = r.v; i = r.next; }
    else if (head === "--cold-start") { const r = value(i); opts.coldStartPath = r.v; i = r.next; }
    else if (head === "--hook-latency") { const r = value(i); opts.hookLatencyPath = r.v; i = r.next; }
    else if (head === "--bench-latency") { const r = value(i); opts.benchLatencyPath = r.v; i = r.next; }
    else if (head === "--frontend") { const r = value(i); opts.frontendPath = r.v; i = r.next; }
    else if (head === "--governance") { const r = value(i); opts.governancePath = r.v; i = r.next; }
    else if (head === "--measurements") { const r = value(i); opts.measurementsPath = r.v; i = r.next; }
    else if (head === "--out") { const r = value(i); opts.outPath = r.v; i = r.next; }
  }
  return opts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function freshnessScalar(value: unknown): string | number | boolean | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return undefined;
}

function summarizeReportFreshness(freshness: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const key of ["expectedMode", "bundleFresh", "distFresh", "newestSrcMs", "bundleMtimeMs", "distMtimeMs"]) {
    const value = freshnessScalar(freshness[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function semanticFreshnessStatus(
  freshness: Record<string, unknown> | undefined
): { freshness: MeasureAllInputFreshnessStatus; reason?: string } {
  if (!freshness) return { freshness: "unknown" };

  if (freshness.expectedMode === "source") {
    return {
      freshness: "stale",
      reason: "report used source fallback instead of the built artifact"
    };
  }

  const staleChecks = ["bundleFresh", "distFresh"].filter((key) => freshness[key] === false);
  if (staleChecks.length > 0) {
    return {
      freshness: "stale",
      reason: `report freshness check failed: ${staleChecks.join(", ")}`
    };
  }

  const freshnessChecks = ["bundleFresh", "distFresh"].filter((key) => typeof freshness[key] === "boolean");
  if (freshnessChecks.length > 0) return { freshness: "fresh" };

  return { freshness: "unknown" };
}

function shortGitRef(value: string): string {
  return value.length > 12 ? value.slice(0, 12) : value;
}

function l2CodeVersionFreshness(
  codeVersion: string | undefined,
  git: MeasureAllGitProvenance
): { freshness: MeasureAllInputFreshnessStatus; reason?: string } {
  return sourceCodeVersionFreshness("l2", codeVersion, git);
}

const CODE_VERSION_REQUIRED_SOURCES = new Set<MeasureAllExternalInputSource>([
  "l2",
  "webBudget",
  "coldStart",
  "hookLatency",
  "benchLatency",
  "frontend"
]);

function sourceCodeVersionLabel(source: MeasureAllExternalInputSource): string {
  return source === "l2" ? "L2" : source;
}

function sourceCodeVersionFreshness(
  source: MeasureAllExternalInputSource,
  codeVersion: string | undefined,
  git: MeasureAllGitProvenance
): { freshness: MeasureAllInputFreshnessStatus; reason?: string } {
  const label = sourceCodeVersionLabel(source);
  if (!codeVersion) {
    return {
      freshness: "stale",
      reason: `${label} report is missing codeVersion; rerun the report for the current git HEAD`
    };
  }
  if (codeVersion === "dev") {
    return {
      freshness: "stale",
      reason: `${label} report codeVersion is 'dev'; rerun the report with a concrete git SHA`
    };
  }
  if (!git.head || git.head === "unknown") {
    return {
      freshness: "stale",
      reason: `current git HEAD is unknown; cannot verify ${label} report codeVersion ${shortGitRef(codeVersion)}`
    };
  }
  if (git.head && git.head !== "unknown" && codeVersion !== git.head) {
    return {
      freshness: "stale",
      reason: `${label} report codeVersion ${shortGitRef(codeVersion)} does not match current git HEAD ${shortGitRef(git.head)}`
    };
  }
  if (git.dirty) {
    return {
      freshness: "stale",
      reason: `current git tree is dirty; ${label} report codeVersion ${shortGitRef(codeVersion)} does not identify uncommitted source changes`
    };
  }
  if (git.head && git.head !== "unknown") return { freshness: "fresh" };
  return { freshness: "unknown" };
}

function semanticProvenance(
  source: MeasureAllExternalInputSource,
  report: unknown,
  git: MeasureAllGitProvenance
): MeasureAllInputSemanticProvenance | undefined {
  if (!isRecord(report)) return undefined;
  const reportFreshness = isRecord(report.freshness) ? summarizeReportFreshness(report.freshness) : undefined;
  let status = semanticFreshnessStatus(isRecord(report.freshness) ? report.freshness : undefined);
  const codeVersion = stringField(report, "codeVersion");
  if (CODE_VERSION_REQUIRED_SOURCES.has(source)) {
    const codeVersionStatus = sourceCodeVersionFreshness(source, codeVersion, git);
    if (
      status.freshness !== "stale" &&
      (codeVersionStatus.freshness === "stale" || (status.freshness === "unknown" && codeVersionStatus.freshness === "fresh"))
    ) {
      status = codeVersionStatus;
    }
  }
  const semantic: MeasureAllInputSemanticProvenance = {
    freshness: status.freshness,
    ...(status.reason ? { reason: status.reason } : {}),
    ...(stringField(report, "runId") ? { runId: stringField(report, "runId") } : {}),
    ...(stringField(report, "startedAt") ? { startedAt: stringField(report, "startedAt") } : {}),
    ...(stringField(report, "scoredAt") ? { scoredAt: stringField(report, "scoredAt") } : {}),
    ...(stringField(report, "generatedAt") ? { generatedAt: stringField(report, "generatedAt") } : {}),
    ...(codeVersion ? { codeVersion } : {}),
    ...(stringField(report, "statsVersion") ? { statsVersion: stringField(report, "statsVersion") } : {}),
    ...(stringField(report, "batteryVersion") ? { batteryVersion: stringField(report, "batteryVersion") } : {}),
    ...(reportFreshness && Object.keys(reportFreshness).length > 0 ? { reportFreshness } : {})
  };
  if (semantic.freshness !== "unknown") return semantic;
  return Object.keys(semantic).length > 1 ? semantic : undefined;
}

function inputFreshnessWarning(
  source: MeasureAllExternalInputSource,
  path: string,
  semantic: MeasureAllInputSemanticProvenance | undefined
): MeasureAllInputFreshnessWarning | null {
  if (semantic?.freshness !== "stale") return null;
  return {
    source,
    path,
    reason: semantic.reason ?? "input report declares stale freshness"
  };
}

function inputFingerprint(
  source: MeasureAllExternalInputSource,
  path: string,
  semantic?: MeasureAllInputSemanticProvenance,
  observed?: { bytes: number; mtimeMs?: number; sha256: string }
): MeasureAllInputFingerprint {
  if (observed) {
    return {
      source,
      path,
      exists: true,
      bytes: observed.bytes,
      ...(observed.mtimeMs !== undefined ? { mtimeMs: observed.mtimeMs } : {}),
      sha256: observed.sha256,
      ...(semantic ? { semantic } : {})
    };
  }
  if (!existsSync(path)) {
    return { source, path, exists: false, ...(semantic ? { semantic } : {}) };
  }
  try {
    const bytes = readFileSync(path);
    const stat = statSync(path);
    return {
      source,
      path,
      exists: true,
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: sha256Bytes(bytes),
      ...(semantic ? { semantic } : {})
    };
  } catch (error) {
    return {
      source,
      path,
      exists: true,
      ...(semantic ? { semantic } : {}),
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function gitProvenance(root: string): MeasureAllGitProvenance {
  try {
    const git = (args: string[]) => execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return {
      head: git(["rev-parse", "HEAD"]) || "unknown",
      dirty: git(["status", "--porcelain"]).length > 0
    };
  } catch (error) {
    return {
      head: "unknown",
      dirty: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export interface MeasureAllLiveL2RunnerInput {
  root: string;
  reportPath: string;
  options: MeasureAllOptions;
}

export type MeasureAllLiveL2Runner = (input: MeasureAllLiveL2RunnerInput) => MeasureAllLiveL2Summary;

function sanitizeStampForPath(stamp: string): string {
  return stamp.replace(/[^0-9A-Za-z_-]+/g, "-").replace(/^-+|-+$/g, "") || "unstamped";
}

function defaultLiveL2ReportPath(root: string, options: MeasureAllOptions): string {
  const stamp = sanitizeStampForPath(options.stamp ?? new Date().toISOString());
  return join(root, ".bench", "reports", `bench-l2-live-${stamp}.json`);
}

function resolveLiveL2ReportPath(root: string, options: MeasureAllOptions): string {
  return options.liveReportPath ? resolve(root, options.liveReportPath) : defaultLiveL2ReportPath(root, options);
}

function appendOptionalFlag(args: string[], flag: string, value: string | undefined): void {
  if (value !== undefined && value.length > 0) args.push(flag, value);
}

function parseLastJsonObject(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      return isRecord(parsed) ? parsed : null;
    } catch {
      // pnpm script banners can precede the JSON line; keep scanning upward.
    }
  }
  return null;
}

function defaultLiveL2Runner(input: MeasureAllLiveL2RunnerInput): MeasureAllLiveL2Summary {
  const args = [
    "pnpm",
    "--filter",
    "@serai/cli",
    "dev",
    "bench-l2",
    "run",
    "--live",
    "--json",
    "--reportPath",
    input.reportPath
  ];
  appendOptionalFlag(args, "--battery", input.options.liveBattery);
  appendOptionalFlag(args, "--arms", input.options.liveArms);
  appendOptionalFlag(args, "--reps", input.options.liveReps);
  appendOptionalFlag(args, "--seed", input.options.liveSeed);
  appendOptionalFlag(args, "--concurrency", input.options.liveConcurrency);
  appendOptionalFlag(args, "--adapter", input.options.liveAdapter);
  appendOptionalFlag(args, "--model", input.options.liveModel);
  appendOptionalFlag(args, "--runId", input.options.liveRunId);

  const command = ["corepack", ...args];
  const before = captureMeasurementIdentity(input.root, "system-eval");
  const observedStartedAt = new Date().toISOString();
  let stdout = "";
  try {
    stdout = execFileSync("corepack", args, {
      cwd: input.root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    const err = error as Error & { stderr?: Buffer | string; stdout?: Buffer | string };
    const stderr = typeof err.stderr === "string" ? err.stderr : err.stderr?.toString("utf8");
    const out = typeof err.stdout === "string" ? err.stdout : err.stdout?.toString("utf8");
    const detail = [stderr?.trim(), out?.trim(), err.message].filter(Boolean).join("\n");
    throw new Error(`measure:all --live failed while running ${command.join(" ")}\n${detail}`);
  }

  const parsed = parseLastJsonObject(stdout);
  const parsedReportPath = parsed ? stringField(parsed, "reportPath") : undefined;
  const reportPath = parsedReportPath ? resolve(input.root, parsedReportPath) : input.reportPath;
  const observed = readContainedStableJson(input.root, reportPath);
  const bound = bindSystemEvalEvidence(observed.value, {
    source: "l2", before, after: captureMeasurementIdentity(input.root, "system-eval"),
    observedStartedAt, capturedAt: new Date().toISOString()
  });
  writeFileSync(reportPath, `${JSON.stringify(bound)}\n`);
  return {
    reportPath,
    command,
    ...(parsed ? stringField(parsed, "runId") ? { runId: stringField(parsed, "runId") } : {} : {}),
    ...(parsed ? stringField(parsed, "mode") ? { mode: stringField(parsed, "mode") } : {} : {}),
    ...(parsed ? stringField(parsed, "adapter") ? { adapter: stringField(parsed, "adapter") } : {} : {}),
    ...(parsed ? stringField(parsed, "model") ? { model: stringField(parsed, "model") } : {} : {})
  };
}

function collectProvenance(
  options: MeasureAllOptions,
  root: string,
  semantics: Partial<Record<MeasureAllExternalInputSource, MeasureAllInputSemanticProvenance>>,
  git: MeasureAllGitProvenance,
  observedInputs: Partial<Record<MeasureAllExternalInputSource, { bytes: number; mtimeMs?: number; sha256: string }>>,
  executionIdentity: MeasureAllProvenance["executionIdentity"]
): MeasureAllProvenance {
  const resolvedRoot = resolve(root);
  const inputPaths: Array<[MeasureAllExternalInputSource, string | undefined]> = [
    ["l2", options.l2Path],
    ["webBudget", options.webBudgetPath],
    ["coldStart", options.coldStartPath],
    ["hookLatency", options.hookLatencyPath],
    ["benchLatency", options.benchLatencyPath],
    ["frontend", options.frontendPath],
    ["governance", options.governancePath],
    ["measurements", options.measurementsPath]
  ];
  return {
    root: resolvedRoot,
    stamp: options.stamp ?? null,
    git,
    executionIdentity,
    inputs: inputPaths.flatMap(([source, path]) => path
      ? [inputFingerprint(source, path, semantics[source], observedInputs[source])]
      : [])
  };
}

type PresentMeasurementValue = number | boolean;

function presentMeasurementValue(value: number | boolean | null | undefined): PresentMeasurementValue | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return null;
}

function sameMeasurementValue(a: PresentMeasurementValue, b: PresentMeasurementValue): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9;
  return a === b;
}

function hasPresentMeasurementValues(values: Record<string, unknown>): boolean {
  return Object.values(values).some(
    (value) => presentMeasurementValue(value as number | boolean | null | undefined) !== null
  );
}

function inputCoverageWarning(
  source: MeasureAllTruthInputSource,
  path: string | undefined,
  values: Record<string, unknown>
): MeasureAllInputCoverageWarning | null {
  if (!path || hasPresentMeasurementValues(values)) return null;
  const label = sourceCodeVersionLabel(source);
  return {
    source,
    path,
    reason: `${label} report did not map any measurement values; inspect or rerun the report`
  };
}

const REQUIRED_BENCH_LATENCY_CONTEXT_SCENARIOS = [
  "retrieval.mem0-vector-boot",
  "retrieval.host-vector-cache-boot"
];

function recordNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function reportEvidenceQuality(
  source: MeasureAllTruthInputSource,
  report: unknown,
  semantic: MeasureAllInputSemanticProvenance | undefined,
  artifactSha256: string | undefined,
  identityReasons: readonly string[] = []
): MeasureAllEvidenceQuality {
  const root = isRecord(report) ? report : {};
  let sampleCount = 0;
  let minimumSampleCount = 1;
  let additionalConfidence = true;
  if (source === "l2") {
    const profile = isRecord(root.evidenceProfile) ? root.evidenceProfile : undefined;
    sampleCount = recordNumber(profile, "heldOutTaskCount") ?? 0;
    minimumSampleCount = 14;
    additionalConfidence = safeL2ReleaseEvidence(root);
  } else if (source === "webBudget") {
    sampleCount = Array.isArray(root.results) ? root.results.length : 0;
  } else if (source === "coldStart") {
    sampleCount = recordNumber(isRecord(root.warm) ? root.warm : undefined, "n") ?? 0;
    minimumSampleCount = 10;
  } else if (source === "hookLatency") {
    sampleCount = recordNumber(isRecord(root.warm) ? root.warm : undefined, "n") ?? 0;
    minimumSampleCount = 20;
    additionalConfidence = (recordNumber(isRecord(root.hotPath) ? root.hotPath : undefined, "n") ?? 0) >= 100;
  } else if (source === "benchLatency") {
    sampleCount = Array.isArray(root.scenarios)
      ? root.scenarios.filter((scenario) => isRecord(scenario) && scenario.status === "ok").length
      : 0;
    minimumSampleCount = REQUIRED_BENCH_LATENCY_CONTEXT_SCENARIOS.length;
  } else {
    const frontend = isRecord(root.frontend) ? root.frontend : root;
    const evidence = isRecord(frontend?.evidence) ? frontend.evidence : undefined;
    sampleCount = recordNumber(evidence, "expectedFlowCount") ?? recordNumber(frontend, "flowCount") ?? 0;
    minimumSampleCount = 16;
  }
  const codeVersion = semantic?.codeVersion;
  return {
    source,
    metricClass: "release",
    sampleCount,
    minimumSampleCount,
    confidence: sampleCount >= minimumSampleCount && additionalConfidence ? "sufficient" : "insufficient",
    freshness: semantic?.freshness ?? "unknown",
    ...(codeVersion ? { codeVersion } : {}),
    provenance: semantic?.freshness === "fresh" && Boolean(codeVersion) && identityReasons.length === 0 ? "verified" : "missing",
    artifactSha256: artifactSha256 ?? createHash("sha256").update(JSON.stringify(report) ?? "undefined").digest("hex")
  };
}

function safeL2ReleaseEvidence(report: unknown): boolean {
  try { return isL2ReleaseEvidence(report); }
  catch { return false; }
}

function evidenceCoverageWarnings(
  source: MeasureAllTruthInputSource,
  path: string | undefined,
  report: unknown,
  quality: MeasureAllEvidenceQuality
): MeasureAllInputCoverageWarning[] {
  if (!path) return [];
  const warnings: MeasureAllInputCoverageWarning[] = [];
  if (quality.confidence !== "sufficient") {
    warnings.push({
      source,
      path,
      reason: `${sourceCodeVersionLabel(source)} report has ${quality.sampleCount} release samples; minimum is ${quality.minimumSampleCount}`
    });
  }
  if (quality.provenance !== "verified") {
    warnings.push({
      source,
      path,
      reason: `${sourceCodeVersionLabel(source)} report lacks verified current-source provenance`
    });
  }
  if (source === "l2") {
    const root = isRecord(report) ? report : {};
    const profile = isRecord(root.evidenceProfile) ? root.evidenceProfile : undefined;
    const protocol = stringField(profile ?? {}, "protocol");
    const dogfoodTaskCount = recordNumber(profile, "dogfoodTaskCount") ?? 0;
    const minimumDogfoodTasks = 2;
    if (protocol !== "runner-isolated-held-out") {
      warnings.push({ source, path, reason: "L2 report is missing runner-isolated held-out execution provenance" });
    }
    if (dogfoodTaskCount < minimumDogfoodTasks) {
      warnings.push({
        source,
        path,
        reason: `L2 report has ${dogfoodTaskCount} real dogfood tasks; minimum is ${minimumDogfoodTasks}`
      });
    }
    if (!safeL2ReleaseEvidence(root)) {
      warnings.push({ source, path, reason: "L2 report is not the frozen longitudinal release profile" });
    }
  }
  return warnings;
}

export function classifyMeasureAllMetrics(measurement: SystemEvalMeasurement): MeasureAllMetricClassification {
  const releaseKeys = new Set([
    ...SYSTEM_EVAL_SPEC.axes.map((axis) => axis.key),
    ...SYSTEM_EVAL_SPEC.floors.map((floor) => floor.key)
  ]);
  const presentKeys = Object.entries(measurement)
    .filter(([, value]) => presentMeasurementValue(value) !== null)
    .map(([key]) => key)
    .sort();
  return {
    release: presentKeys.filter((key) => releaseKeys.has(key)),
    diagnosticObservability: presentKeys.filter((key) => !releaseKeys.has(key))
  };
}

const SOURCE_COMMANDS: Record<MeasureAllExternalInputSource | "latency", string> = {
  l2: "pnpm --filter @serai/cli dev bench-l2 run --live --json --reportPath reports/bench-l2-live.json",
  webBudget: "pnpm --filter @serai/web build && node apps/web/scripts/check-build-budgets.mjs --json > reports/web-budget.json",
  coldStart: "pnpm --filter @serai/cli build && node apps/cli/scripts/bench-cold-start.mjs --json > reports/bench-cold-start.json",
  hookLatency: "pnpm --filter @serai/cli build && node apps/cli/scripts/bench-hook-latency.mjs --json > reports/bench-hook-latency.json",
  benchLatency: "pnpm --filter @serai/cli dev bench-latency-run --suite standard --json --reportPath reports/bench-latency.json",
  frontend: "pnpm --filter @serai/cli dev bench-frontend-run --webMode build --profiles all --json --reportPath reports/bench-frontend.json",
  governance: "pnpm --filter @serai/bench measure:all --governance reports/governance-eligibility.json --pretty",
  latency: "pnpm --filter @serai/bench measure:all --latency --pretty",
  measurements: "pnpm --filter @serai/bench measure:all --measurements reports/manual-diagnostics.json --pretty"
};

const SOURCE_HARNESSES: Record<MeasureAllExternalInputSource | "latency", string> = {
  l2: "bench-l2 run --live",
  webBudget: "apps/web check-build-budgets.mjs --json",
  coldStart: "apps/cli/scripts/bench-cold-start.mjs --json",
  hookLatency: "apps/cli/scripts/bench-hook-latency.mjs --json",
  benchLatency: "bench-latency-run --suite standard",
  frontend: "bench-frontend-run --webMode build --profiles all",
  governance: "core governance-eligibility report via --governance",
  measurements: "--measurements",
  latency: "micro/latency measureLatencyMicroBench"
};

function commandForSource(source: MeasureAllExternalInputSource | "latency"): string {
  return SOURCE_COMMANDS[source] ?? SOURCE_COMMANDS.measurements ?? "pnpm --filter @serai/bench measure:all --pretty";
}

function harnessForSource(source: MeasureAllExternalInputSource | "latency"): string {
  return SOURCE_HARNESSES[source] ?? SOURCE_HARNESSES.measurements;
}

function sourceForSpecHarness(harness: string): MeasureAllExternalInputSource | "latency" {
  if (harness.includes("bench-l2")) return "l2";
  if (harness.includes("check-build-budgets")) return "webBudget";
  if (harness.includes("bench-cold-start")) return "coldStart";
  if (harness.includes("bench-hook-latency")) return "hookLatency";
  if (harness.includes("bench-latency")) return "benchLatency";
  if (harness.includes("bench-frontend")) return "frontend";
  if (harness.includes("micro/latency")) return "latency";
  return "measurements";
}

function specAxisByKey(key: string): SystemEvalAxis | undefined {
  return SYSTEM_EVAL_SPEC.axes.find((axis) => axis.key === key);
}

function specFloorByKey(key: string): SystemEvalFloor | undefined {
  return SYSTEM_EVAL_SPEC.floors.find((floor) => floor.key === key);
}

function missingEvidenceForKeys(missingAxes: string[], missingFloors: string[]): MeasureAllMissingEvidence[] {
  const grouped = new Map<MeasureAllExternalInputSource | "latency", { keys: string[]; harnesses: Set<string> }>();
  const add = (key: string, harness: string): void => {
    const source = sourceForSpecHarness(harness);
    const existing = grouped.get(source) ?? { keys: [], harnesses: new Set<string>() };
    existing.keys.push(key);
    existing.harnesses.add(harness);
    grouped.set(source, existing);
  };
  for (const key of missingAxes) {
    const axis = specAxisByKey(key);
    if (axis) add(key, axis.harness);
  }
  for (const key of missingFloors) {
    const floor = specFloorByKey(key);
    if (floor) add(key, floor.harness);
  }
  return [...grouped.entries()].map(([source, details]) => ({
    source,
    keys: details.keys,
    harness: [...details.harnesses].join(" + ") || harnessForSource(source),
    command: commandForSource(source)
  }));
}

function buildBlockingReasons(
  commitReady: boolean,
  evaluated: SystemEvalScore,
  inputConflicts: MeasureAllInputConflict[],
  inputFreshnessWarnings: MeasureAllInputFreshnessWarning[],
  inputCoverageWarnings: MeasureAllInputCoverageWarning[],
  admission: SystemEvalAdmission
): string[] {
  if (commitReady) return [];
  const reasons: string[] = [];
  if (evaluated.floorViolations.length > 0) reasons.push(`floor violations: ${evaluated.floorViolations.join(", ")}`);
  if (evaluated.missingAxes.length > 0) reasons.push(`missing axes: ${evaluated.missingAxes.join(", ")}`);
  if (evaluated.missingFloors.length > 0) reasons.push(`missing floors: ${evaluated.missingFloors.join(", ")}`);
  if (inputConflicts.length > 0) reasons.push(`conflicting manual measurements: ${inputConflicts.map((c) => c.key).join(", ")}`);
  if (inputFreshnessWarnings.length > 0) {
    reasons.push(`stale source reports: ${inputFreshnessWarnings.map((w) => `${w.source}`).join(", ")}`);
  }
  if (inputCoverageWarnings.length > 0) {
    reasons.push(`undercovered source reports: ${inputCoverageWarnings.map((w) => `${w.source}`).join(", ")}`);
  }
  for (const obligation of admission.obligations.filter((item) => item.status !== "satisfied")) {
    reasons.push(`unmet evidence obligation ${obligation.id} (${obligation.status}): ${obligation.reasons.join("; ")}`);
  }
  if (reasons.length === 0) reasons.push("commitReady is false");
  return reasons;
}

function buildMeasureAllVerdict(
  mode: MeasureAllVerdictMode,
  commitReady: boolean,
  evaluated: SystemEvalScore,
  blockingReasons: string[]
): MeasureAllVerdict {
  const invalid = evaluated.floorViolations.length > 0 || blockingReasons.some((reason) => reason.includes("conflicting manual") || reason.includes("(failed)"));
  const trust: MeasureAllVerdictTrust = commitReady ? "full-gate" : invalid ? "invalid" : "partial";
  let status: MeasureAllVerdictStatus;
  if (invalid) status = "rejected";
  else if (commitReady && mode === "release") status = "release-ready";
  else if (commitReady && mode === "candidate") status = "candidate-ready";
  else if (commitReady) status = "steering-ready";
  else if (mode === "release") status = "release-blocked";
  else if (mode === "candidate") status = "candidate-incomplete";
  else status = "steering-only";

  const reasons = blockingReasons.length > 0
    ? blockingReasons
    : mode === "steering"
      ? ["full gate is present; score can be used beyond steering mode"]
      : [];

  return {
    mode,
    status,
    trust,
    commitReady,
    floorsOk: evaluated.floorsOk,
    reasons
  };
}

function buildWorstAxisExplanation(evaluated: SystemEvalScore): MeasureAllWorstAxisExplanation | null {
  if (!evaluated.worstAxisKey) return null;
  const axis = specAxisByKey(evaluated.worstAxisKey);
  const scoreAxis = evaluated.axes.find((item) => item.key === evaluated.worstAxisKey);
  if (!axis || !scoreAxis) return null;
  const source = sourceForSpecHarness(axis.harness);
  return {
    key: axis.key,
    label: axis.label,
    value: scoreAxis.value,
    progress: scoreAxis.progress,
    harness: axis.harness,
    command: commandForSource(source)
  };
}

function buildNextActions(
  missingEvidence: MeasureAllMissingEvidence[],
  worstAxis: MeasureAllWorstAxisExplanation | null,
  blockingReasons: string[]
): string[] {
  const actions: string[] = [];
  for (const evidence of missingEvidence) {
    actions.push(`Fill ${evidence.keys.join(", ")} via: ${evidence.command}`);
  }
  if (blockingReasons.some((reason) => reason.includes("stale source reports"))) {
    actions.push("Rerun stale reports on the current clean git HEAD before trusting release mode.");
  }
  if (blockingReasons.some((reason) => reason.includes("undercovered source reports"))) {
    actions.push("Rerun undercovered reports with the full-gate flags instead of route/API/source-limited smoke settings.");
  }
  if (blockingReasons.some((reason) => reason.includes("conflicting manual"))) {
    actions.push("Remove conflicting --measurements values or regenerate the source report that owns the key.");
  }
  if (blockingReasons.some((reason) => reason.includes("floor violations"))) {
    actions.push("Fix the failing floor before optimizing the composite score.");
  }
  if (worstAxis) actions.push(`Attack worst present axis ${worstAxis.key}; current progress ${worstAxis.progress === null ? "n/a" : worstAxis.progress.toFixed(4)}.`);
  return [...new Set(actions)];
}

function buildMeasureAllExplain(
  verdict: MeasureAllVerdict,
  evaluated: SystemEvalScore,
  blockingReasons: string[],
  sources: MeasureAllSources,
  l0Diagnostics: L0DiagnosticAdmission
): MeasureAllExplain {
  const missingEvidence = missingEvidenceForKeys(evaluated.missingAxes, evaluated.missingFloors);
  const worstAxis = buildWorstAxisExplanation(evaluated);
  const nextActions = buildNextActions(missingEvidence, worstAxis, blockingReasons);
  const summary = verdict.commitReady
    ? `${verdict.mode} verdict ${verdict.status}: full gate is fresh and complete.`
    : `${verdict.mode} verdict ${verdict.status}: release composite is withheld because ${blockingReasons[0] ?? "required evidence is incomplete"}; diagnosticScore remains available for steering.`;
  return {
    summary: `${summary} L0 diagnostic coverage ${l0Diagnostics.status}: ${l0Diagnostics.discriminatingClaimIds.length}/${l0Diagnostics.expectedClaimCount} subsystem claims measured, ${l0Diagnostics.incompleteClaimIds.length} missing, ${l0Diagnostics.failedClaimIds.length} failed, ${l0Diagnostics.knownGapScenarioIds.length} known gaps. Corpus quality ${l0Diagnostics.corpusQualityStatus}.`,
    l0Diagnostics: { status: l0Diagnostics.status, measuredClaims: l0Diagnostics.discriminatingClaimIds.length, expectedClaims: l0Diagnostics.expectedClaimCount,
      missingMechanisms: l0Diagnostics.incompleteClaimIds, failedMechanisms: l0Diagnostics.failedClaimIds, knownGapScenarios: l0Diagnostics.knownGapScenarioIds, command: "pnpm measure:system" },
    blockingReasons,
    nextActions: l0Diagnostics.status === "COMPLETE" ? nextActions : [...nextActions, "Run pnpm measure:system for the registered subsystem contrast diagnostics; the release scalar alone does not certify those mechanisms."],
    missingEvidence,
    worstAxis,
    sourceCommands: { ...SOURCE_COMMANDS },
    contextQuality: {
      status: sources.benchLatency ? "covered" : "missing",
      requiredBenchLatencyScenarios: REQUIRED_BENCH_LATENCY_CONTEXT_SCENARIOS,
      command: commandForSource("benchLatency")
    }
  };
}

/**
 * Resolve the repo root the perf collectors expect (the dir containing
 * `packages/bench/corpus/perf`). The collectors are repo-root-relative, but the
 * operator note runs bench commands from `packages/bench` — so walk up from
 * `start` to find the marker, falling back to `start` if none is found.
 */
export function resolveRepoRoot(start: string = process.cwd()): string {
  let dir = start;
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, "packages/bench/corpus/perf"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

function defaultExecutionRootMatches(root: string): boolean {
  try {
    const requested = realpathSync(root);
    const executing = realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)));
    const coreRoot = realpathSync(join(requested, "packages/core"));
    const coreEntry = realpathSync(fileURLToPath(import.meta.resolve("@serai/core")));
    return requested === executing && coreEntry.startsWith(`${coreRoot}/`);
  } catch { return false; }
}

/**
 * Assemble the flat measurement and run the frozen scorer. Pure given the
 * options and an optional injected reader/probes (tests inject synthetic
 * fixtures + deterministic probes; the CLI uses real fs + real micro-benches).
 */
export function runMeasureAll(
  options: MeasureAllOptions,
  deps: {
    readJson?: (path: string) => unknown;
    /** Raw report bytes for hermetic tests; production always stable-reads the file itself. */
    readInputBytes?: (path: string) => Buffer;
    liveL2?: MeasureAllLiveL2Runner;
    token?: () => { meanTokens: number; medianTokens: number; allSurvived: boolean };
    latency?: () => { p50Ms: number };
    perf?: (root: string) => ReturnType<typeof collectPerfEvidence>;
    /**
     * Attribution runner — injectable so tests stay deterministic. Defaults to
     * the real `runAttribution`. Receives the already-collected perf evidence +
     * latency result as bridge deps so it never double-collects.
     */
    attribution?: typeof runAttribution;
    /** Live-paths builder — injectable for tests. Defaults to buildLivePaths. */
    buildLivePaths?: typeof buildLivePaths;
    /** Git provenance probe — injectable for tests. Defaults to `git rev-parse HEAD`. */
    git?: (root: string) => MeasureAllGitProvenance;
    /** Current local build-artifact reader. Tests inject a hermetic `.next` tree. */
    readArtifact?: (artifactPath: string) => Buffer;
    /** Current app-input/output provenance verifier. Tests inject a hermetic producer result. */
    verifyWebBuildProvenance?: (root: string) => WebBuildProvenanceVerification;
    /** Input bytes before/after local collection; tests provide hermetic identities. */
    captureIdentity?: typeof captureMeasurementIdentity;
    captureFrontendBuild?: typeof captureFrontendBuildIdentity;
    /** Independent admission clock; an output --stamp never makes stale evidence fresh. */
    now?: () => Date;
    /** Refuse --root pointing at bytes other than the executing bench/core. */
    executionRootMatches?: (root: string) => boolean;
    /** Expected route/API identities discovered independently from current app source. */
    frontendCohort?: (root: string) => SystemEvalFrontendCohort;
  } = {}
): MeasureAllOutput {
  const read = deps.readJson;
  const root = resolve(options.root ?? resolveRepoRoot());
  const captureIdentity = deps.captureIdentity ?? captureMeasurementIdentity;
  const identityBefore = captureIdentity(root, "system-eval");
  const admissionNow = deps.now ?? (() => new Date());
  const systemMeasure = options.systemMeasurePath ? readOfflineSystemEvidence(root, options.systemMeasurePath, admissionNow()) : null;
  const currentGit = (deps.git ?? gitProvenance)(root);
  if (options.live && options.l2Path) {
    throw new Error("measure:all --live writes its own L2 report; use --live-report-path instead of combining --live with --l2.");
  }

  // (1) Inner-loop micro probes.
  const token = (deps.token ?? measureTokenMicroBench)();
  const latencyFn = deps.latency ?? measureLatencyMicroBench;
  const latency = options.latency ? latencyFn() : null;

  // (2) Perf collectors — cheap system metrics (flattened via whitelist) + flat floors.
  const perf = (deps.perf ?? collectPerfEvidence)(root);
  const quality = normalizeQualityEvidence(perf);
  const perfAxes = flattenCaptureMetrics(perf.metrics);
  const perfFloors: FlatMeasurement = {};
  for (const [k, v] of Object.entries(quality.floors)) {
    perfFloors[k] = v;
  }

  const inputSemantics: Partial<Record<MeasureAllExternalInputSource, MeasureAllInputSemanticProvenance>> = {};
  const observedInputs: Partial<Record<MeasureAllExternalInputSource, { bytes: number; mtimeMs?: number; sha256: string }>> = {};
  const inputFreshnessWarnings: MeasureAllInputFreshnessWarning[] = [];
  const inputReadFailures: Partial<Record<MeasureAllExternalInputSource, string>> = {};
  const readInput = (source: MeasureAllExternalInputSource, path: string): unknown => {
    let report: unknown;
    if (read) {
      const injectedReport = read(path);
      const rawBytes = deps.readInputBytes?.(path) ?? Buffer.from(JSON.stringify(injectedReport) ?? "null");
      const parsedFromBytes = JSON.parse(rawBytes.toString("utf8")) as unknown;
      const serializableReport = JSON.parse(JSON.stringify(injectedReport) ?? "null") as unknown;
      if (stableJsonValue(parsedFromBytes) !== stableJsonValue(serializableReport)) {
        throw new Error(`measure:all parsed report does not match stable raw bytes: ${path}`);
      }
      report = parsedFromBytes;
      observedInputs[source] = { bytes: rawBytes.length, sha256: sha256Bytes(rawBytes) };
    } else {
      let observation: ReturnType<typeof readContainedStableJson>;
      try { observation = readContainedStableJson(root, path); }
      catch (error) {
        // Missing or malformed source output is an unmet evidence obligation.
        // Path containment, symlink and changing-file refusals still abort the read.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        inputReadFailures[source] = error instanceof SyntaxError
          ? "Supplied source report is malformed JSON; available measurements remain diagnostic"
          : "Supplied source report is unavailable; available measurements remain diagnostic";
        return undefined;
      }
      report = observation.value;
      observedInputs[source] = {
        bytes: observation.bytes,
        mtimeMs: observation.mtimeMs,
        sha256: observation.sha256
      };
    }
    const semantic = semanticProvenance(source, report, currentGit);
    if (semantic) {
      inputSemantics[source] = semantic;
      const warning = inputFreshnessWarning(source, path, semantic);
      // Governance remains diagnostic-only: preserve declared freshness in
      // provenance, but never let that diagnostic source block commitReady.
      if (warning && source !== "governance") inputFreshnessWarnings.push(warning);
    }
    return report;
  };

  // (3) External $$ truth reports. `--live` is explicit opt-in for the paid L2
  // runner; every other source remains report-ingest only.
  const liveL2 = options.live
    ? (deps.liveL2 ?? defaultLiveL2Runner)({
        root,
        reportPath: resolveLiveL2ReportPath(root, options),
        options
      })
    : null;
  const effectiveOptions = liveL2 ? { ...options, l2Path: liveL2.reportPath } : options;
  const rawL2 = effectiveOptions.l2Path ? readInput("l2", effectiveOptions.l2Path) : undefined;
  const rawWebBudget = effectiveOptions.webBudgetPath ? readInput("webBudget", effectiveOptions.webBudgetPath) : undefined;
  const rawColdStart = effectiveOptions.coldStartPath ? readInput("coldStart", effectiveOptions.coldStartPath) : undefined;
  const rawHookLatency = effectiveOptions.hookLatencyPath ? readInput("hookLatency", effectiveOptions.hookLatencyPath) : undefined;
  const rawBenchLatency = effectiveOptions.benchLatencyPath ? readInput("benchLatency", effectiveOptions.benchLatencyPath) : undefined;
  const rawFrontend = effectiveOptions.frontendPath ? readInput("frontend", effectiveOptions.frontendPath) : undefined;
  const rawGovernance = effectiveOptions.governancePath ? readInput("governance", effectiveOptions.governancePath) : undefined;
  const captureFrontendBuild = deps.captureFrontendBuild ?? captureFrontendBuildIdentity;
  const frontendBuildBefore = rawFrontend === undefined ? undefined : captureFrontendBuild(root);
  const identityReasons: Partial<Record<SystemEvalEvidenceSource, readonly string[]>> = {};
  for (const [source, report] of [
    ["l2", rawL2], ["coldStart", rawColdStart], ["hookLatency", rawHookLatency],
    ["benchLatency", rawBenchLatency], ["frontend", rawFrontend]
  ] as const) {
    identityReasons[source] = [
      ...assessSystemEvalEvidence(report, {
        source, currentIdentity: identityBefore, now: admissionNow(),
        ...(source === "frontend" ? { currentFrontendBuild: frontendBuildBefore } : {})
      }),
      ...(inputReadFailures[source] ? [inputReadFailures[source]!] : []),
      ...(options.producerEvidenceFailures?.[source] ?? [])
    ];
  }
  identityReasons.webBudget = [
    ...(inputReadFailures.webBudget ? [inputReadFailures.webBudget] : []),
    ...(options.producerEvidenceFailures?.webBudget ?? [])
  ];
  const l2 = rawL2 === undefined ? {} : mapL2Report(rawL2);
  const webBudgetVerification = rawWebBudget === undefined
    ? { warnings: [] }
    : verifyWebBudgetReport(rawWebBudget, root, {
        ...(deps.readArtifact ? { readArtifact: deps.readArtifact } : {}),
        ...(deps.verifyWebBuildProvenance ? { verifyProvenance: deps.verifyWebBuildProvenance } : {}),
        ...(observedInputs.webBudget?.sha256 ? { reportSha256: observedInputs.webBudget.sha256 } : {})
      });
  const webBudgetArtifactWarnings: MeasureAllInputCoverageWarning[] = webBudgetVerification.warnings.map((reason) => ({
    source: "webBudget",
    path: effectiveOptions.webBudgetPath ?? "<missing-web-budget-path>",
    reason
  }));
  const webBudget = webBudgetVerification.value === undefined
    ? {}
    : { web_first_load_js_kb: webBudgetVerification.value };
  const coldStart = rawColdStart === undefined ? {} : mapColdStartReport(rawColdStart);
  const hookLatency = rawHookLatency === undefined ? {} : mapHookLatencyReport(rawHookLatency);
  const benchLatency = rawBenchLatency === undefined ? {} : mapBenchLatencyReport(rawBenchLatency);
  const frontend = rawFrontend === undefined ? {} : mapFrontendReport(rawFrontend);
  const governance = rawGovernance === undefined ? {} : mapGovernanceReport(rawGovernance);
  const evidenceInputs: Array<[MeasureAllTruthInputSource, string | undefined, unknown, Record<string, unknown>]> = [
    ["l2", effectiveOptions.l2Path, rawL2, l2],
    ["webBudget", effectiveOptions.webBudgetPath, rawWebBudget, webBudget],
    ["coldStart", effectiveOptions.coldStartPath, rawColdStart, coldStart],
    ["hookLatency", effectiveOptions.hookLatencyPath, rawHookLatency, hookLatency],
    ["benchLatency", effectiveOptions.benchLatencyPath, rawBenchLatency, benchLatency],
    ["frontend", effectiveOptions.frontendPath, rawFrontend, frontend]
  ];
  const inputCoverageWarnings: MeasureAllInputCoverageWarning[] = evidenceInputs.flatMap(
    ([source, path, report, values]) => {
      const mapped = inputCoverageWarning(source, path, values);
      const quality = path
        ? reportEvidenceQuality(source, report, inputSemantics[source], observedInputs[source]?.sha256, identityReasons[source])
        : undefined;
      return [
        ...(mapped ? [mapped] : []),
        ...(quality ? evidenceCoverageWarnings(source, path, report, quality) : [])
      ];
    }
  );
  inputCoverageWarnings.push(...webBudgetArtifactWarnings);

  const measurement: SystemEvalMeasurement = {};
  const measurementSources = new Map<string, string>();
  const mergeMeasurement = (source: string, values: SystemEvalMeasurement, overwrite = true): void => {
    for (const [key, value] of Object.entries(values)) {
      if (presentMeasurementValue(value) === null) continue;
      const incumbent = presentMeasurementValue(measurement[key]);
      if (!overwrite && incumbent !== null) continue;
      measurement[key] = value;
      measurementSources.set(key, source);
    }
  };

  mergeMeasurement("micro", {
    token_micro_mean: token.meanTokens,
    token_micro_median: token.medianTokens,
    token_micro_survived: token.allSurvived,
    ...(latency ? { latency_micro_p50: latency.p50Ms } : {})
  });
  const trustworthyPerfAxes = { ...perfAxes };
  // The web axis is release evidence only when a verified build-budget report
  // supplies it. Perf collector paths/labels alone never attest current bytes.
  delete trustworthyPerfAxes.web_first_load_js_kb;
  mergeMeasurement("perf", { ...trustworthyPerfAxes, ...perfFloors });
  // The first executed must-survive observation remains visible. A later
  // quality collector cannot turn its failure into a passing boolean.
  measurement.token_micro_survived = token.allSurvived;
  measurementSources.set("token_micro_survived", "micro");
  mergeMeasurement("l2", l2);
  mergeMeasurement("webBudget", webBudget);
  mergeMeasurement("coldStart", coldStart);
  mergeMeasurement("hookLatency", hookLatency);
  mergeMeasurement("benchLatency", benchLatency);
  mergeMeasurement("frontend", frontend);
  mergeMeasurement("governance", governance);

  // (4) Explicit flat measurements fill gaps only. A conflicting manual value
  // means the aggregate can still be inspected, but cannot be an accept gate.
  const rawOverrides = options.measurementsPath ? readInput("measurements", options.measurementsPath) : {};
  const overrides = isRecord(rawOverrides) ? rawOverrides as SystemEvalMeasurement : {};
  if (options.measurementsPath && !isRecord(rawOverrides) && !inputReadFailures.measurements) {
    inputReadFailures.measurements = "Supplied measurements must be a flat observation object";
  }
  const inputConflicts: MeasureAllInputConflict[] = [];
  let measurementsContributed = false;
  const sourceRequiredKeys = new Set<string>(SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS);
  const frontendFullGateKeys = new Set<string>(FRONTEND_FULL_GATE_MEASUREMENT_KEYS);
  for (const [key, attemptedRaw] of Object.entries(overrides)) {
    const attemptedValue = presentMeasurementValue(attemptedRaw);
    if (attemptedValue === null) continue;
    const incumbentValue = presentMeasurementValue(measurement[key]);
    if (incumbentValue === null) {
      // No source-backed value yet. A full-gate axis/floor is source-required:
      // raw --measurements may never SATISFY it (only a collector/harness truth
      // report can), so reject the fabricated fill and warn. --measurements stays
      // a gap-filler for NON-spec diagnostic keys.
      if (sourceRequiredKeys.has(key)) {
        inputCoverageWarnings.push({
          source: "measurements",
          path: options.measurementsPath ?? "<inline>",
          reason: frontendFullGateKeys.has(key)
            ? `${key} must come from a full-gate --frontend report, not raw --measurements`
            : `${key} must come from a source-backed truth report, not raw --measurements`
        });
        continue;
      }
      measurement[key] = attemptedRaw;
      measurementSources.set(key, "measurements");
      measurementsContributed = true;
    } else if (!sameMeasurementValue(incumbentValue, attemptedValue)) {
      inputConflicts.push({
        key,
        source: "measurements",
        incumbentSource: measurementSources.get(key) ?? "unknown",
        incumbentValue,
        attemptedValue
      });
    }
  }

  for (const [source, reason] of Object.entries(inputReadFailures)) {
    if (source === "governance") continue;
    inputCoverageWarnings.push({
      source: source as MeasureAllExternalInputSource,
      path: source === "measurements" ? options.measurementsPath! : evidenceInputs.find(([name]) => name === source)?.[1] ?? "<unavailable>",
      reason
    });
  }
  const evaluated = computeSystemEval(measurement);
  // Keep diagnostic conflicts auditable in output, but only release-source
  // conflicts may invalidate the accept gate.
  const blockingInputConflicts = inputConflicts.filter(
    (conflict) => conflict.incumbentSource !== "governance"
  );

  // (5) Live delay-attribution — REUSING the perf evidence + latency result we
  // already computed (passed as bridge deps so we never double-collect). ON by
  // default; `--no-attribution` skips it, `--no-persist` computes without
  // writing history. Pure given injected deps.
  const nativeReports = {
    l2: rawL2, webBudget: rawWebBudget, coldStart: rawColdStart, hookLatency: rawHookLatency,
    benchLatency: rawBenchLatency, frontend: rawFrontend
  };
  type FinalEvidence = {
    identityAfter: MeasurementInputIdentity;
    stability: ReturnType<typeof compareMeasurementIdentity>;
    admission: SystemEvalAdmission;
    interpretationContext: MeasurementInterpretationContext;
  };
  let finalEvidence: FinalEvidence | undefined;
  const finalizeEvidence = (): FinalEvidence => {
    if (finalEvidence) return finalEvidence;
    let frontendCohort: SystemEvalFrontendCohort | undefined;
    if (identityBefore.errors.length === 0 && rawFrontend !== undefined) {
      try {
        frontendCohort = deps.frontendCohort?.(root);
        if (!frontendCohort) {
          const routes = discoverFrontendRoutes(root);
          frontendCohort = { routes, probes: discoverFrontendApiProbes(routes), scope: SYSTEM_EVAL_FRONTEND_SCOPE };
        }
      } catch { /* The admission obligation reports unavailable independent route evidence. */ }
    }
    const frontendBuildAfter = rawFrontend === undefined ? undefined : captureFrontendBuild(root);
    if (rawFrontend !== undefined) {
      identityReasons.frontend = [...new Set([
        ...(identityReasons.frontend ?? []),
        ...assessSystemEvalEvidence(rawFrontend, {
          source: "frontend", currentIdentity: identityBefore, currentFrontendBuild: frontendBuildAfter, now: admissionNow()
        }),
        ...(frontendBuildBefore?.digest !== frontendBuildAfter?.digest
          ? ["Frontend production build changed during report admission"] : [])
      ])];
    }
    // Include independent cohort discovery and the existing attribution-only
    // latency observation in the final snapshot, before any history is persisted.
    const identityAfter = captureIdentity(root, "system-eval");
    const stability = compareMeasurementIdentity(identityBefore, identityAfter);
    const localIdentityReasons = [...stability.reasons];
    if (!(deps.executionRootMatches ?? defaultExecutionRootMatches)(root)) localIdentityReasons.push("the executing bench/core modules do not belong to the requested measurement root");
    if (identityBefore.profileId !== "system-eval" || identityAfter.profileId !== "system-eval") localIdentityReasons.push("local probes used a foreign measurement input profile");
    if (identityBefore.git.dirty !== false || identityAfter.git.dirty !== false) localIdentityReasons.push("release evidence requires an identified clean candidate; dirty local measurements remain diagnostic");
    if (identityBefore.git.head !== currentGit.head || identityAfter.git.head !== currentGit.head || currentGit.dirty) localIdentityReasons.push("local measurement input identity and git provenance disagree or the candidate is dirty");
    for (const source of ["micro", "latency", "quality"] as const) identityReasons[source] = localIdentityReasons;
    const admission = assessSystemEvalAdmission({
      reports: nativeReports, mapped: { l2, webBudget, coldStart, hookLatency, benchLatency, frontend },
      measurement, token, latency, quality, identityReasons, frontendCohort
    });
    const interpretationContext = measurementInterpretationContext(root, quality, identityAfter, nativeReports, {
      stable: localIdentityReasons.length === 0, identityReasons, admission, frontendCohort
    });
    finalEvidence = { identityAfter, stability, admission, interpretationContext };
    return finalEvidence;
  };
  const attribution = options.noAttribution ? null : buildAttribution(
    effectiveOptions, root, perf, latency, latencyFn, inputFreshnessWarnings, deps,
    () => finalizeEvidence().interpretationContext,
    { coldStart: rawColdStart, hookLatency: rawHookLatency }
  );
  const { identityAfter, stability, admission, interpretationContext } = finalizeEvidence();
  const evidenceQuality = evidenceInputs.flatMap(([source, path, report]) =>
    path ? [reportEvidenceQuality(source, report, inputSemantics[source], observedInputs[source]?.sha256, identityReasons[source])] : []
  );

  const commitReady =
    evaluated.commitReady && admission.complete &&
    blockingInputConflicts.length === 0 &&
    inputFreshnessWarnings.length === 0 &&
    inputCoverageWarnings.length === 0;
  const sources: MeasureAllSources = {
    micro: { token: true, latency: latency !== null },
    perf: true,
    l2: hasPresentMeasurementValues(l2),
    webBudget: hasPresentMeasurementValues(webBudget),
    coldStart: hasPresentMeasurementValues(coldStart),
    hookLatency: hasPresentMeasurementValues(hookLatency),
    benchLatency: hasPresentMeasurementValues(benchLatency),
    frontend: hasPresentMeasurementValues(frontend),
    governance: hasPresentMeasurementValues(governance),
    measurements: measurementsContributed
  };
  const blockingReasons = buildBlockingReasons(
    commitReady,
    evaluated,
    blockingInputConflicts,
    inputFreshnessWarnings,
    inputCoverageWarnings,
    admission
  );
  const verdict = buildMeasureAllVerdict(options.verdictMode ?? "steering", commitReady, evaluated, blockingReasons);
  const explain = buildMeasureAllExplain(verdict, evaluated, blockingReasons, sources, quality.l0DiagnosticAdmission);

  return {
    schemaVersion: "serai.system-eval-report.v1",
    systemMeasure,
    admission,
    interpretation: createSystemEvalInterpretation(measurement, interpretationContext),
    score: commitReady ? evaluated.score : null,
    diagnosticScore: evaluated.score,
    floorsOk: evaluated.floorsOk,
    commitReady,
    verdict,
    explain,
    presentAxisCount: evaluated.presentAxisCount,
    missingAxes: evaluated.missingAxes,
    missingFloors: evaluated.missingFloors,
    floorViolations: evaluated.floorViolations,
    worstAxisKey: evaluated.worstAxisKey,
    axes: evaluated.axes.map((a) => ({
      key: a.key,
      present: a.present,
      value: a.value,
      progress: a.progress
    })),
    measurement: normalizeSystemEvalMeasurement(measurement),
    inputConflicts,
    inputReadFailures,
    inputFreshnessWarnings,
    inputCoverageWarnings,
    quality,
    sources,
    metricClasses: classifyMeasureAllMetrics(measurement),
    evidenceQuality,
    provenance: collectProvenance(effectiveOptions, root, inputSemantics, currentGit, observedInputs, { before: identityBefore, after: identityAfter, ...stability }),
    live: liveL2 ? { l2: liveL2 } : null,
    attribution
  };
}

function measurementInterpretationContext(
  root: string,
  quality: MeasureAllQualityEvidence,
  identity: MeasurementInputIdentity,
  reports: Partial<Record<SystemEvalTruthSource, unknown>>,
  safety: MeasureAllHistorySafety
): MeasurementInterpretationContext {
  return captureMeasureAllHistoryContext(root, quality, identity, reports, safety);
}

/** How many ranked causes the compact attribution summary surfaces. */
export const ATTRIBUTION_TOP_N = 3;

/**
 * Run the attribution layer reusing measure-all's already-collected perf
 * evidence + latency result (so the bridge never re-runs them). The bridge's
 * latency probe is fed the already-computed p50 when `--latency` produced one,
 * else the injected/real latency fn (computed once, here). Returns a compact
 * summary + the full rendered report.
 */
function buildAttribution(
  options: MeasureAllOptions,
  root: string,
  perf: ReturnType<typeof collectPerfEvidence>,
  latency: { p50Ms: number } | null,
  latencyFn: () => { p50Ms: number },
  inputFreshnessWarnings: MeasureAllInputFreshnessWarning[],
  deps: {
    attribution?: typeof runAttribution;
    buildLivePaths?: typeof buildLivePaths;
  },
  interpretation: () => MeasurementInterpretationContext,
  reports: { coldStart?: unknown; hookLatency?: unknown }
): MeasureAllAttribution {
  const build = deps.buildLivePaths ?? buildLivePaths;
  const runAttr = deps.attribution ?? runAttribution;
  const freshColdStartPath = attributionInputPath(options.coldStartPath, "coldStart", inputFreshnessWarnings);
  const freshHookLatencyPath = attributionInputPath(options.hookLatencyPath, "hookLatency", inputFreshnessWarnings);
  // Source handles resolve only to the exact objects already stable-read for
  // scoring. Distinct handles also preserve each observation when callers use
  // the same filename for two report kinds. There is no filesystem fallback.
  const capturedInputs = new Map<string, unknown>([
    ["captured:coldStart", reports.coldStart], ["captured:hookLatency", reports.hookLatency]
  ]);
  // Reuse the already-collected perf + latency so we do NOT double-collect: the
  // bridge's perf dep returns the captured evidence, and its latency dep returns
  // the p50 we already measured (or measures once if --latency wasn't set).
  const live = build(
    {
      root,
      ...(freshColdStartPath && reports.coldStart !== undefined ? { coldStartPath: "captured:coldStart" } : {}),
      ...(freshHookLatencyPath && reports.hookLatency !== undefined ? { hookLatencyPath: "captured:hookLatency" } : {})
    },
    {
      perf: () => perf,
      latency: latency ? () => latency : latencyFn,
      readJson: (path) => capturedInputs.get(path)
    }
  );

  // buildLivePaths may perform the existing attribution-only latency probe.
  // Capture/check its final input identity before any history is persisted.
  const finalInterpretation = interpretation();
  const stamp = options.stamp ?? new Date().toISOString();
  const result: AttributionRunResult = runAttr({
    paths: live.paths,
    capturedAt: stamp,
    root,
    noPersist: options.noPersist === true,
    interpretation: { ...finalInterpretation, inputMode: "live" }
  });

  const cmp = result.comparison;
  const pathMoves = cmp.hasPrevious
    ? cmp.pathDeltas
        .filter((d) => Math.abs(d.deltaMs) > 0.05)
        .map((d) => `path ${d.path} ${d.deltaMs > 0 ? "+" : ""}${d.deltaMs.toFixed(1)}ms`)
    : [];
  const regressions = cmp.regressions.map(
    (r) => `${r.path}/${r.stage} <${r.cause}>: +${r.deltaMs.toFixed(1)}ms`
  );

  return {
    totalMs: result.ledger.totalMs,
    rankedCauses: result.ledger.rankedCauses.slice(0, ATTRIBUTION_TOP_N),
    antipatterns: result.ledger.antipatterns,
    comparison: {
      hasPrevious: cmp.hasPrevious,
      prevCapturedAt: cmp.prevCapturedAt,
      totalMsDelta: cmp.totalMsDelta,
      comparability: cmp.comparability,
      pathMoves,
      regressions
    },
    sources: live.sources,
    historyPath: result.historyPath,
    report: result.report
  };
}

function attributionInputPath(
  path: string | undefined,
  source: "coldStart" | "hookLatency",
  warnings: MeasureAllInputFreshnessWarning[]
): string | undefined {
  if (!path) return undefined;
  return warnings.some((warning) => warning.source === source && warning.path === path) ? undefined : path;
}

export function measureAllExitCode(options: MeasureAllOptions, output: MeasureAllOutput): number {
  return (options.verdictMode ?? "steering") === "release" && !output.commitReady ? 1 : 0;
}

function main(): void {
  const options = parseMeasureAllArgs(process.argv.slice(2));
  const out = runMeasureAll(options);
  const summary = {
    schemaVersion: out.schemaVersion,
    systemMeasure: out.systemMeasure,
    admission: out.admission,
    interpretation: out.interpretation,
    measurement: out.measurement,
    score: out.score === null ? null : Number(out.score.toFixed(5)),
    diagnosticScore: Number(out.diagnosticScore.toFixed(5)),
    floorsOk: out.floorsOk,
    commitReady: out.commitReady,
    verdict: out.verdict,
    explain: out.explain,
    presentAxisCount: out.presentAxisCount,
    worstAxisKey: out.worstAxisKey,
    floorViolations: out.floorViolations,
    inputConflicts: out.inputConflicts,
    inputReadFailures: out.inputReadFailures,
    inputFreshnessWarnings: out.inputFreshnessWarnings,
    inputCoverageWarnings: out.inputCoverageWarnings,
    metricClasses: out.metricClasses,
    evidenceQuality: out.evidenceQuality,
    missingAxes: out.missingAxes,
    missingFloors: out.missingFloors,
    axes: out.axes
      .filter((a) => a.present)
      .map((a) => ({ key: a.key, value: a.value, progress: a.progress === null ? null : Number(a.progress.toFixed(4)) })),
    quality: out.quality,
    sources: out.sources,
    provenance: out.provenance,
    live: out.live,
    // Short attribution block: hub total, top-3 causes, any regression/move lines.
    attribution: out.attribution
      ? {
          totalMs: Number(out.attribution.totalMs.toFixed(3)),
          topCauses: out.attribution.rankedCauses.map((c) => ({
            cause: c.cause,
            ms: Number(c.ms.toFixed(3)),
            pctOfHub: Number(c.pctOfHub.toFixed(4)),
            ...(c.knownAntipattern ? { antipatternIn: c.antipatternPaths } : {})
          })),
          antipatterns: out.attribution.antipatterns.map((a) => `${a.cause} (${a.path})`),
          pathMoves: out.attribution.comparison.pathMoves,
          regressions: out.attribution.comparison.regressions,
          sources: out.attribution.sources,
          historyPath: out.attribution.historyPath,
          comparability: out.attribution.comparison.comparability
        }
      : null
  };
  const json = JSON.stringify(summary, null, options.pretty ? 2 : 0);
  if (options.outPath) writeFileSync(options.outPath, `${json}\n`);
  // eslint-disable-next-line no-console
  console.log(json);
  process.exitCode = measureAllExitCode(options, out);
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("measure-all.ts") || invokedPath.endsWith("measure-all.js")) {
  main();
}
