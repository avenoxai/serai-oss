import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { protectedArtifactHashes } from "./goal.js";
import { collectPerfEvidence } from "./collectors/index.js";
import {
  PERF_CAPTURE_SCHEMA_VERSION,
  PERF_WEB_METRIC_KEY,
  perfProfileRequiresRuntimeEvidence,
  type PerfCapture,
  type PerfCollectorEvidence,
  type PerfGoal,
  type PerfMetricProvenance,
  type PerfQualityEvidence,
  type PerfRejectedMetricOverride
} from "./types.js";
import { hasPerfWebMetricEvidenceShape, verifyWebBudgetReport, type WebBudgetVerificationDeps } from "./web-build-evidence.js";
import { readContainedStableJson, stableJsonValue } from "./report-reader.js";
import { databaseExecutionContract, validateDatabaseExecutionObservation } from "../../system-measure/database.js";

export interface PerfCaptureInput {
  goal: PerfGoal;
  ref: string;
  profile: string;
  root?: string;
  databaseFixture?: boolean;
  metrics?: Record<string, number>;
  quality?: Partial<PerfQualityEvidence>;
  collectors?: Record<string, PerfCollectorEvidence>;
  /**
   * Provenance for caller-supplied `metrics`. A raw override has UNKNOWN provenance, so
   * anything not declared here is recorded as `structural` and cannot satisfy a goal
   * metric that requires a measurement (W-36-3).
   */
  metricProvenance?: Record<string, PerfMetricProvenance>;
  /**
   * LIVE per-trace store-read count (SupabaseHubStore.readCount / drainStoreReadCount)
   * captured around a real hydration. Threaded to the context collector so
   * `context.mcp.hydration_reads` is a measurement; without it, a runtime-evidence
   * profile omits that metric entirely rather than scoring the structural estimate.
   */
  measuredReadCount?: number;
  artifactPaths?: string[];
  webBudgetReport?: { path: string; report?: unknown };
}

export interface PerfCaptureDeps extends WebBudgetVerificationDeps {
  collect?: typeof collectPerfEvidence;
  verifyWebReport?: typeof verifyWebBudgetReport;
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fileHashIfExists(path: string): string | undefined {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
}

export function defaultPerfEnvFingerprint(root = process.cwd()): Record<string, string> {
  const lockHash = fileHashIfExists(join(root, "pnpm-lock.yaml")) ?? "missing";
  const cpu = cpus()[0];
  return {
    os: `${platform()} ${release()}`,
    arch: arch(),
    node: process.versions.node,
    cpu: cpu ? `${cpu.model}:${cpu.speed}` : "unknown",
    pnpmLock: lockHash
  };
}

export function createPerfCapture(input: PerfCaptureInput, deps: PerfCaptureDeps = {}): PerfCapture {
  const root = resolve(input.root ?? process.cwd());
  const collected = (deps.collect ?? collectPerfEvidence)(root, {
    databaseFixture: input.databaseFixture,
    measuredReadCount: input.measuredReadCount,
    requireMeasuredRuntimeEvidence: perfProfileRequiresRuntimeEvidence(input.profile)
  });
  const collectors: Record<string, PerfCollectorEvidence> = {};
  const collectorOverrides = { ...collected.collectors, ...(input.collectors ?? {}) };
  for (const collector of input.goal.requiredCollectors) {
    collectors[collector] = collectorOverrides[collector] ?? {
      enabled: true,
      status: "failed",
      reason: "Required collector did not produce evidence."
    };
  }
  for (const [key, value] of Object.entries(collectorOverrides)) collectors[key] = value;
  const metrics = { ...collected.metrics, ...(input.metrics ?? {}) };
  const metricProvenance: Record<string, PerfMetricProvenance> = { ...(collected.metricProvenance ?? {}) };
  for (const key of Object.keys(input.metrics ?? {})) {
    metricProvenance[key] = input.metricProvenance?.[key] ?? "structural";
  }
  const rejectedMetricOverrides: PerfRejectedMetricOverride[] = [];
  for (const key of Object.keys(metrics)) if (key.startsWith("database.execution.")) {
    delete metrics[key];
    delete metricProvenance[key];
    if (Object.hasOwn(input.metrics ?? {}, key)) rejectedMetricOverrides.push({ key,
      reason: "raw database metric override cannot substitute for executed fixture work" });
  }
  if (collected.databaseExecution) {
    for (const [key, value] of Object.entries(collected.metrics)) if (key.startsWith("database.execution.")) {
      metrics[key] = value;
      metricProvenance[key] = collected.metricProvenance[key]!;
    }
    collectors["database-execution"] = collected.collectors["database-execution"]!;
  } else if (collectors["database-execution"]) {
    collectors["database-execution"] = { enabled: false, status: "skipped", reason: "No disposable database execution was requested." };
  }
  if (Object.prototype.hasOwnProperty.call(collected.metrics, PERF_WEB_METRIC_KEY)) {
    rejectedMetricOverrides.push({ key: PERF_WEB_METRIC_KEY, reason: "collector web metric lacks verified current build evidence" });
  }
  if (Object.prototype.hasOwnProperty.call(input.metrics ?? {}, PERF_WEB_METRIC_KEY)) {
    rejectedMetricOverrides.push({ key: PERF_WEB_METRIC_KEY, reason: "raw metric override cannot satisfy verified web build evidence" });
  }
  delete metrics[PERF_WEB_METRIC_KEY];
  delete metricProvenance[PERF_WEB_METRIC_KEY];
  let webReportObservation: ReturnType<typeof readContainedStableJson> | undefined;
  if (input.webBudgetReport) {
    try {
      const observed = readContainedStableJson(root, input.webBudgetReport.path);
      if (!("report" in input.webBudgetReport) ||
          stableJsonValue(observed.value) === stableJsonValue(input.webBudgetReport.report)) {
        webReportObservation = observed;
      }
    } catch {
      // Invalid or raced report paths are rejected below as unverified evidence.
    }
  }
  const verifiedWeb = webReportObservation
    ? (deps.verifyWebReport ?? verifyWebBudgetReport)(webReportObservation.value, root, {
        ...deps,
        reportSha256: webReportObservation.sha256
      })
    : undefined;
  const metricEvidence = verifiedWeb?.value !== undefined && verifiedWeb.evidence
    ? { [PERF_WEB_METRIC_KEY]: verifiedWeb.evidence }
    : undefined;
  if (verifiedWeb?.value !== undefined) {
    metrics[PERF_WEB_METRIC_KEY] = verifiedWeb.value;
    // Certified against the built artifact + provenance digests, i.e. a real measurement.
    metricProvenance[PERF_WEB_METRIC_KEY] = "measured";
  }
  if (input.webBudgetReport && (!verifiedWeb || verifiedWeb.warnings.length > 0)) {
    rejectedMetricOverrides.push({
      key: PERF_WEB_METRIC_KEY,
      reason: `web budget report is not verified: ${verifiedWeb?.warnings.join("; ") || "unknown verification failure"}`
    });
  }
  const artifactPaths = new Set(input.artifactPaths ?? collected.artifactPaths);
  if (metricEvidence) {
    artifactPaths.add(input.webBudgetReport?.path ?? "<inline-web-budget-report>");
    artifactPaths.add("apps/web/.next/serai-build-provenance.v1.json");
    artifactPaths.add("apps/web/.next/app-build-manifest.json");
  }
  return {
    schemaVersion: PERF_CAPTURE_SCHEMA_VERSION,
    goalId: input.goal.goalId,
    ref: input.ref,
    profile: input.profile,
    capturedAt: new Date().toISOString(),
    envFingerprint: {
      ...defaultPerfEnvFingerprint(root),
      goal: hashText(JSON.stringify(input.goal))
    },
    inputHashes: protectedArtifactHashes(input.goal, root),
    collectors,
    metrics,
    ...(collected.databaseExecution ? { databaseExecution: collected.databaseExecution } : {}),
    metricProvenance,
    ...(metricEvidence ? { metricEvidence } : {}),
    ...(rejectedMetricOverrides.length > 0 ? { rejectedMetricOverrides } : {}),
    quality: {
      ...(collected.quality.l0DiagnosticCoverage ? { l0DiagnosticCoverage: collected.quality.l0DiagnosticCoverage } : {}),
      floors: { ...(collected.quality.floors ?? {}), ...(input.quality?.floors ?? {}) },
      signals: { ...(collected.quality.signals ?? {}), ...(input.quality?.signals ?? {}) },
      invariants: { ...(collected.quality.invariants ?? {}), ...(input.quality?.invariants ?? {}) },
      coverage: { ...(collected.quality.coverage ?? {}), ...(input.quality?.coverage ?? {}) }
    },
    artifactPaths: [...artifactPaths]
  };
}

export function parsePerfCapture(value: unknown): PerfCapture {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("perf capture must be an object");
  const capture = value as Partial<PerfCapture>;
  if (capture.schemaVersion !== PERF_CAPTURE_SCHEMA_VERSION) throw new Error(`perf capture schemaVersion must be ${PERF_CAPTURE_SCHEMA_VERSION}`);
  if (typeof capture.goalId !== "string" || typeof capture.ref !== "string" || typeof capture.profile !== "string") {
    throw new Error("perf capture goalId/ref/profile must be strings");
  }
  const webMetric = capture.metrics?.[PERF_WEB_METRIC_KEY];
  const webEvidence = capture.metricEvidence?.[PERF_WEB_METRIC_KEY];
  // Parsing checks serialization shape only. These caller-controlled fields do
  // not become release evidence until compare-time artifact certification.
  if (webMetric !== undefined && !hasPerfWebMetricEvidenceShape(webEvidence, webMetric)) {
    throw new Error(`${PERF_WEB_METRIC_KEY} requires a structurally matching artifact-evidence claim`);
  }
  if (webMetric === undefined && webEvidence !== undefined) {
    throw new Error(`${PERF_WEB_METRIC_KEY} evidence is present without its metric`);
  }
  const databaseMetrics = Object.entries(capture.metrics ?? {}).filter(([key]) => key.startsWith("database.execution."));
  if (databaseMetrics.length > 0 || capture.databaseExecution !== undefined) {
    const database = capture.collectors?.["database-execution"];
    if (!database?.enabled || !["ok", "failed", "skipped"].includes(database.status) || !capture.databaseExecution) {
      throw new Error("database.execution metrics require executed database evidence");
    }
    const descriptors = new Map(databaseExecutionContract().metrics.map(item => [item.id, item]));
    const metrics = databaseMetrics.map(([key, value]) => {
      const id = key.slice("database.execution.".length);
      const descriptor = descriptors.get(id);
      if (!descriptor || capture.metricProvenance?.[key] !== "measured") throw new Error("invalid executed database metric");
      return { ...descriptor, value, samples: 1 };
    });
    const issues = validateDatabaseExecutionObservation({
      id: "database.execution", fixtureDigest: capture.databaseExecution.fixtureDigest,
      status: database.status === "ok" ? "PASS" : database.status === "failed" ? "FAIL" : "UNAVAILABLE",
      metrics, evidence: { execution: capture.databaseExecution }
    });
    if (issues.length > 0) throw new Error(`invalid executed database evidence: ${issues.join(", ")}`);
  }
  return capture as PerfCapture;
}

export function readPerfCapture(path: string): PerfCapture {
  const absolute = resolve(path);
  return parsePerfCapture(readContainedStableJson(dirname(absolute), absolute).value);
}
