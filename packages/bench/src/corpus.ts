import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { validateBenchDiagnosticLabels } from "./diagnostics.js";
import { knownGapExpectationIssue } from "./known-gap.js";
import { recordScenarioSource } from "./scenario-source.js";
import { auditCorpusQuality, corpusQualityMetadataIssues } from "./corpus-quality.js";
import type { BenchDecision, BenchLabelKind, BenchScenario } from "./types.js";

const decisions = new Set<BenchDecision>([
  "frame.compile",
  "hints.skills",
  "hints.tools",
  "retrieval.rank",
  "digest.delta",
  "render.stability"
]);

const labelKinds = new Set<BenchLabelKind>([
  "retrieval-item",
  "skill-hint",
  "tool-hint",
  "digest-receipt",
  "digest-run",
  "frame-text"
]);

function fail(file: string, field: string, message: string): never {
  throw new Error(`${file}: ${field} ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(file: string, value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) fail(file, field, "must be an object");
  return value;
}

function requireString(file: string, value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) fail(file, field, "must be a non-empty string");
  return value;
}

function requireArray(file: string, value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) fail(file, field, "must be an array");
  return value;
}

function validateLabel(file: string, value: unknown, field: string, graded: boolean): void {
  const label = requireRecord(file, value, field);
  const kind = requireString(file, label.kind, `${field}.kind`);
  if (!labelKinds.has(kind as BenchLabelKind)) fail(file, `${field}.kind`, `must be one of ${Array.from(labelKinds).join(", ")}`);
  requireString(file, label.ref, `${field}.ref`);
  requireString(file, label.why, `${field}.why`);
  if (label.sourceKind !== undefined && typeof label.sourceKind !== "string") fail(file, `${field}.sourceKind`, "must be a string");
  if (graded && ![0, 1, 2, 3].includes(Number(label.grade))) fail(file, `${field}.grade`, "must be 0, 1, 2, or 3");
}

function validateLabels(file: string, value: unknown): void {
  const labels = requireRecord(file, value, "labels");
  for (const key of ["mustInclude", "mustNotInclude", "graded", "expectedSkillHints", "expectedToolHints"] as const) {
    if (labels[key] === undefined) continue;
    requireArray(file, labels[key], `labels.${key}`).forEach((label, index) =>
      validateLabel(file, label, `labels.${key}[${index}]`, key === "graded" || key === "expectedSkillHints" || key === "expectedToolHints")
    );
  }
  if (labels.maxTokens !== undefined && (typeof labels.maxTokens !== "number" || labels.maxTokens <= 0)) {
    fail(file, "labels.maxTokens", "must be a positive number");
  }
}

function validateScenario(file: string, value: unknown): BenchScenario {
  const scenario = requireRecord(file, value, "scenario");
  if (scenario.schemaVersion !== 1) fail(file, "schemaVersion", "must equal 1");
  const scenarioId = requireString(file, scenario.scenarioId, "scenarioId");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(scenarioId)) fail(file, "scenarioId", "must be kebab-case");
  requireString(file, scenario.title, "title");
  const decision = requireString(file, scenario.decision, "decision");
  if (!decisions.has(decision as BenchDecision)) fail(file, "decision", `must be one of ${Array.from(decisions).join(", ")}`);

  const provenance = requireRecord(file, scenario.provenance, "provenance");
  const kind = requireString(file, provenance.kind, "provenance.kind");
  if (!["real-trace", "friction", "synthetic"].includes(kind)) fail(file, "provenance.kind", "must be real-trace, friction, or synthetic");
  requireArray(file, provenance.sourceRefs, "provenance.sourceRefs");
  requireString(file, provenance.adjudicatedBy, "provenance.adjudicatedBy");
  requireString(file, provenance.createdAt, "provenance.createdAt");
  for (const issue of validateBenchDiagnosticLabels(scenario)) {
    fail(file, issue.field, issue.message);
  }

  const dataset = requireRecord(file, scenario.dataset, "dataset");
  if (dataset.base !== "demo" && dataset.base !== "empty") fail(file, "dataset.base", "must equal demo or empty");
  requireString(file, dataset.nowIso, "dataset.nowIso");
  if (dataset.overlay !== undefined) {
    const overlay = requireRecord(file, dataset.overlay, "dataset.overlay");
    for (const [key, rows] of Object.entries(overlay)) {
      requireArray(file, rows, `dataset.overlay.${key}`);
    }
  }
  if (dataset.rebuildOverlayReversed !== undefined && typeof dataset.rebuildOverlayReversed !== "boolean") {
    fail(file, "dataset.rebuildOverlayReversed", "must be a boolean");
  }

  const request = requireRecord(file, scenario.request, "request");
  if (dataset.base === "empty") {
    const overlay = requireRecord(file, dataset.overlay, "dataset.overlay");
    for (const [field, collection] of [["workspaceId", "workspaces"], ["projectId", "projects"], ["actorId", "actors"]] as const) {
      const id = requireString(file, request[field], `request.${field}`);
      const rows = requireArray(file, overlay[collection], `dataset.overlay.${collection}`);
      const matches = rows.filter((row) => isRecord(row) && row.id === id);
      if (matches.length !== 1) fail(file, `dataset.overlay.${collection}`, `must contain exactly one request.${field} row`);
      if (collection !== "workspaces" && (matches[0] as Record<string, unknown>).workspaceId !== request.workspaceId) {
        fail(file, `dataset.overlay.${collection}`, "request identity row must belong to request.workspaceId");
      }
    }
  }
  validateLabels(file, scenario.labels);
  for (const issue of corpusQualityMetadataIssues(scenario.corpusQuality)) fail(file, issue.field, issue.message);
  if (scenario.corpusQuality !== undefined) {
    const issue = auditCorpusQuality([scenario as unknown as BenchScenario]).issues.find((entry) => entry.severity === "error");
    if (issue) fail(file, "corpusQuality", `${issue.code}: ${issue.detail}`);
  }
  if (scenario.knownGap !== undefined) requireString(file, scenario.knownGap, "knownGap");
  if (scenario.minScore !== undefined && (typeof scenario.minScore !== "number" || scenario.minScore < 0 || scenario.minScore > 1)) {
    fail(file, "minScore", "must be between 0 and 1");
  }
  // A known gap must pin its shortfall (HUBREV-P2): a reason and the exact expected score. A bare
  // `knownGap` tag used to be a permanent free pass; it is now a load error naming the field.
  const gapIssue = knownGapExpectationIssue(scenario as Partial<BenchScenario>);
  if (gapIssue) fail(file, gapIssue.field, gapIssue.message);
  if (scenario.knownGapPinMode === "at-least") {
    fail(file, "knownGapPinMode", "at-least is reserved for in-code donor scenarios");
  }
  return scenario as unknown as BenchScenario;
}

export function loadCorpusDir(dir: string): BenchScenario[] {
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort();
  const seen = new Map<string, string>();
  const scenarios = files.map((file) => {
    const path = join(dir, file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new Error(`${file}: json ${(error as Error).message}`);
    }
    const scenario = validateScenario(file, parsed);
    recordScenarioSource(scenario, path);
    const prior = seen.get(scenario.scenarioId);
    if (prior) throw new Error(`${file}: scenarioId duplicate '${scenario.scenarioId}' already defined in ${prior}`);
    seen.set(scenario.scenarioId, file);
    return scenario;
  });
  return scenarios.sort((left, right) => left.scenarioId.localeCompare(right.scenarioId));
}
