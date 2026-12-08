import { isMeasurementInputIdentity } from "../measurement-identity.js";
import { sha256 } from "@serai/core";
import type { SystemMeasureLineage } from "./contract.js";
import type { SystemMeasureAdmission } from "./admission.js";
import { isMeasureConfiguration, type SystemMeasureConfiguration } from "./configuration.js";
import type { ColdTailComparison } from "./tail.js";

export const SYSTEM_MEASURE_SCHEMA = "serai.system-measure.v1";
export const SYSTEM_MEASURE_SUITE = "offline-core-loops.v1";

export interface MeasureMetric {
  id: string;
  value: number;
  unit: "ratio" | "count" | "ms" | "bytes";
  direction: "higher" | "lower" | "informational";
  samples: number;
  /** Timings tolerate both 25% and 1 ms before flagging a regression. */
  tolerance: { absolute: number; relative: number };
}

export interface MeasureProbe {
  id: string;
  fixtureDigest: string;
  status: "PASS" | "FAIL" | "UNAVAILABLE";
  metrics: MeasureMetric[];
  evidence: Record<string, unknown>;
}

export interface SystemMeasureReport {
  schemaVersion: typeof SYSTEM_MEASURE_SCHEMA;
  suiteId: typeof SYSTEM_MEASURE_SUITE;
  offline: true;
  generatedAt: string;
  durationMs: number;
  code: { commit: string | null; dirty: boolean | null };
  environment: { node: string; platform: string; arch: string; timingClass: string };
  configuration: SystemMeasureConfiguration;
  /** Baseline identity includes the fixture, workload, unit and comparison contract. */
  probes: MeasureProbe[];
  health: "PASS" | "FAIL" | "INCOMPLETE";
  agentTaskBenefit: "UNKNOWN";
  gaps: string[];
  comparison?: MeasureComparison;
  /** Additive evidence contract. Older v1 reports remain readable, but are uncertified. */
  lineage?: SystemMeasureLineage;
  /** Cached CLI explanation only. Consumers recompute admission against their own expectations. */
  admission?: SystemMeasureAdmission;
}

export interface MeasureComparisonRow {
  id: string;
  verdict: "UNCHANGED" | "IMPROVED" | "REGRESSED" | "INCOMPARABLE";
  before: number | null;
  after: number | null;
  delta: number | null;
  reason?: string;
}

export interface MeasureComparison {
  verdict: "NO_REGRESSION" | "REGRESSED" | "INCOMPARABLE";
  rows: MeasureComparisonRow[];
  /** Separate interpretation result; numeric comparator rows and weights stay unchanged. */
  lineage?: { comparability: "COMPARABLE" | "LEGACY" | "BREAK"; reasons: string[] };
  /** Cached opt-in explanation; consumers rerun the independent-wave comparison. */
  coldTail?: ColdTailComparison;
}

export function metric(
  id: string, value: number, unit: MeasureMetric["unit"], direction: MeasureMetric["direction"], samples: number
): MeasureMetric {
  if (!Number.isFinite(value) || !Number.isInteger(samples) || samples < 1) {
    throw new Error(`Unmeasured or non-finite metric: ${id}`);
  }
  return { id, value, unit, direction, samples, tolerance: unit === "ms"
    ? { absolute: 1, relative: 0.25 } : { absolute: 1e-9, relative: 0 } };
}

export function reportHealth(probes: MeasureProbe[]): SystemMeasureReport["health"] {
  if (probes.some(probe => probe.status === "FAIL")) return "FAIL";
  if (probes.length === 0 || probes.some(probe => probe.status === "UNAVAILABLE" || probe.metrics.length === 0)) return "INCOMPLETE";
  return "PASS";
}

function indexed(report: SystemMeasureReport) {
  const rows = new Map<string, { probe: MeasureProbe; metric: MeasureMetric }>();
  const probeIds = new Set<string>();
  for (const probe of report.probes) {
    if (probeIds.has(probe.id)) throw new Error(`Duplicate probe identity: ${probe.id}`);
    probeIds.add(probe.id);
    for (const item of probe.metrics) {
      const id = `${probe.id}/${item.id}`;
      if (rows.has(id)) throw new Error(`Duplicate metric identity: ${id}`);
      rows.set(id, { probe, metric: item });
    }
    // A crashed/missing probe must survive flattening even when it measured nothing.
    rows.set(`${probe.id}/@status`, { probe, metric: metric("@status", probe.status === "PASS" ? 1 : 0, "ratio", "higher", 1) });
  }
  return rows;
}

export function compareSystemMeasurements(before: SystemMeasureReport, after: SystemMeasureReport): MeasureComparison {
  const oldRows = indexed(before);
  const newRows = indexed(after);
  const rows: MeasureComparisonRow[] = [];
  // Input canonicalization versions are evidence contracts, including for non-timing metrics.
  const identities = [before.lineage?.before, before.lineage?.after, after.lineage?.before, after.lineage?.after];
  const inputSchemaBreak = Boolean(before.lineage || after.lineage) &&
    (!identities.every(isMeasurementInputIdentity) || new Set(identities.map(identity => identity?.schemaVersion)).size !== 1);
  for (const id of [...new Set([...oldRows.keys(), ...newRows.keys()])].sort()) {
    const old = oldRows.get(id);
    const next = newRows.get(id);
    let reason: string | undefined;
    if (before.schemaVersion !== after.schemaVersion || before.suiteId !== after.suiteId) reason = "suite/schema changed";
    else if (inputSchemaBreak) reason = "measurement input schema changed or unknown";
    else if (!old || !next) reason = "missing or added metric";
    else if (old.probe.fixtureDigest !== next.probe.fixtureDigest) reason = "fixture/workload changed";
    else if (old.probe.status === "UNAVAILABLE" || next.probe.status === "UNAVAILABLE") reason = "probe unavailable";
    else if (sha256({ ...old.metric, value: 0 }) !== sha256({ ...next.metric, value: 0 })) reason = "metric contract changed";
    else if (old.metric.unit === "ms" && before.environment.timingClass !== after.environment.timingClass) reason = "timing environment changed";
    else if (![old.metric.value, next.metric.value].every(Number.isFinite)) reason = "non-finite evidence";
    if (reason) {
      rows.push({ id, verdict: "INCOMPARABLE", before: old?.metric.value ?? null, after: next?.metric.value ?? null, delta: null, reason });
      continue;
    }
    const previous = old!.metric;
    const current = next!.metric;
    const delta = current.value - previous.value;
    const tolerance = Math.max(previous.tolerance.absolute, Math.abs(previous.value) * previous.tolerance.relative);
    const improvement = previous.direction === "higher" ? delta : -delta;
    const verdict = previous.direction === "informational" || Math.abs(delta) <= tolerance
      ? "UNCHANGED" : improvement > 0 ? "IMPROVED" : "REGRESSED";
    rows.push({ id, verdict, before: previous.value, after: current.value, delta });
  }
  return { verdict: rows.some(row => row.verdict === "REGRESSED") ? "REGRESSED"
    : rows.length === 0 || rows.some(row => row.verdict === "INCOMPARABLE") ? "INCOMPARABLE" : "NO_REGRESSION", rows };
}

/** Treat baseline files as input, not as permission to override current observations. */
export function readSystemMeasureReport(value: unknown): SystemMeasureReport {
  const report = value as SystemMeasureReport | null;
  if (!report || report.schemaVersion !== SYSTEM_MEASURE_SCHEMA || report.suiteId !== SYSTEM_MEASURE_SUITE ||
      report.offline !== true || !report.environment || typeof report.environment.timingClass !== "string" ||
      !Array.isArray(report.probes) || report.probes.length === 0) throw new Error("Invalid system measurement report");
  if (typeof report.generatedAt !== "string" || !Number.isFinite(Date.parse(report.generatedAt)) ||
      !Number.isFinite(report.durationMs) || report.durationMs < 0 ||
      !report.code || !(report.code.commit === null || typeof report.code.commit === "string") ||
      !(report.code.dirty === null || typeof report.code.dirty === "boolean") ||
      !["node", "platform", "arch", "timingClass"].every(key =>
        typeof report.environment[key as keyof SystemMeasureReport["environment"]] === "string" &&
        report.environment[key as keyof SystemMeasureReport["environment"]].length > 0) ||
      !isMeasureConfiguration(report.configuration) ||
      !["PASS", "FAIL", "INCOMPLETE"].includes(report.health) || report.agentTaskBenefit !== "UNKNOWN" ||
      !Array.isArray(report.gaps) || !report.gaps.every(gap => typeof gap === "string")) {
    throw new Error("Invalid system measurement metadata");
  }
  for (const probe of report.probes) {
    if (!probe || typeof probe.id !== "string" || probe.id.length === 0 || !/^[a-f0-9]{64}$/.test(probe.fixtureDigest) ||
        !["PASS", "FAIL", "UNAVAILABLE"].includes(probe.status) || !Array.isArray(probe.metrics) ||
        !probe.evidence || typeof probe.evidence !== "object" || Array.isArray(probe.evidence)) throw new Error("Invalid measurement probe");
    if (probe.status === "PASS" && probe.metrics.length === 0) throw new Error("Passing probe has no evidence");
    for (const item of probe.metrics) {
      if (!item || typeof item.id !== "string" || item.id.length === 0 || item.id === "@status" ||
          !["ratio", "count", "ms", "bytes"].includes(item.unit) ||
          !["higher", "lower", "informational"].includes(item.direction) ||
          !Number.isFinite(item.value) || !Number.isInteger(item.samples) || item.samples < 1 ||
          !item.tolerance || !Number.isFinite(item.tolerance.absolute) || item.tolerance.absolute < 0 ||
          !Number.isFinite(item.tolerance.relative) || item.tolerance.relative < 0) throw new Error("Invalid measurement metric");
    }
  }
  indexed(report);
  if (report.health !== reportHealth(report.probes)) throw new Error("System measurement health contradicts its probes");
  if (report.comparison !== undefined) {
    const comparison = report.comparison;
    if (!comparison || !["NO_REGRESSION", "REGRESSED", "INCOMPARABLE"].includes(comparison.verdict) || !Array.isArray(comparison.rows)) {
      throw new Error("Invalid system measurement comparison");
    }
    const rowIds = new Set<string>();
    for (const row of comparison.rows) {
      if (!row || typeof row.id !== "string" || row.id.length === 0 || rowIds.has(row.id) ||
          !["UNCHANGED", "IMPROVED", "REGRESSED", "INCOMPARABLE"].includes(row.verdict) ||
          ![row.before, row.after, row.delta].every(entry => entry === null || typeof entry === "number" && Number.isFinite(entry)) ||
          !(row.reason === undefined || typeof row.reason === "string")) throw new Error("Invalid system measurement comparison row");
      rowIds.add(row.id);
    }
    const verdict = comparison.rows.some(row => row.verdict === "REGRESSED") ? "REGRESSED"
      : comparison.rows.length === 0 || comparison.rows.some(row => row.verdict === "INCOMPARABLE") ? "INCOMPARABLE" : "NO_REGRESSION";
    if (comparison.verdict !== verdict) throw new Error("System measurement comparison contradicts its rows");
    if (comparison.lineage !== undefined && (!comparison.lineage ||
        !["COMPARABLE", "LEGACY", "BREAK"].includes(comparison.lineage.comparability) ||
        !Array.isArray(comparison.lineage.reasons) || !comparison.lineage.reasons.every(reason => typeof reason === "string"))) {
      throw new Error("Invalid system measurement comparison lineage");
    }
  }
  return report;
}
