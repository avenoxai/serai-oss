import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  normalizeDatasetSlug,
  validateDatasetDims,
  validateDatasetRowSchema
} from "../datasets.js";
import { FLYWHEEL_MAINTENANCE_POLICY } from "../flywheel-policy.js";
import { redactSecretsForEmbedding } from "../encryption.js";
import { containsRawSecret, isVaultCredentialRef } from "../mcp-config.js";
import { isModeName } from "../modes.js";
import { operationStatuses, validateOperationKpis } from "../operations.js";
import { matchesSecretPath } from "../path-guards.js";
import { validateRecipeManifest } from "../recipes.js";
import type {
  AgentSurface,
  AgentTemplateManifest,
  TemplateConnectionSpec,
  TemplateCredentialSpec,
  TemplateDatasetSpec,
  TemplateDocumentSpec,
  TemplateGoalSpec,
  TemplateHarnessSpec,
  TemplateOperationSpec,
  TemplateRecipeSpec,
  TemplateScheduleSpec,
  TemplateSoulSpec,
  TemplateTrustPresetOverride,
  WorkflowSchedule
} from "../types.js";

export type AgentTemplateProjectionFormat = "json" | "yaml";

export interface AgentTemplateValidationResult {
  valid: boolean;
  errors: string[];
  manifest?: AgentTemplateManifest;
}

// Same enumeration recipes.ts keeps module-private (recipes.ts:92). When a surface is
// added, the recipe suite and this suite both fail their surface-matrix tests.
const surfaces: AgentSurface[] = ["mcp", "cli", "skill", "web", "codex", "claude-code", "chatgpt-desktop", "claude-desktop", "cursor", "hermes", "flowly", "openclaw", "claude-managed-agent"];
const validSurfaces = new Set<string>(surfaces);
const scheduleTargetKinds = new Set(["recipe", "tool", "workflow", "gardener", "operation"]);

export type FlywheelScheduleRowTemplate = Pick<
  WorkflowSchedule,
  "name" | "status" | "targetKind" | "targetToolName" | "intervalMinutes" | "toolInput" | "metadata"
>;

/**
 * Portable row shapes only: installing either live schedule remains an explicit operator action.
 * The daily row auto-applies mechanical reconciliation; the weekly row renders the same command's
 * compact digest without writing state.
 */
export const FLYWHEEL_SETTLEMENT_REAPER_SCHEDULE_TEMPLATE: Readonly<FlywheelScheduleRowTemplate> = Object.freeze({
  name: "Daily flywheel settlement reaper",
  status: "active",
  targetKind: "tool",
  targetToolName: "hub_reconcile_delegation",
  intervalMinutes: FLYWHEEL_MAINTENANCE_POLICY.settlementReaperIntervalMinutes,
  toolInput: {
    apply: true
  },
  metadata: {
    templateOnly: true,
    operatorActionRequired: true,
    maintenanceJob: "settlement-reaper"
  }
});

export const FLYWHEEL_WEEKLY_DIGEST_SCHEDULE_TEMPLATE: Readonly<FlywheelScheduleRowTemplate> = Object.freeze({
  name: "Weekly flywheel digest",
  status: "active",
  targetKind: "tool",
  targetToolName: "hub_reconcile_delegation",
  intervalMinutes: FLYWHEEL_MAINTENANCE_POLICY.weeklyDigestIntervalMinutes,
  toolInput: {
    apply: false
  },
  metadata: {
    templateOnly: true,
    operatorActionRequired: true,
    maintenanceJob: "weekly-digest",
    singleHumanTouchpoint: true
  }
});
const trustDecisions = new Set(["always_allow", "ask_before", "never_allow"]);
const riskLevels = new Set(["read", "write", "external", "destructive"]);
const soulInjectionModes = new Set(["off", "session-start", "compaction", "always"]);
const harnessEnforcements = new Set(["advisory", "binding"]);

// Template id doubles as the durable slug, so it carries slug constraints directly
// instead of being derived from a display title the way recipe slugs are.
const TEMPLATE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;
const TEMPLATE_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateOptionalStringArray(value: unknown, path: string, errors: string[]): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    errors.push(`${path}: expected an array of non-empty strings.`);
    return [];
  }
  return value as string[];
}

// Normalization is shape-preserving and ABSENCE-preserving: optional sections that are
// absent stay absent (no explicit-undefined keys), because the manifest hash downstream
// uses stable JSON where `{ soul: undefined }` and `{}` hash differently — the exact
// cross-backend receipt-fork class fixed in the receipt chain (PR-1).
function normalizeManifest(value: unknown): AgentTemplateManifest | undefined {
  if (!isRecord(value)) return undefined;
  return {
    version: value.version as AgentTemplateManifest["version"],
    id: String(value.id ?? ""),
    templateVersion: String(value.templateVersion ?? ""),
    displayName: String(value.displayName ?? ""),
    description: String(value.description ?? ""),
    ...(value.targetSurfaces !== undefined ? { targetSurfaces: value.targetSurfaces as AgentSurface[] } : {}),
    ...(value.soul !== undefined ? { soul: value.soul as TemplateSoulSpec } : {}),
    ...(value.goal !== undefined ? { goal: value.goal as TemplateGoalSpec } : {}),
    ...(value.policy !== undefined ? { policy: value.policy as AgentTemplateManifest["policy"] } : {}),
    ...(value.connections !== undefined ? { connections: value.connections as TemplateConnectionSpec[] } : {}),
    ...(value.recipes !== undefined ? { recipes: value.recipes as TemplateRecipeSpec[] } : {}),
    ...(value.datasets !== undefined ? { datasets: value.datasets as TemplateDatasetSpec[] } : {}),
    ...(value.documents !== undefined ? { documents: value.documents as TemplateDocumentSpec[] } : {}),
    ...(value.operations !== undefined ? { operations: value.operations as TemplateOperationSpec[] } : {}),
    ...(value.schedules !== undefined ? { schedules: value.schedules as TemplateScheduleSpec[] } : {}),
    ...(value.harness !== undefined ? { harness: value.harness as TemplateHarnessSpec } : {}),
    ...(isRecord(value.metadata) ? { metadata: value.metadata } : {})
  };
}

export function parseAgentTemplateManifestProjection(source: string, format?: AgentTemplateProjectionFormat): unknown {
  const effective = format ?? (source.trimStart().startsWith("{") ? "json" : "yaml");
  return effective === "json" ? JSON.parse(source) : parseYaml(source);
}

export function exportAgentTemplateManifestProjection(
  manifest: AgentTemplateManifest,
  format: AgentTemplateProjectionFormat = "json"
): string {
  return format === "json"
    ? `${JSON.stringify(manifest, null, 2)}\n`
    : stringifyYaml(manifest, { lineWidth: 120 });
}

function validateSoul(soul: unknown, errors: string[]): void {
  if (!isRecord(soul)) {
    errors.push("soul: expected object.");
    return;
  }
  for (const key of ["name", "summary", "body"] as const) {
    if (typeof soul[key] !== "string" || !(soul[key] as string).trim()) errors.push(`soul.${key}: required string.`);
  }
  if (soul.injectionMode !== undefined && !soulInjectionModes.has(soul.injectionMode as string)) {
    errors.push(`soul.injectionMode: expected one of ${Array.from(soulInjectionModes).join(", ")}.`);
  }
  validateOptionalStringArray(soul.toneTags, "soul.toneTags", errors);
  validateOptionalStringArray(soul.boundaries, "soul.boundaries", errors);
  validateOptionalStringArray(soul.anchors, "soul.anchors", errors);
  for (const surface of validateOptionalStringArray(soul.appliesToSurfaces, "soul.appliesToSurfaces", errors)) {
    if (!validSurfaces.has(surface)) errors.push(`soul.appliesToSurfaces: unsupported surface '${surface}'.`);
  }
}

function validateGoal(goal: unknown, errors: string[]): void {
  if (!isRecord(goal)) {
    errors.push("goal: expected object.");
    return;
  }
  if (typeof goal.name !== "string" || !goal.name.trim()) errors.push("goal.name: required string.");
  if (goal.description !== undefined && typeof goal.description !== "string") errors.push("goal.description: expected string.");
  validateOptionalStringArray(goal.anchors, "goal.anchors", errors);
  for (const [field, weights] of [["sourceWeightOverrides", goal.sourceWeightOverrides], ["toolBoosts", goal.toolBoosts], ["skillBoosts", goal.skillBoosts]] as const) {
    if (weights === undefined) continue;
    if (!isRecord(weights)) {
      errors.push(`goal.${field}: expected an object of numeric weights.`);
      continue;
    }
    for (const [key, weight] of Object.entries(weights)) {
      if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) {
        errors.push(`goal.${field}.${key}: expected a finite positive number.`);
      }
    }
  }
}

function validatePolicy(policy: unknown, errors: string[]): void {
  if (!isRecord(policy)) {
    errors.push("policy: expected object.");
    return;
  }
  if (policy.mode !== undefined && (typeof policy.mode !== "string" || !isModeName(policy.mode))) {
    errors.push(`policy.mode: unknown mode '${String(policy.mode)}'.`);
  }
  if (policy.seatTemplateKey !== undefined && (typeof policy.seatTemplateKey !== "string" || !policy.seatTemplateKey.trim())) {
    errors.push("policy.seatTemplateKey: expected a non-empty string.");
  }
  if (policy.trustPresetOverrides === undefined) return;
  if (!Array.isArray(policy.trustPresetOverrides)) {
    errors.push("policy.trustPresetOverrides: expected array.");
    return;
  }
  (policy.trustPresetOverrides as unknown[]).forEach((override, index) => {
    const path = `policy.trustPresetOverrides[${index}]`;
    if (!isRecord(override)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    const candidate = override as Partial<TemplateTrustPresetOverride>;
    if (typeof candidate.toolPattern !== "string" || !candidate.toolPattern.trim()) errors.push(`${path}.toolPattern: required string.`);
    if (!trustDecisions.has(candidate.decision as string)) {
      errors.push(`${path}.decision: expected one of ${Array.from(trustDecisions).join(", ")}.`);
    }
    if (candidate.riskLevel !== undefined && !riskLevels.has(candidate.riskLevel as string)) {
      errors.push(`${path}.riskLevel: expected one of ${Array.from(riskLevels).join(", ")}.`);
    }
  });
}

function validateCredential(spec: unknown, path: string, errors: string[]): void {
  if (!isRecord(spec)) {
    errors.push(`${path}: expected object.`);
    return;
  }
  const hasRef = "credentialRef" in spec;
  const hasPrompt = "prompt" in spec;
  if (hasRef === hasPrompt) {
    errors.push(`${path}: expected exactly one of credentialRef or prompt.`);
    return;
  }
  if (hasRef) {
    if (typeof spec.credentialRef !== "string" || !isVaultCredentialRef(spec.credentialRef)) {
      errors.push(`${path}.credentialRef: must be a vault:// reference.`);
    }
    return;
  }
  if (spec.prompt !== true) errors.push(`${path}.prompt: must be the literal true.`);
  if (typeof spec.key !== "string" || !spec.key.trim()) errors.push(`${path}.key: required string.`);
}

function validateConnections(connections: unknown[], errors: string[]): void {
  connections.forEach((connection, index) => {
    const path = `connections[${index}]`;
    if (!isRecord(connection)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    if (typeof connection.catalogEntrySlug !== "string" || !connection.catalogEntrySlug.trim()) {
      errors.push(`${path}.catalogEntrySlug: required string.`);
    }
    if (connection.credentials !== undefined) {
      if (!isRecord(connection.credentials)) {
        errors.push(`${path}.credentials: expected object.`);
      } else {
        for (const [key, spec] of Object.entries(connection.credentials as Record<string, TemplateCredentialSpec>)) {
          validateCredential(spec, `${path}.credentials.${key}`, errors);
        }
      }
    }
    if (connection.config !== undefined && !isRecord(connection.config)) errors.push(`${path}.config: expected object.`);
    if (connection.bindToProjectTools !== undefined && typeof connection.bindToProjectTools !== "boolean") {
      errors.push(`${path}.bindToProjectTools: expected boolean.`);
    }
  });
}

function validateRecipes(recipes: unknown[], errors: string[]): void {
  recipes.forEach((entry, index) => {
    const path = `recipes[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    const hasInline = "inline" in entry;
    const hasRef = "ref" in entry;
    if (hasInline === hasRef) {
      errors.push(`${path}: expected exactly one of inline or ref.`);
      return;
    }
    if (hasInline) {
      const result = validateRecipeManifest(entry.inline);
      for (const error of result.errors) errors.push(`${path}.inline: ${error}`);
      return;
    }
    const ref = entry.ref;
    if (!isRecord(ref) || typeof ref.slug !== "string" || !ref.slug.trim()) {
      errors.push(`${path}.ref.slug: required string.`);
    }
  });
}

function validateDatasets(datasets: unknown[], errors: string[]): void {
  const seenSlugs = new Set<string>();
  const allowedKeys = new Set(["name", "slug", "description", "rowSchema", "dims"]);
  datasets.forEach((dataset, index) => {
    const path = `datasets[${index}]`;
    if (!isRecord(dataset)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    if (typeof dataset.name !== "string" || !dataset.name.trim()) errors.push(`${path}.name: required string.`);
    if (typeof dataset.slug !== "string" || !dataset.slug.trim()) {
      errors.push(`${path}.slug: required string.`);
    } else {
      const slug = normalizeDatasetSlug(dataset.slug);
      if (!slug || slug !== dataset.slug) errors.push(`${path}.slug: expected a canonical lowercase slug.`);
      if (seenSlugs.has(slug)) errors.push(`${path}.slug: duplicate dataset slug '${slug}'.`);
      seenSlugs.add(slug);
    }
    if (dataset.description !== undefined && typeof dataset.description !== "string") {
      errors.push(`${path}.description: expected string.`);
    }
    for (const key of Object.keys(dataset).sort()) {
      if (!allowedKeys.has(key)) errors.push(`${path}.${key}: unknown dataset field.`);
    }
    try {
      validateDatasetRowSchema(dataset.rowSchema);
    } catch (error) {
      errors.push(`${path}.rowSchema: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      validateDatasetDims(dataset.dims);
    } catch (error) {
      errors.push(`${path}.dims: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

/** @internal Shared with the lifecycle module; excluded from its public re-exports. */
export function normalizeTemplateDocumentPath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-");
}

function validateDocuments(documents: unknown[], errors: string[]): void {
  const seenPaths = new Set<string>();
  const allowedKeys = new Set(["path", "title", "content"]);
  documents.forEach((document, index) => {
    const prefix = `documents[${index}]`;
    if (!isRecord(document)) {
      errors.push(`${prefix}: expected object.`);
      return;
    }
    for (const key of Object.keys(document).sort()) {
      if (!allowedKeys.has(key)) errors.push(`${prefix}.${key}: unknown document field.`);
    }
    if (typeof document.path !== "string" || !document.path.trim()) {
      errors.push(`${prefix}.path: required string.`);
    } else {
      const path = normalizeTemplateDocumentPath(document.path);
      if (!path || path === "." || path.includes("..")) {
        errors.push(`${prefix}.path: expected a safe relative path without traversal segments.`);
      } else {
        if (path !== document.path) errors.push(`${prefix}.path: expected a canonical relative path.`);
        if (!/\.mdx?$/i.test(path)) errors.push(`${prefix}.path: expected a Markdown .md or .mdx path.`);
        if (matchesSecretPath(path)) errors.push(`${prefix}.path: secret-bearing document paths are not allowed.`);
        if (seenPaths.has(path)) errors.push(`${prefix}.path: duplicate document path '${path}'.`);
        seenPaths.add(path);
      }
    }
    if (typeof document.title !== "string" || !document.title.trim()) errors.push(`${prefix}.title: required string.`);
    if (typeof document.content !== "string" || !document.content.trim()) errors.push(`${prefix}.content: required string.`);
    if (typeof document.title === "string" && typeof document.content === "string" &&
      redactSecretsForEmbedding(`${document.title}\n${document.content}`).redacted) {
      errors.push(`${prefix}: secret-looking title or content is not allowed.`);
    }
  });
}

const operationStatusesInTemplate = new Set<string>(operationStatuses.filter((status) => status !== "archived"));
const operationKpiDirections = new Set(["gte", "lte"]);
const operationAggregateFns = new Set(["sum", "avg", "min", "max", "count"]);
const operationQueryOps = new Set(["eq", "neq", "in", "gte", "lte", "gt", "lt"]);
const allowedKpiKeys = new Set(["key", "label", "unit", "direction", "target", "source", "cumulative"]);
const operationKpiSourceKeys = new Set(["dataset", "aggregate", "where"]);
const operationAggregateKeys = new Set(["fn", "field"]);
const operationWhereKeys = new Set(["field", "op", "value"]);
const operationScalarTypes = new Set(["string", "number", "boolean"]);
const operationDatasetLinkKeys = new Set(["datasetRef", "role"]);

function validateOperationKpiShape(kpis: unknown, path: string, errors: string[]): void {
  try {
    validateOperationKpis(kpis);
  } catch (error) {
    errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(kpis)) return;
  kpis.forEach((rawKpi, index) => {
    const kpiPath = `${path}[${index}]`;
    if (!isRecord(rawKpi)) return;
    for (const key of Object.keys(rawKpi).sort()) {
      if (!allowedKpiKeys.has(key)) errors.push(`${kpiPath}.${key}: unknown KPI field.`);
    }
    if (typeof rawKpi.label !== "string" || !rawKpi.label.trim()) errors.push(`${kpiPath}.label: required string.`);
    if (rawKpi.unit !== undefined && typeof rawKpi.unit !== "string") errors.push(`${kpiPath}.unit: expected string.`);
    if (rawKpi.cumulative !== undefined && typeof rawKpi.cumulative !== "boolean") {
      errors.push(`${kpiPath}.cumulative: expected boolean.`);
    }
    if (typeof rawKpi.direction === "string" && !operationKpiDirections.has(rawKpi.direction)) {
      errors.push(`${kpiPath}.direction: expected one of gte, lte.`);
    }
    if (rawKpi.source === undefined || !isRecord(rawKpi.source)) return;
    const sourcePath = `${kpiPath}.source`;
    for (const key of Object.keys(rawKpi.source).sort()) {
      if (!operationKpiSourceKeys.has(key)) errors.push(`${sourcePath}.${key}: unknown source field.`);
    }
    if (typeof rawKpi.source.dataset !== "string" ||
      normalizeDatasetSlug(rawKpi.source.dataset) !== rawKpi.source.dataset) {
      errors.push(`${sourcePath}.dataset: expected a canonical dataset slug.`);
    }
    const aggregate = rawKpi.source.aggregate;
    if (isRecord(aggregate)) {
      for (const key of Object.keys(aggregate).sort()) {
        if (!operationAggregateKeys.has(key)) errors.push(`${sourcePath}.aggregate.${key}: unknown aggregate field.`);
      }
      if (typeof aggregate.fn !== "string" || !operationAggregateFns.has(aggregate.fn)) {
        errors.push(`${sourcePath}.aggregate.fn: expected one of sum, avg, min, max, count.`);
      }
      if (aggregate.fn !== "count" && (typeof aggregate.field !== "string" || !aggregate.field.trim())) {
        errors.push(`${sourcePath}.aggregate.field: required for non-count aggregates.`);
      }
      if (aggregate.field !== undefined && typeof aggregate.field !== "string") {
        errors.push(`${sourcePath}.aggregate.field: expected string.`);
      }
    }
    if (rawKpi.source.where !== undefined) {
      if (!Array.isArray(rawKpi.source.where)) {
        errors.push(`${sourcePath}.where: expected array.`);
      } else {
        rawKpi.source.where.forEach((rawCondition, conditionIndex) => {
          const conditionPath = `${sourcePath}.where[${conditionIndex}]`;
          if (!isRecord(rawCondition)) {
            errors.push(`${conditionPath}: expected object.`);
            return;
          }
          for (const key of Object.keys(rawCondition).sort()) {
            if (!operationWhereKeys.has(key)) errors.push(`${conditionPath}.${key}: unknown condition field.`);
          }
          if (typeof rawCondition.field !== "string" || !rawCondition.field.trim()) errors.push(`${conditionPath}.field: required string.`);
          if (typeof rawCondition.op !== "string" || !operationQueryOps.has(rawCondition.op)) {
            errors.push(`${conditionPath}.op: expected one of eq, neq, in, gte, lte, gt, lt.`);
          }
          const values = Array.isArray(rawCondition.value) ? rawCondition.value : [rawCondition.value];
          if (values.length === 0 || values.some((value) => !operationScalarTypes.has(typeof value))) {
            errors.push(`${conditionPath}.value: expected a scalar or non-empty scalar array.`);
          }
        });
      }
    }
  });
}

function validateOperations(operations: unknown[], errors: string[]): void {
  const seenSlugs = new Set<string>();
  const seenScheduleRefs = new Set<string>();
  const allowedKeys = new Set([
    "name", "slug", "objective", "status", "kpis", "goalRef", "recipeRef",
    "runbookDocumentRef", "scheduleRef", "datasetLinks"
  ]);
  operations.forEach((operation, index) => {
    const path = `operations[${index}]`;
    if (!isRecord(operation)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    for (const key of Object.keys(operation).sort()) {
      if (!allowedKeys.has(key)) errors.push(`${path}.${key}: unknown operation field.`);
    }
    if (typeof operation.name !== "string" || !operation.name.trim()) errors.push(`${path}.name: required string.`);
    if (typeof operation.slug !== "string" || normalizeDatasetSlug(operation.slug) !== operation.slug) {
      errors.push(`${path}.slug: expected a canonical lowercase slug.`);
    } else {
      if (seenSlugs.has(operation.slug)) errors.push(`${path}.slug: duplicate operation slug '${operation.slug}'.`);
      seenSlugs.add(operation.slug);
    }
    if (typeof operation.objective !== "string" || !operation.objective.trim()) errors.push(`${path}.objective: required string.`);
    if (operation.status !== undefined && (typeof operation.status !== "string" || !operationStatusesInTemplate.has(operation.status))) {
      errors.push(`${path}.status: expected one of ${Array.from(operationStatusesInTemplate).join(", ")}.`);
    }
    validateOperationKpiShape(operation.kpis ?? [], `${path}.kpis`, errors);
    for (const ref of ["goalRef", "recipeRef", "runbookDocumentRef", "scheduleRef"] as const) {
      if (operation[ref] !== undefined && (typeof operation[ref] !== "string" || !(operation[ref] as string).trim())) {
        errors.push(`${path}.${ref}: expected a non-empty string.`);
      }
    }
    if (typeof operation.recipeRef === "string" && normalizeDatasetSlug(operation.recipeRef) !== operation.recipeRef) {
      errors.push(`${path}.recipeRef: expected a canonical slug.`);
    }
    if (typeof operation.runbookDocumentRef === "string" &&
      (normalizeTemplateDocumentPath(operation.runbookDocumentRef) !== operation.runbookDocumentRef || !/\.mdx?$/i.test(operation.runbookDocumentRef))) {
      errors.push(`${path}.runbookDocumentRef: expected a canonical Markdown document path.`);
    }
    if (typeof operation.scheduleRef === "string") {
      if (seenScheduleRefs.has(operation.scheduleRef)) errors.push(`${path}.scheduleRef: schedule backlinks must be unique across operations.`);
      seenScheduleRefs.add(operation.scheduleRef);
    }
    const linkedDatasets = new Set<string>();
    if (operation.datasetLinks !== undefined) {
      if (!Array.isArray(operation.datasetLinks)) {
        errors.push(`${path}.datasetLinks: expected array.`);
      } else {
        operation.datasetLinks.forEach((link, linkIndex) => {
          const linkPath = `${path}.datasetLinks[${linkIndex}]`;
          if (!isRecord(link)) {
            errors.push(`${linkPath}: expected object.`);
            return;
          }
          for (const key of Object.keys(link).sort()) {
            if (!operationDatasetLinkKeys.has(key)) errors.push(`${linkPath}.${key}: unknown dataset-link field.`);
          }
          if (typeof link.datasetRef !== "string" || normalizeDatasetSlug(link.datasetRef) !== link.datasetRef) {
            errors.push(`${linkPath}.datasetRef: expected a canonical dataset slug.`);
            return;
          }
          if (linkedDatasets.has(link.datasetRef)) errors.push(`${linkPath}.datasetRef: duplicate dataset link '${link.datasetRef}'.`);
          linkedDatasets.add(link.datasetRef);
          if (link.role !== undefined && link.role !== "read" && link.role !== "write") {
            errors.push(`${linkPath}.role: expected one of read, write.`);
          }
        });
      }
    }
    if (Array.isArray(operation.kpis)) {
      for (const kpi of operation.kpis) {
        if (!isRecord(kpi) || !isRecord(kpi.source) || typeof kpi.source.dataset !== "string") continue;
        if (!linkedDatasets.has(kpi.source.dataset)) {
          errors.push(`${path}.kpis: computed KPI dataset '${kpi.source.dataset}' must also appear in datasetLinks.`);
        }
      }
    }
  });
}

// Runs after the per-section validators, which have already reported a non-object entry as
// `<section>[i]: expected object.`; skip such entries here instead of dereferencing them.
function validateOperationScheduleRefs(manifest: AgentTemplateManifest, errors: string[]): void {
  const operations = Array.isArray(manifest.operations) ? manifest.operations : [];
  const schedules = Array.isArray(manifest.schedules) ? manifest.schedules : [];
  for (const [index, operation] of operations.entries()) {
    if (!isRecord(operation) || !operation.scheduleRef) continue;
    const schedule = schedules.find((candidate) => isRecord(candidate) && candidate.name === operation.scheduleRef);
    if (!schedule || schedule.targetKind !== "operation" || schedule.targetRef !== operation.slug) {
      errors.push(`operations[${index}].scheduleRef: expected a template operation schedule targeting '${operation.slug}'.`);
    }
  }
  for (const [index, schedule] of schedules.entries()) {
    if (!isRecord(schedule) || schedule.targetKind !== "operation") continue;
    const operation = operations.find((candidate) => isRecord(candidate) && candidate.slug === schedule.targetRef);
    if (operation && (operation.status ?? "draft") !== "active") {
      errors.push(`schedules[${index}].targetRef: template operation '${operation.slug}' must be active before it can be scheduled.`);
    }
  }
}

function validateSchedules(schedules: unknown[], errors: string[]): void {
  const seenNames = new Set<string>();
  const allowedKeys = new Set(["name", "targetKind", "targetRef", "intervalMinutes", "paramValues"]);
  schedules.forEach((schedule, index) => {
    const path = `schedules[${index}]`;
    if (!isRecord(schedule)) {
      errors.push(`${path}: expected object.`);
      return;
    }
    for (const key of Object.keys(schedule).sort()) {
      if (!allowedKeys.has(key)) errors.push(`${path}.${key}: unknown schedule field.`);
    }
    if (typeof schedule.name !== "string" || !schedule.name.trim()) {
      errors.push(`${path}.name: required string.`);
    } else {
      if (seenNames.has(schedule.name)) errors.push(`${path}.name: duplicate schedule name '${schedule.name}'.`);
      seenNames.add(schedule.name);
    }
    if (!scheduleTargetKinds.has(schedule.targetKind as string)) {
      errors.push(`${path}.targetKind: expected one of ${Array.from(scheduleTargetKinds).join(", ")}.`);
    }
    if (schedule.targetKind !== "gardener" && (typeof schedule.targetRef !== "string" || !schedule.targetRef.trim())) {
      errors.push(`${path}.targetRef: required string.`);
    }
    if (!Number.isInteger(schedule.intervalMinutes) || (schedule.intervalMinutes as number) < 1) {
      errors.push(`${path}.intervalMinutes: integer >= 1 required.`);
    }
    if (schedule.paramValues !== undefined && !isRecord(schedule.paramValues)) errors.push(`${path}.paramValues: expected object.`);
  });
}

function validateHarness(harness: unknown, errors: string[]): void {
  if (!isRecord(harness)) {
    errors.push("harness: expected object.");
    return;
  }
  if (harness.surface !== "all" && !validSurfaces.has(harness.surface as string)) {
    errors.push(`harness.surface: unsupported surface '${String(harness.surface)}'.`);
  }
  if (!isRecord(harness.rules)) {
    errors.push("harness.rules: expected object.");
    return;
  }
  const rules = harness.rules as Record<string, unknown>;
  for (const key of ["requireHubForTools", "requireReceipts", "blockRawCredentials", "preferSkillUpdates"]) {
    if (rules[key] !== undefined && typeof rules[key] !== "boolean") errors.push(`harness.rules.${key}: expected boolean.`);
  }
  for (const key of ["requireHubForTools", "requireReceipts", "blockRawCredentials"]) {
    if (rules[key] === false) errors.push(`harness.rules.${key}: a template cannot disable this safety control.`);
  }
  if (rules.skillEveryNToolCalls !== undefined && (!Number.isInteger(rules.skillEveryNToolCalls) || (rules.skillEveryNToolCalls as number) < 1)) {
    errors.push("harness.rules.skillEveryNToolCalls: integer >= 1 required.");
  }
  if (rules.enforcement !== undefined && !harnessEnforcements.has(rules.enforcement as string)) {
    errors.push(`harness.rules.enforcement: expected one of ${Array.from(harnessEnforcements).join(", ")}.`);
  }
  if (rules.skillActivationMode !== undefined && rules.skillActivationMode !== "autonomous" && rules.skillActivationMode !== "manual-review") {
    errors.push("harness.rules.skillActivationMode: expected autonomous or manual-review.");
  }
  // The internal-testing stage is deliberately NOT portable (TESTING_STAGE_SDK_IMPACT:
  // runtime-only). It says "the hub this workspace runs on is under test, report friction
  // about it" — an operational posture of one live deployment, never desired state a
  // template should ship into someone else's install. `harness` is passed through the
  // manifest normalizer by cast rather than rebuilt key-by-key, so without this the field
  // would ride a template silently; reject it at validation instead.
  if (rules.testingStage !== undefined) {
    errors.push("harness.rules.testingStage: not portable — the internal-testing stage is runtime-only state, set it with `hub testing-stage`.");
  }
  // The Jev master opt-in is a workspace's consent to send minimised state to an outside vendor
  // (JEV_SUBSTRATE_SDK_IMPACT: runtime-only). A template carrying it would let an installed pack
  // grant egress, so it is rejected here, never carried.
  if (rules.jev !== undefined) {
    errors.push("harness.rules.jev: not portable — Jev consent is a workspace owner/admin decision, set it with `hub jev-consent`.");
  }
  // The operating-mode marker is written only by the governed mode tools (`hub mode set`). A
  // template carrying it could forge the marker the template mode precondition reads, or erase a
  // real one, without the approval a mode change needs.
  if (rules.mode !== undefined) {
    errors.push("harness.rules.mode: not portable — request an operating mode with policy.mode; it is established with `hub mode set`.");
  }
  if (rules.coach !== undefined) {
    if (!isRecord(rules.coach)) {
      errors.push("harness.rules.coach: expected object.");
    } else if (rules.coach.bypassNudge !== undefined) {
      if (!isRecord(rules.coach.bypassNudge)) {
        errors.push("harness.rules.coach.bypassNudge: expected object.");
      } else {
        const bypassNudge = rules.coach.bypassNudge;
        if (bypassNudge.enabled !== undefined && typeof bypassNudge.enabled !== "boolean") {
          errors.push("harness.rules.coach.bypassNudge.enabled: expected boolean.");
        }
        if (
          bypassNudge.dedupe !== undefined &&
          bypassNudge.dedupe !== "session-tool" &&
          bypassNudge.dedupe !== "session-tool-kind"
        ) {
          errors.push("harness.rules.coach.bypassNudge.dedupe: expected session-tool or session-tool-kind.");
        }
        if (bypassNudge.everyN !== undefined && (!Number.isInteger(bypassNudge.everyN) || (bypassNudge.everyN as number) < 1)) {
          errors.push("harness.rules.coach.bypassNudge.everyN: integer >= 1 required.");
        }
      }
    }
  }
}

/**
 * Structural validation of a serai.template.v1 manifest. Deliberately SELF-CONTAINED:
 * everything checkable from the manifest alone is checked here (shape, enums, slug and
 * semver formats, credential-reference safety, inline recipe manifests via the recipe
 * validator); everything needing workspace state (does the catalog entry exist, does a
 * schedule's recipe ref resolve, is the seat-template key real) belongs to the install
 * PLAN, mirroring how recipe readiness is separate from recipe validation.
 */
export function validateAgentTemplateManifest(value: unknown): AgentTemplateValidationResult {
  const errors: string[] = [];
  const manifest = normalizeManifest(value);
  if (!manifest) return { valid: false, errors: ["manifest: expected object."] };

  if (manifest.version !== "serai.template.v1") errors.push("version: expected serai.template.v1.");
  if (!TEMPLATE_ID_PATTERN.test(manifest.id)) errors.push("id: expected a lowercase slug (a-z, 0-9, hyphens; max 80 chars).");
  if (!TEMPLATE_SEMVER_PATTERN.test(manifest.templateVersion)) errors.push("templateVersion: expected a semver string (e.g. 1.0.0).");
  for (const key of ["displayName", "description"] as const) {
    if (!manifest[key].trim()) errors.push(`${key}: required string.`);
  }
  // The whole-manifest secret sweep runs FIRST-CLASS, not only on credential slots:
  // a raw token pasted into a recipe step param, schedule param, or metadata blob is
  // just as durable and just as leaked once the template is imported and shared.
  if (containsRawSecret(JSON.stringify(manifest))) errors.push("manifest: raw secret-looking material is not allowed.");

  const targetSurfaces = manifest.targetSurfaces as unknown;
  if (targetSurfaces !== undefined && !Array.isArray(targetSurfaces)) {
    errors.push("targetSurfaces: expected array.");
  } else {
    for (const surface of manifest.targetSurfaces ?? []) {
      if (!validSurfaces.has(surface)) errors.push(`targetSurfaces: unsupported surface '${String(surface)}'.`);
    }
  }
  if (manifest.soul !== undefined) validateSoul(manifest.soul, errors);
  if (manifest.goal !== undefined) validateGoal(manifest.goal, errors);
  if (manifest.policy !== undefined) validatePolicy(manifest.policy, errors);
  const connections = manifest.connections as unknown;
  if (connections !== undefined) {
    if (!Array.isArray(connections)) errors.push("connections: expected array.");
    else validateConnections(manifest.connections ?? [], errors);
  }
  const recipes = manifest.recipes as unknown;
  if (recipes !== undefined) {
    if (!Array.isArray(recipes)) errors.push("recipes: expected array.");
    else validateRecipes(manifest.recipes ?? [], errors);
  }
  const datasets = manifest.datasets as unknown;
  if (datasets !== undefined) {
    if (!Array.isArray(datasets)) errors.push("datasets: expected array.");
    else validateDatasets(manifest.datasets ?? [], errors);
  }
  const documents = manifest.documents as unknown;
  if (documents !== undefined) {
    if (!Array.isArray(documents)) errors.push("documents: expected array.");
    else validateDocuments(manifest.documents ?? [], errors);
  }
  const operations = manifest.operations as unknown;
  if (operations !== undefined) {
    if (!Array.isArray(operations)) errors.push("operations: expected array.");
    else validateOperations(manifest.operations ?? [], errors);
  }
  const schedules = manifest.schedules as unknown;
  if (schedules !== undefined) {
    if (!Array.isArray(schedules)) errors.push("schedules: expected array.");
    else validateSchedules(manifest.schedules ?? [], errors);
  }
  validateOperationScheduleRefs(manifest, errors);
  if (manifest.harness !== undefined) validateHarness(manifest.harness, errors);

  return { valid: errors.length === 0, errors, manifest: errors.length === 0 ? manifest : undefined };
}
