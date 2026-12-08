import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { isoInstantToEpochMs } from "./iso-instant.js";
import { createReceipt, sha256 } from "./receipt.js";
import { buildSafeEnvelope } from "./war-room.js";
import type {
  DatasetAggregateFn,
  DatasetCellValue,
  DatasetDescriptor,
  DatasetIngestRecord,
  DatasetIngestRowInput,
  DatasetQueryAggregate,
  DatasetQueryCondition,
  DatasetQueryGroup,
  DatasetQueryOp,
  DatasetQueryRequest,
  DatasetQueryResult,
  DatasetQueryRow,
  DatasetRecord,
  DatasetRowRecord,
  DatasetRowSchema,
  DatasetStatus,
  HubDataset,
  ResourceScope,
  ScopedResource,
  ToolCallReceipt,
  UUID
} from "./types.js";

export const datasetStatuses: DatasetStatus[] = ["active", "archived"];
const rowSchemaTypes = new Set(["number", "integer", "string", "boolean"]);
const queryOps = new Set<DatasetQueryOp>(["eq", "neq", "in", "gte", "lte", "gt", "lt"]);
const aggregateFns = new Set<DatasetAggregateFn>(["sum", "avg", "min", "max", "count"]);
const orderedOps = new Set<DatasetQueryOp>(["gte", "lte", "gt", "lt"]);

export const DATASET_QUERY_DEFAULT_LIMIT = 200;
export const DATASET_QUERY_HARD_CAP = 2000;

// Amendment v1.1 #4: a closed field-key grammar. dims keys and row_schema property keys must match
// this pattern, and the prototype-pollution triplet is rejected explicitly at BOTH dataset create
// and query validation — reject, don't escape.
export const DATASET_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeKey(kind: string, key: string): void {
  if (DANGEROUS_KEYS.has(key)) throw new Error(`Dataset ${kind} key "${key}" is not allowed (prototype-pollution guard).`);
  if (!DATASET_KEY_PATTERN.test(key)) throw new Error(`Dataset ${kind} key "${key}" must match ${DATASET_KEY_PATTERN.source}.`);
}

// Null-prototype record — no inherited keys, so a "constructor"/"toString" data key can never alias
// an Object.prototype member (amendment v1.1 #4).
function emptyRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>;
}

// A batch rejected atomically at ingest — carries the offending row indexes so the caller can
// report exactly which rows failed (the ADR's "listing offending indexes").
export class DatasetIngestRejectedError extends Error {
  readonly rejected: Array<{ index: number; errors: string[] }>;
  constructor(rejected: Array<{ index: number; errors: string[] }>) {
    super(
      `Dataset ingest rejected: ${rejected.length} invalid row(s) at index ${rejected
        .map((entry) => entry.index)
        .join(", ")}.`
    );
    this.name = "DatasetIngestRejectedError";
    this.rejected = rejected;
  }
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function newerFirst<T extends { updatedAt?: string; createdAt: string }>(left: T, right: T): number {
  return Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt);
}

/** Canonical dataset identity used by create, resolve, and portable template manifests. */
export function normalizeDatasetSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function cleanText(value: string | undefined): string {
  return (value ?? "").trim();
}

function assertDatasetWriteAccess(dataset: HubDataset, workspaceId: UUID, actorId: UUID): void {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Dataset mutations require an editor-capable agent identity.");
  }
}

function ownerFor(dataset: HubDataset, workspaceId: UUID, actorId: UUID): UUID {
  const actor = dataset.actors.find((item) => item.workspaceId === workspaceId && item.id === actorId);
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  return actor?.ownerId ?? workspace?.ownerId ?? actorId;
}

// ------------------------------------------------------------------------------------------------
// Row schema
// ------------------------------------------------------------------------------------------------

/**
 * Validate a supplied row schema against the JSON Schema subset the ADR pins (top-level object,
 * scalar-typed properties, optional required[]). Returns the normalized schema or throws.
 */
export function validateDatasetRowSchema(input: unknown): DatasetRowSchema {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Dataset row_schema must be an object.");
  }
  const schema = input as Record<string, unknown>;
  const allowedSchemaKeys = new Set(["type", "properties", "required"]);
  for (const key of Object.keys(schema)) {
    if (!allowedSchemaKeys.has(key)) {
      throw new Error(`Dataset row_schema keyword "${key}" is not supported.`);
    }
  }
  if (schema.type !== "object") {
    throw new Error('Dataset row_schema.type must be "object".');
  }
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    throw new Error("Dataset row_schema.properties must be an object.");
  }
  const normalizedProperties: DatasetRowSchema["properties"] = emptyRecord();
  for (const [key, raw] of Object.entries(properties as Record<string, unknown>)) {
    assertSafeKey("row_schema property", key);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Dataset row_schema property "${key}" must be an object.`);
    }
    const property = raw as Record<string, unknown>;
    for (const keyword of Object.keys(property)) {
      if (keyword !== "type") {
        throw new Error(`Dataset row_schema property "${key}" keyword "${keyword}" is not supported.`);
      }
    }
    const type = property.type;
    if (typeof type !== "string" || !rowSchemaTypes.has(type)) {
      throw new Error(`Dataset row_schema property "${key}" must have type number|integer|string|boolean.`);
    }
    normalizedProperties[key] = { type: type as DatasetRowSchema["properties"][string]["type"] };
  }
  if (Object.keys(normalizedProperties).length === 0) {
    throw new Error("Dataset row_schema.properties must declare at least one property.");
  }
  let required: string[] | undefined;
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((item) => typeof item !== "string")) {
      throw new Error("Dataset row_schema.required must be an array of strings.");
    }
    for (const key of schema.required as string[]) {
      if (!(key in normalizedProperties)) {
        throw new Error(`Dataset row_schema.required references unknown property "${key}".`);
      }
    }
    const normalizedRequired = [...new Set(schema.required as string[])].sort();
    required = normalizedRequired.length > 0 ? normalizedRequired : undefined;
  }
  return { type: "object", properties: normalizedProperties, ...(required ? { required } : {}) };
}

/** Validate and normalize the ordered dimension contract shared by all dataset writers. */
export function validateDatasetDims(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.some((item) => typeof item !== "string")) {
    throw new Error("Dataset dims must be an array of dimension key names.");
  }
  // Finding #6: reject empty/whitespace-only keys instead of silently dropping them. The old
  // `.filter(Boolean)` ran BEFORE assertSafeKey, so "" / "   " vanished — asymmetric with row_schema
  // property keys, where "" is rejected. Now every key is asserted against DATASET_KEY_PATTERN.
  const seen = new Set<string>();
  const dims: string[] = [];
  for (const raw of input as string[]) {
    const key = raw.trim();
    assertSafeKey("dimension", key);
    if (!seen.has(key)) {
      seen.add(key);
      dims.push(key);
    }
  }
  return dims;
}

/**
 * A row's observedAt as the fixed-width UTC string it is stored as, or `null` when it is not a zoned
 * instant. describeDataset and the default sort compare the stored strings, so every row takes the
 * `toISOString` shape the ingest `now` has: millisecond precision (finer digits are truncated) and a
 * four-digit year. An offset can move a year-0000 or year-9999 instant outside four digits; that
 * instant is refused rather than stored as an extended-year string that no longer sorts.
 */
function utcObservedAt(value: string): string | null {
  const epochMs = isoInstantToEpochMs(value);
  if (epochMs === null) return null;
  const instant = new Date(epochMs);
  const year = instant.getUTCFullYear();
  return year >= 1 && year <= 9999 ? instant.toISOString() : null;
}

// Validate one row's dims + values against the dataset definition. Returns the coerced row parts
// or a list of human-readable errors (never throws — the batch decides atomicity).
function validateRow(
  dataset: DatasetRecord,
  row: DatasetIngestRowInput
): { dims: Record<string, string>; values: Record<string, DatasetCellValue> } | { errors: string[] } {
  const errors: string[] = [];
  const dims: Record<string, string> = emptyRecord();
  const values: Record<string, DatasetCellValue> = emptyRecord();

  if (row === null || typeof row !== "object" || Array.isArray(row)) return { errors: ["row must be an object."] };

  if (row.observedAt !== undefined && utcObservedAt(row.observedAt) === null) {
    errors.push(`observedAt "${row.observedAt}" is not a valid timestamp. Use an ISO-8601 instant with a zone, such as 2026-07-01T00:00:00Z.`);
  }

  const dimKeys = new Set(dataset.dims);
  for (const [key, value] of Object.entries(row.dims ?? {})) {
    if (!dimKeys.has(key)) {
      errors.push(`unknown dimension "${key}" (dataset dims: ${dataset.dims.join(", ") || "none"}).`);
      continue;
    }
    if (value === null || value === undefined) continue;
    // Finding #8: dims are string dimensions — reject non-string values instead of String()-coercing
    // them (a numeric 7 previously landed as the string "7" and became queryable as such).
    if (typeof value !== "string") {
      errors.push(`dimension "${key}" must be a string.`);
      continue;
    }
    dims[key] = value;
  }

  if (!row.values || typeof row.values !== "object" || Array.isArray(row.values)) {
    errors.push("values must be an object.");
    return { errors };
  }

  const props = dataset.rowSchema.properties;
  const required = new Set(dataset.rowSchema.required ?? []);
  for (const [key, value] of Object.entries(row.values)) {
    const prop = props[key];
    if (!prop) {
      errors.push(`unknown value key "${key}".`);
      continue;
    }
    if (value === null || value === undefined) {
      if (required.has(key)) errors.push(`required value "${key}" is null.`);
      continue;
    }
    switch (prop.type) {
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`value "${key}" must be a finite number.`);
        else values[key] = value;
        break;
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) errors.push(`value "${key}" must be an integer.`);
        else values[key] = value;
        break;
      case "string":
        if (typeof value !== "string") errors.push(`value "${key}" must be a string.`);
        else values[key] = value;
        break;
      case "boolean":
        if (typeof value !== "boolean") errors.push(`value "${key}" must be a boolean.`);
        else values[key] = value;
        break;
    }
  }
  for (const key of required) {
    if (!(key in values)) errors.push(`required value "${key}" is missing.`);
  }

  if (errors.length) return { errors };
  return { dims, values };
}

// ------------------------------------------------------------------------------------------------
// Scope + resolution
// ------------------------------------------------------------------------------------------------

export function listDatasetsForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): DatasetRecord[] {
  return (dataset.datasets ?? [])
    .filter((item) => inScope(item, workspaceId, projectId))
    .sort((left, right) => {
      const statusPriority = left.status === right.status ? 0 : left.status === "active" ? -1 : 1;
      return statusPriority || newerFirst(left, right);
    });
}

export function resolveDataset(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; datasetRef: string }
): DatasetRecord | undefined {
  const lookup = normalizeDatasetSlug(input.datasetRef);
  return listDatasetsForScope(dataset, input.workspaceId, input.projectId).find(
    (item) => item.id === input.datasetRef || normalizeDatasetSlug(item.slug) === lookup
  );
}

function voidedIngestIds(dataset: HubDataset, datasetId: UUID): Set<UUID> {
  return new Set(
    (dataset.datasetIngests ?? [])
      .filter((ingest) => ingest.datasetId === datasetId && ingest.voidedAt)
      .map((ingest) => ingest.id)
  );
}

// ------------------------------------------------------------------------------------------------
// Create / update
// ------------------------------------------------------------------------------------------------

export interface CreateDatasetInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  slug?: string;
  description?: string;
  rowSchema: unknown;
  dims?: unknown;
  sourceReceiptId?: UUID;
  metadata?: Record<string, unknown>;
  now?: string;
}

export function createDataset(input: CreateDatasetInput): { record: DatasetRecord; receipt: ToolCallReceipt } {
  assertDatasetWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const name = cleanText(input.name);
  if (!name) throw new Error("Dataset name is required.");
  const slug = normalizeDatasetSlug(input.slug ?? name);
  if (!slug) throw new Error("Dataset slug is required.");
  const rowSchema = validateDatasetRowSchema(input.rowSchema);
  const dims = validateDatasetDims(input.dims);

  const existing = (input.dataset.datasets ?? []).find(
    (item) => item.workspaceId === input.workspaceId && item.status !== "archived" && normalizeDatasetSlug(item.slug) === slug
  );
  if (existing) throw new Error(`Dataset slug already exists in this workspace: ${slug}`);

  const now = input.now ?? new Date().toISOString();
  const record: DatasetRecord = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    ownerId: ownerFor(input.dataset, input.workspaceId, input.actorId),
    name,
    slug,
    description: cleanText(input.description),
    status: "active",
    rowSchema,
    dims,
    sourceReceiptId: input.sourceReceiptId,
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_dataset_create",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(record),
    input: { name: record.name, slug: record.slug, dims: record.dims }
  });

  return { record, receipt };
}

export interface UpdateDatasetInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  datasetRef: string;
  name?: string;
  description?: string;
  status?: DatasetStatus;
  metadata?: Record<string, unknown>;
  now?: string;
}

export function updateDataset(input: UpdateDatasetInput): { record: DatasetRecord; receipt: ToolCallReceipt } {
  assertDatasetWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const current = resolveDataset(input.dataset, input);
  if (!current) throw new Error(`Unknown dataset: ${input.datasetRef}`);
  if (input.status !== undefined && !datasetStatuses.includes(input.status)) {
    throw new Error(`Invalid dataset status: ${input.status}`);
  }
  const now = input.now ?? new Date().toISOString();
  const record: DatasetRecord = {
    ...current,
    name: input.name !== undefined ? cleanText(input.name) || current.name : current.name,
    description: input.description !== undefined ? cleanText(input.description) : current.description,
    status: input.status ?? current.status,
    metadata:
      input.metadata === undefined
        ? current.metadata
        : { ...(current.metadata ?? {}), ...buildSafeEnvelope(input.metadata) },
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_dataset_update",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(record),
    input: { datasetId: current.id, status: record.status }
  });

  return { record, receipt };
}

// ------------------------------------------------------------------------------------------------
// Ingest / void
// ------------------------------------------------------------------------------------------------

export interface IngestDatasetRowsInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  datasetRef: string;
  rows: DatasetIngestRowInput[];
  idempotencyKey?: string;
  sourceReceiptId?: UUID;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface IngestDatasetRowsResult {
  ingest: DatasetIngestRecord;
  rows: DatasetRowRecord[];
  receipt: ToolCallReceipt;
  replayed: boolean;
}

export function ingestDatasetRows(input: IngestDatasetRowsInput): IngestDatasetRowsResult {
  assertDatasetWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const target = resolveDataset(input.dataset, input);
  if (!target) throw new Error(`Unknown dataset: ${input.datasetRef}`);
  if (target.status !== "active") throw new Error(`Dataset ${target.slug} is not active.`);

  const now = input.now ?? new Date().toISOString();

  // Idempotent replay: a SUCCEEDED, non-voided ingest with this key returns the original batch
  // (amendment v1.1 #6 — a failed reservation may be retried with the same key).
  if (input.idempotencyKey) {
    const prior = (input.dataset.datasetIngests ?? []).find(
      (ingest) =>
        ingest.datasetId === target.id &&
        ingest.idempotencyKey === input.idempotencyKey &&
        ingest.status === "succeeded" &&
        !ingest.voidedAt
    );
    if (prior) {
      const priorRows = (input.dataset.datasetRows ?? []).filter((row) => row.ingestId === prior.id);
      const priorReceipt = prior.receiptId
        ? input.dataset.receipts.find((item) => item.id === prior.receiptId)
        : undefined;
      const receipt =
        priorReceipt ??
        createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_dataset_ingest",
          riskLevel: "write",
          status: "executed",
          outputHash: sha256({ ingestId: prior.id, replayed: true }),
          input: { datasetId: target.id, idempotencyKey: input.idempotencyKey, replayed: true }
        });
      return { ingest: prior, rows: priorRows, receipt, replayed: true };
    }
  }

  if (!Array.isArray(input.rows) || input.rows.length === 0) {
    throw new Error("Dataset ingest requires at least one row.");
  }

  // Validate every row FIRST; reject the batch atomically if any row is invalid.
  const validated: Array<{ dims: Record<string, string>; values: Record<string, DatasetCellValue>; observedAt: string }> = [];
  const rejected: Array<{ index: number; errors: string[] }> = [];
  input.rows.forEach((row, index) => {
    const result = validateRow(target, row);
    if ("errors" in result) {
      rejected.push({ index, errors: result.errors });
    } else {
      validated.push({ ...result, observedAt: row.observedAt === undefined ? now : utcObservedAt(row.observedAt)! });
    }
  });
  if (rejected.length) throw new DatasetIngestRejectedError(rejected);

  const ingestId = randomUUID();
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_dataset_ingest",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_dataset_ingest` : undefined,
    outputHash: sha256({ datasetId: target.id, ingestId, rowCount: validated.length }),
    input: { datasetId: target.id, rowCount: validated.length, idempotencyKey: input.idempotencyKey }
  });

  const scope = scoped(input.projectId);
  const ingest: DatasetIngestRecord = {
    id: ingestId,
    workspaceId: input.workspaceId,
    ...scope,
    datasetId: target.id,
    // In-memory/JSONL are single-writer: a batch that reaches this point has fully validated and is
    // committed atomically as `succeeded` (amendment v1.1 #6).
    status: "succeeded",
    rowCount: validated.length,
    idempotencyKey: input.idempotencyKey,
    sourceReceiptId: input.sourceReceiptId,
    receiptId: receipt.id,
    actorId: input.actorId,
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined,
    createdAt: now
  };

  const rows: DatasetRowRecord[] = validated.map((row) => ({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scope,
    datasetId: target.id,
    ingestId,
    observedAt: row.observedAt,
    dims: row.dims,
    values: row.values,
    createdAt: now
  }));

  return { ingest, rows, receipt, replayed: false };
}

export interface VoidDatasetIngestInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  ingestId: UUID;
  reason?: string;
  now?: string;
}

export function voidDatasetIngest(input: VoidDatasetIngestInput): { ingest: DatasetIngestRecord; receipt: ToolCallReceipt } {
  assertDatasetWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const current = (input.dataset.datasetIngests ?? []).find(
    (ingest) => ingest.id === input.ingestId && inScope(ingest, input.workspaceId, input.projectId)
  );
  if (!current) throw new Error(`Unknown dataset ingest: ${input.ingestId}`);
  if (current.voidedAt) throw new Error(`Dataset ingest ${input.ingestId} is already voided.`);

  const now = input.now ?? new Date().toISOString();
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_dataset_void_ingest",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ ingestId: current.id, voided: true }),
    input: { ingestId: current.id, reason: input.reason }
  });

  const ingest: DatasetIngestRecord = {
    ...current,
    voidedAt: now,
    voidedReceiptId: receipt.id,
    metadata: buildSafeEnvelope({ ...(current.metadata ?? {}), voidReason: input.reason })
  };

  return { ingest, receipt };
}

// ------------------------------------------------------------------------------------------------
// Describe (schema + freshness + ingest head)
// ------------------------------------------------------------------------------------------------

export function describeDataset(dataset: HubDataset, target: DatasetRecord): DatasetDescriptor {
  const voided = voidedIngestIds(dataset, target.id);
  const rows = (dataset.datasetRows ?? []).filter((row) => row.datasetId === target.id && !voided.has(row.ingestId));
  const ingests = (dataset.datasetIngests ?? []).filter((ingest) => ingest.datasetId === target.id);
  const lastObservedAt = rows.reduce<string | undefined>(
    (latest, row) => (!latest || row.observedAt > latest ? row.observedAt : latest),
    undefined
  );
  const lastIngestAt = ingests.reduce<string | undefined>(
    (latest, ingest) => (!latest || ingest.createdAt > latest ? ingest.createdAt : latest),
    undefined
  );
  return {
    id: target.id,
    slug: target.slug,
    name: target.name,
    description: target.description,
    status: target.status,
    rowSchema: target.rowSchema,
    dims: target.dims,
    rowCount: rows.length,
    lastObservedAt,
    lastIngestAt,
    ingestCount: ingests.length,
    voidedIngestCount: ingests.filter((ingest) => ingest.voidedAt).length
  };
}

// ------------------------------------------------------------------------------------------------
// Query DSL — validator + TS evaluator (the semantics oracle mirrored by the dataset_query RPC)
// ------------------------------------------------------------------------------------------------

interface ResolvedField {
  raw: string;
  kind: "observed_at" | "dims" | "values";
  key?: string;
}

function resolveField(field: string, target: DatasetRecord): ResolvedField {
  // Finding #7: a missing/non-string field must be a typed validation error, not a raw TypeError
  // from `field.startsWith`.
  if (typeof field !== "string") throw new Error("dataset_query: condition field must be a string.");
  if (field === "observed_at") return { raw: field, kind: "observed_at" };
  if (field.startsWith("dims.")) {
    const key = field.slice("dims.".length);
    assertSafeKey("dimension", key);
    if (!target.dims.includes(key)) throw new Error(`dataset_query: unknown dims key "${key}".`);
    return { raw: field, kind: "dims", key };
  }
  if (field.startsWith("values.")) {
    const key = field.slice("values.".length);
    assertSafeKey("value", key);
    if (!Object.prototype.hasOwnProperty.call(target.rowSchema.properties, key)) {
      throw new Error(`dataset_query: unknown values key "${key}".`);
    }
    return { raw: field, kind: "values", key };
  }
  throw new Error(`dataset_query: invalid field "${field}".`);
}

function isNumericValuesField(field: ResolvedField, target: DatasetRecord): boolean {
  if (field.kind !== "values" || !field.key) return false;
  const type = target.rowSchema.properties[field.key]?.type;
  return type === "number" || type === "integer";
}

// The declared operand type of a resolved field: observed_at wants a datetime, dims want a string,
// values.<key> wants the type from row_schema (number|integer → number, boolean, else string).
type OperandType = "datetime" | "string" | "number" | "boolean";

function fieldOperandType(field: ResolvedField, target: DatasetRecord): OperandType {
  if (field.kind === "observed_at") return "datetime";
  if (field.kind === "dims") return "string";
  const type = field.key ? target.rowSchema.properties[field.key]?.type : undefined;
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  return "string";
}

// Parse a strict ISO-8601 instant to epoch ms, or null when the operand is not a string, does not
// match the zoned grammar, or names an impossible calendar date/time (2026-02-30, month 13, hour 25).
// The grammar and the calendar-field gate live in ./iso-instant.js so every surface that accepts an
// operator-supplied timestamp rejects the same impossible instants — Date.parse alone is NOT enough,
// it silently normalizes 2026-02-30 → 2026-03-02 (finding #2).
function parseObservedAtInstant(value: unknown): number | null {
  return isoInstantToEpochMs(value);
}

// Reject an operand whose runtime type disagrees with the field's declared type (findings #1/#2).
// observed_at requires a strict zoned ISO instant, numeric keys a finite number, string keys/dims a
// string, boolean keys a boolean. Throws a typed `type_mismatch`/`invalid_datetime` validation error.
function assertOperandType(expected: OperandType, value: unknown, rawField: string, op: DatasetQueryOp): void {
  if (expected === "datetime") {
    if (parseObservedAtInstant(value) === null) {
      throw new Error(`dataset_query: "${rawField}" ${op} requires a valid ISO-8601 timestamp value (invalid_datetime).`);
    }
    return;
  }
  if (expected === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`dataset_query: "${rawField}" ${op} requires a numeric value (type_mismatch).`);
    }
    return;
  }
  if (expected === "boolean") {
    if (typeof value !== "boolean") {
      throw new Error(`dataset_query: "${rawField}" ${op} requires a boolean value (type_mismatch).`);
    }
    return;
  }
  if (typeof value !== "string") {
    throw new Error(`dataset_query: "${rawField}" ${op} requires a string value (type_mismatch).`);
  }
}

function scalarText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error("dataset_query: scalar value required.");
}

interface ValidatedQuery {
  where: Array<{ field: ResolvedField; op: DatasetQueryOp; value: DatasetQueryCondition["value"] }>;
  groupBy: ResolvedField[];
  aggregates: Array<{ fn: DatasetAggregateFn; field?: ResolvedField; alias: string }>;
  orderBy: Array<{ field: string; dir: "asc" | "desc" }>;
  limit: number;
  isAggregate: boolean;
}

export function validateDatasetQuery(request: DatasetQueryRequest, target: DatasetRecord): ValidatedQuery {
  // Finding #7: a non-array `where` is a typed validation error, not a raw TypeError from `.map`.
  if (request.where !== undefined && !Array.isArray(request.where)) {
    throw new Error("dataset_query: where must be an array of conditions.");
  }
  const where = (request.where ?? []).map((cond) => {
    if (!cond || typeof cond !== "object" || Array.isArray(cond)) {
      throw new Error("dataset_query: each where condition must be an object.");
    }
    if (!queryOps.has(cond.op)) throw new Error(`dataset_query: unknown op "${cond.op}".`);
    if (typeof cond.field !== "string") throw new Error("dataset_query: condition field must be a string.");
    const field = resolveField(cond.field, target);
    if (cond.op === "in" && !Array.isArray(cond.value)) {
      throw new Error(`dataset_query: op "in" requires an array value for "${cond.field}".`);
    }
    if (orderedOps.has(cond.op) && Array.isArray(cond.value)) {
      throw new Error(`dataset_query: op "${cond.op}" requires a scalar value for "${cond.field}".`);
    }
    // Amendment v1.1 #14: range ops on string dimensions have no ordering semantics — reject in v0.
    if (orderedOps.has(cond.op) && field.kind === "dims") {
      throw new Error(`dataset_query: range op "${cond.op}" is not allowed on a dimension ("${cond.field}").`);
    }
    // Findings #1/#2/#6/#9: type-check the operand(s) against the field's declared type. This is the
    // fix that also removes the RPC parity hazard (Postgres casts must never disagree with JS
    // coercion, because the operands can no longer BE the wrong type).
    const expected = fieldOperandType(field, target);
    if (cond.op === "in") {
      for (const element of cond.value as DatasetCellValue[]) {
        assertOperandType(expected, element, cond.field, cond.op);
      }
    } else if (cond.op === "eq" || cond.op === "neq") {
      // Finding #9: an array operand is not a scalar — reject it (it previously scalarized to null and
      // matched rows MISSING the field).
      if (Array.isArray(cond.value)) {
        throw new Error(`dataset_query: op "${cond.op}" requires a scalar value for "${cond.field}".`);
      }
      assertOperandType(expected, cond.value, cond.field, cond.op);
    } else {
      // Ordered ops. dims already rejected above; finding #6: string/boolean value keys have no
      // ordering semantics either — only numeric values and observed_at support range ops.
      if (expected === "string" || expected === "boolean") {
        throw new Error(
          `dataset_query: range op "${cond.op}" is not allowed on a ${expected} field ("${cond.field}") (type_mismatch).`
        );
      }
      assertOperandType(expected, cond.value, cond.field, cond.op);
    }
    return { field, op: cond.op, value: cond.value };
  });

  const groupBy = (request.groupBy ?? []).map((field) => resolveField(field, target));

  const aggregates = (request.aggregates ?? []).map((agg) => {
    if (!aggregateFns.has(agg.fn)) throw new Error(`dataset_query: unknown fn "${agg.fn}".`);
    if (agg.fn === "count") {
      // Amendment v1.1 #14: count takes no field.
      if (agg.field !== undefined) throw new Error('dataset_query: fn "count" does not take a field.');
      return { fn: agg.fn, field: undefined, alias: agg.as ?? "count" };
    }
    if (!agg.field) throw new Error(`dataset_query: fn "${agg.fn}" requires a field.`);
    const field = resolveField(agg.field, target);
    if (!isNumericValuesField(field, target)) {
      throw new Error(`dataset_query: fn "${agg.fn}" requires a number/integer values.<key>, got "${agg.field}".`);
    }
    return { fn: agg.fn, field, alias: agg.as ?? `${agg.fn}_${field.key}` };
  });

  // Finding #5: duplicate aggregate aliases silently overwrote each other (last write wins) in the
  // group values record — reject them so the output namespace is collision-free.
  const seenAliases = new Set<string>();
  for (const agg of aggregates) {
    if (seenAliases.has(agg.alias)) {
      throw new Error(`dataset_query: duplicate aggregate alias "${agg.alias}" (duplicate_alias).`);
    }
    seenAliases.add(agg.alias);
  }

  const aliasSet = new Set(aggregates.map((agg) => agg.alias));
  const groupFieldSet = new Set(groupBy.map((field) => field.raw));
  const isAggregate = groupBy.length > 0 || aggregates.length > 0;

  const orderBy = (request.orderBy ?? []).map((order) => {
    // Finding #4: an invalid direction was silently coerced to "asc" — reject it with a typed error.
    if (order.dir !== undefined && order.dir !== "asc" && order.dir !== "desc") {
      throw new Error(`dataset_query: orderBy dir "${order.dir}" must be "asc" or "desc" (invalid_order_direction).`);
    }
    const dir: "asc" | "desc" = order.dir === "desc" ? "desc" : "asc";
    if (isAggregate) {
      if (!groupFieldSet.has(order.field) && !aliasSet.has(order.field)) {
        throw new Error(`dataset_query: orderBy "${order.field}" is not a group key or aggregate alias.`);
      }
    } else {
      resolveField(order.field, target); // validate against the grammar
    }
    return { field: order.field, dir };
  });

  // Amendment v1.1 #9: reject, never clamp. Absent → default; integer 1..hard-cap accepted; anything
  // else (0, negative, float, > cap, non-number) → typed validation error.
  let limit = DATASET_QUERY_DEFAULT_LIMIT;
  if (request.limit !== undefined) {
    if (typeof request.limit !== "number" || !Number.isInteger(request.limit)) {
      throw new Error("dataset_query: limit must be an integer.");
    }
    if (request.limit < 1 || request.limit > DATASET_QUERY_HARD_CAP) {
      throw new Error(`dataset_query: limit must be between 1 and ${DATASET_QUERY_HARD_CAP}.`);
    }
    limit = request.limit;
  }

  return { where, groupBy, aggregates, orderBy, limit, isAggregate };
}

function fieldValue(row: DatasetRowRecord, field: ResolvedField): DatasetCellValue | undefined {
  if (field.kind === "observed_at") return row.observedAt;
  if (field.kind === "dims") return field.key ? row.dims[field.key] : undefined;
  return field.key ? row.values[field.key] : undefined;
}

function comparableNumber(field: ResolvedField, value: DatasetCellValue | undefined): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (field.kind === "observed_at") {
    // Finding #3: observed_at compares as a parsed instant for EVERY op (parity with Postgres
    // timestamptz), using the same strict parser as eq/neq/in below.
    return parseObservedAtInstant(value) ?? undefined;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function matchesCondition(row: DatasetRowRecord, cond: ValidatedQuery["where"][number]): boolean {
  const raw = fieldValue(row, cond.field);
  const isObservedAt = cond.field.kind === "observed_at";
  if (cond.op === "eq" || cond.op === "neq") {
    let equal: boolean;
    if (isObservedAt) {
      // Finding #3: observed_at eq/neq compare PARSED INSTANTS, not lexical strings — two encodings
      // of the same instant ("...T00:00:00Z" vs "...T00:00:00.000Z") must agree across op families.
      const left = raw === undefined || raw === null ? null : parseObservedAtInstant(raw);
      const right = parseObservedAtInstant(cond.value);
      equal = left !== null && right !== null && left === right;
    } else {
      const left = scalarText(raw ?? null);
      const right = scalarText(cond.value as DatasetCellValue);
      equal = left === right;
    }
    return cond.op === "eq" ? equal : !equal;
  }
  if (cond.op === "in") {
    if (isObservedAt) {
      const left = raw === undefined || raw === null ? null : parseObservedAtInstant(raw);
      if (left === null) return false;
      return (cond.value as DatasetCellValue[]).some((item) => parseObservedAtInstant(item) === left);
    }
    const left = scalarText(raw ?? null);
    const set = (cond.value as DatasetQueryCondition["value"][]).map((item) => scalarText(item as DatasetCellValue));
    return set.includes(left);
  }
  // ordered ops
  if (cond.field.kind === "dims") {
    // Text ordering for dimension comparisons (mirrors the RPC's text column comparison).
    if (raw === undefined || raw === null) return false;
    const left = String(raw);
    const right = String(cond.value);
    switch (cond.op) {
      case "gte":
        return left >= right;
      case "lte":
        return left <= right;
      case "gt":
        return left > right;
      case "lt":
        return left < right;
    }
  }
  const left = comparableNumber(cond.field, raw);
  const right = comparableNumber(cond.field, cond.value as DatasetCellValue);
  if (left === undefined || right === undefined) return false;
  switch (cond.op) {
    case "gte":
      return left >= right;
    case "lte":
      return left <= right;
    case "gt":
      return left > right;
    case "lt":
      return left < right;
    default:
      return false;
  }
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}

function aggregate(fn: DatasetAggregateFn, field: ResolvedField | undefined, rows: DatasetRowRecord[]): number | null {
  if (fn === "count") return rows.length;
  if (!field) return null;
  const nums = rows
    .map((row) => fieldValue(row, field))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (nums.length === 0) return null;
  switch (fn) {
    case "sum":
      return round6(nums.reduce((total, value) => total + value, 0));
    case "avg":
      return round6(nums.reduce((total, value) => total + value, 0) / nums.length);
    case "min":
      return round6(Math.min(...nums));
    case "max":
      return round6(Math.max(...nums));
    default:
      return null;
  }
}

// Postgres default ordering: asc → nulls last, desc → nulls first.
function compareNullable(
  a: number | string | null,
  b: number | string | null,
  dir: "asc" | "desc",
  numeric: boolean
): number {
  if (a === null && b === null) return 0;
  if (a === null) return dir === "asc" ? 1 : -1;
  if (b === null) return dir === "asc" ? -1 : 1;
  let cmp: number;
  if (numeric) cmp = (a as number) - (b as number);
  else cmp = String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  return dir === "asc" ? cmp : -cmp;
}

function dataIntegrityError(target: DatasetRecord, limit: number, message: string): DatasetQueryResult {
  return {
    dataset: target.slug,
    mode: "error",
    error: { code: "data_integrity", message },
    returned: 0,
    truncated: false,
    limit
  };
}

export function evaluateDatasetQuery(
  target: DatasetRecord,
  rows: DatasetRowRecord[],
  request: DatasetQueryRequest
): DatasetQueryResult {
  const query = validateDatasetQuery(request, target);
  const filtered = rows.filter((row) => query.where.every((cond) => matchesCondition(row, cond)));

  // Amendment v1.1 #5: a numeric aggregate over a non-number value is a data_integrity error result,
  // never a thrown exception — mirrored by the RPC's jsonb_typeof guard. (Unreachable via a
  // schema-validated ingest; this is defence in depth against corrupted/hand-built rows.)
  for (const agg of query.aggregates) {
    if (!agg.field || agg.field.kind !== "values") continue;
    const key = agg.field.key!;
    for (const row of filtered) {
      if (!Object.prototype.hasOwnProperty.call(row.values, key)) continue;
      if (typeof row.values[key] !== "number") {
        return dataIntegrityError(target, query.limit, `values.${key} holds a non-numeric value; ${agg.fn} cannot be computed.`);
      }
    }
  }

  if (!query.isAggregate) {
    const sorted = [...filtered].sort((left, right) => {
      for (const order of query.orderBy) {
        const field = resolveField(order.field, target);
        const numeric = field.kind === "observed_at" || isNumericValuesField(field, target);
        const a = numeric ? comparableNumber(field, fieldValue(left, field)) ?? null : (fieldValue(left, field) ?? null);
        const b = numeric ? comparableNumber(field, fieldValue(right, field)) ?? null : (fieldValue(right, field) ?? null);
        const cmp = compareNullable(a as number | string | null, b as number | string | null, order.dir, numeric);
        if (cmp !== 0) return cmp;
      }
      // Amendment v1.1 #14: deterministic default order for plain selects — observed_at ASC,
      // ingest_id ASC, id ASC (required for TS↔RPC parity).
      if (left.observedAt !== right.observedAt) return left.observedAt < right.observedAt ? -1 : 1;
      if (left.ingestId !== right.ingestId) return left.ingestId < right.ingestId ? -1 : 1;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    const truncated = sorted.length > query.limit;
    const page = sorted.slice(0, query.limit);
    const outRows: DatasetQueryRow[] = page.map((row) => ({
      id: row.id,
      observedAt: row.observedAt,
      dims: row.dims,
      values: row.values
    }));
    return {
      dataset: target.slug,
      mode: "rows",
      rows: outRows,
      returned: outRows.length,
      truncated,
      limit: query.limit
    };
  }

  // Aggregate: group rows, compute aggregates.
  const groups = new Map<string, { key: Record<string, string | null>; rows: DatasetRowRecord[] }>();
  for (const row of filtered) {
    const key: Record<string, string | null> = emptyRecord();
    for (const field of query.groupBy) {
      const value = fieldValue(row, field);
      key[field.raw] = value === undefined || value === null ? null : String(value);
    }
    const signature = JSON.stringify(query.groupBy.map((field) => key[field.raw]));
    const bucket = groups.get(signature);
    if (bucket) bucket.rows.push(row);
    else groups.set(signature, { key, rows: [row] });
  }

  // No groupBy over an empty filtered set still yields ONE aggregate group (count=0, others null) —
  // this mirrors SQL `select agg(...) from t` returning a single row, and is what KPI computation
  // relies on to distinguish "insufficient-data" (null) from a real zero.
  if (query.groupBy.length === 0 && query.aggregates.length > 0 && groups.size === 0) {
    groups.set("[]", { key: {}, rows: [] });
  }

  let entries = [...groups.values()].map((bucket) => {
    const values: Record<string, number | null> = emptyRecord();
    for (const agg of query.aggregates) values[agg.alias] = aggregate(agg.fn, agg.field, bucket.rows);
    return { group: bucket.key, values };
  });

  const aliasNumeric = new Set(query.aggregates.map((agg) => agg.alias));
  entries = entries.sort((left, right) => {
    for (const order of query.orderBy) {
      const isAlias = aliasNumeric.has(order.field);
      const a = isAlias ? left.values[order.field] : (left.group[order.field] ?? null);
      const b = isAlias ? right.values[order.field] : (right.group[order.field] ?? null);
      const numeric = isAlias || order.field === "observed_at";
      const cmp = compareNullable(a ?? null, b ?? null, order.dir, numeric);
      if (cmp !== 0) return cmp;
    }
    // Deterministic tiebreak: group keys ascending, in order.
    for (const field of query.groupBy) {
      const cmp = compareNullable(left.group[field.raw] ?? null, right.group[field.raw] ?? null, "asc", false);
      if (cmp !== 0) return cmp;
    }
    return 0;
  });

  const truncated = entries.length > query.limit;
  const page: DatasetQueryGroup[] = entries.slice(0, query.limit);
  return {
    dataset: target.slug,
    mode: "aggregate",
    groups: page,
    returned: page.length,
    truncated,
    limit: query.limit
  };
}

// The full query path over a HubDataset: resolve the dataset in scope, exclude voided-ingest rows,
// evaluate. Used by the in-memory/JSONL backends and the Supabase RPC fallback.
export function queryDataset(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; request: DatasetQueryRequest }
): DatasetQueryResult {
  const target = resolveDataset(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    datasetRef: input.request.dataset
  });
  if (!target) throw new Error(`Unknown dataset: ${input.request.dataset}`);
  const voided = voidedIngestIds(dataset, target.id);
  const rows = (dataset.datasetRows ?? []).filter((row) => row.datasetId === target.id && !voided.has(row.ingestId));
  return evaluateDatasetQuery(target, rows, input.request);
}
