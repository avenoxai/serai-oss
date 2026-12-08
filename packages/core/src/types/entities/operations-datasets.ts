// Operations Layer v1 (ADR docs/architecture/adr-operations-layer-v1.md).
// Two thin primitives: Datasets (the typed, append-only, queryable observation store) and
// Operations (the named living binding + per-cycle compounding ledger). Field names track the ADR.
import type {
  DatasetAggregateFn,
  DatasetIngestStatus,
  DatasetQueryOp,
  DatasetRowSchemaType,
  DatasetStatus,
  KpiDirection,
  KpiMeasurementSource,
  OperationCycleStatus,
  OperationDatasetLinkRole,
  OperationStatus,
  UUID
} from "../enums.js";
import type { ScopedResource } from "./_base.js";

// ----------------------------------------------------------------------------------------------
// Datasets
// ----------------------------------------------------------------------------------------------

/** A single property in a dataset row schema — the JSON Schema subset the ADR pins. */
export interface DatasetRowSchemaProperty {
  type: DatasetRowSchemaType;
}

/**
 * The JSON Schema subset describing one row's `values` object: top-level `type:"object"`,
 * `properties` keyed by name with a scalar `type`, and an optional `required[]`.
 */
export interface DatasetRowSchema {
  type: "object";
  properties: Record<string, DatasetRowSchemaProperty>;
  required?: string[];
}

/** A versioned dataset resource (resource_versions kind `dataset`). */
export interface DatasetRecord extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  name: string;
  slug: string;
  description: string;
  status: DatasetStatus;
  rowSchema: DatasetRowSchema;
  /** Ordered dimension key names, e.g. ["channel","post_id"]. */
  dims: string[];
  sourceReceiptId?: UUID;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** One batch load — the receipt-economy unit (one receipt per batch, never per row). */
export interface DatasetIngestRecord extends ScopedResource {
  id: UUID;
  datasetId: UUID;
  // Amendment v1.1 #6: reserve→commit lifecycle. In-memory/JSONL are single-writer and only ever
  // emit `succeeded`. Idempotency replay matches only `succeeded` ingests; a `failed` reservation is
  // retryable with the same key.
  status: DatasetIngestStatus;
  rowCount: number;
  idempotencyKey?: string;
  /** The governed call whose output produced these rows, when known. */
  sourceReceiptId?: UUID;
  /** The ingest's own receipt. */
  receiptId?: UUID;
  voidedAt?: string;
  voidedReceiptId?: UUID;
  actorId: UUID;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

/** A scalar cell value permitted in a dataset row (validated against the dataset row schema). */
export type DatasetCellValue = number | string | boolean;

/** An append-only accumulated observation. Rows of a voided ingest are excluded from every query. */
export interface DatasetRowRecord extends ScopedResource {
  id: UUID;
  datasetId: UUID;
  ingestId: UUID;
  /** The time axis. */
  observedAt: string;
  /** {key: string-value} for this row; keys are a subset of dataset.dims. */
  dims: Record<string, string>;
  /** Validated against the dataset row schema at ingest. */
  values: Record<string, DatasetCellValue>;
  createdAt: string;
}

// A single raw row supplied to ingest before it becomes a DatasetRowRecord.
export interface DatasetIngestRowInput {
  observedAt?: string;
  dims?: Record<string, string>;
  values: Record<string, DatasetCellValue>;
}

// ----------------------------------------------------------------------------------------------
// Query DSL (structured deterministic query — not semantic top-k; capped with an honest `truncated` flag)
// ----------------------------------------------------------------------------------------------

export type DatasetQueryScalar = number | string | boolean;

export interface DatasetQueryCondition {
  /** `observed_at` | `dims.<key>` | `values.<key>`. */
  field: string;
  op: DatasetQueryOp;
  value: DatasetQueryScalar | DatasetQueryScalar[];
}

export interface DatasetQueryAggregate {
  fn: DatasetAggregateFn;
  /** Required for sum/avg/min/max (a `values.<key>`); omitted for count. */
  field?: string;
  as?: string;
}

export interface DatasetQueryOrderBy {
  field: string;
  dir?: "asc" | "desc";
}

export interface DatasetQueryRequest {
  /** Dataset id or slug. */
  dataset: string;
  where?: DatasetQueryCondition[];
  groupBy?: string[];
  aggregates?: DatasetQueryAggregate[];
  orderBy?: DatasetQueryOrderBy[];
  limit?: number;
}

export interface DatasetQueryRow {
  id: UUID;
  observedAt: string;
  dims: Record<string, string>;
  values: Record<string, DatasetCellValue>;
}

export interface DatasetQueryGroup {
  /** Keyed by the original groupBy field string (e.g. "dims.channel"). */
  group: Record<string, string | null>;
  /** Keyed by the aggregate alias. */
  values: Record<string, number | null>;
}

// Amendment v1.1 #5: a numeric cast over a non-number value surfaces as a typed error RESULT
// (never a thrown SQL exception); the TS evaluator and the RPC return the identical shape.
export interface DatasetQueryError {
  code: "data_integrity";
  message: string;
}

export interface DatasetQueryResult {
  dataset: string;
  mode: "rows" | "aggregate" | "error";
  rows?: DatasetQueryRow[];
  groups?: DatasetQueryGroup[];
  error?: DatasetQueryError;
  returned: number;
  truncated: boolean;
  limit: number;
}

// A read summary for a dataset (schema, dims, freshness, ingest head).
export interface DatasetDescriptor {
  id: UUID;
  slug: string;
  name: string;
  description: string;
  status: DatasetStatus;
  rowSchema: DatasetRowSchema;
  dims: string[];
  rowCount: number;
  lastObservedAt?: string;
  lastIngestAt?: string;
  ingestCount: number;
  voidedIngestCount: number;
}

// ----------------------------------------------------------------------------------------------
// Operations
// ----------------------------------------------------------------------------------------------

export interface OperationKpiSource {
  /** Dataset id or slug. */
  dataset: string;
  aggregate: { fn: DatasetAggregateFn; field?: string };
  /** `$cycleStart` / `$cycleEnd` are substituted from the cycle window at close. */
  where?: DatasetQueryCondition[];
}

export interface OperationKpi {
  key: string;
  label: string;
  unit?: string;
  direction: KpiDirection;
  target: number;
  /** Present ⇒ computed at cycle close via dataset_query; absent ⇒ agent-reported. */
  source?: OperationKpiSource;
  // Amendment v1.1 #10: a cumulative KPI may omit the `>= $cycleStart` lower bound (measures from
  // the start of time); a non-cumulative KPI source MUST be half-open on observed_at
  // (`>= $cycleStart AND < $cycleEnd`), validated at operation create/update.
  cumulative?: boolean;
}

/** A versioned operation resource (resource_versions kind `operation`). */
export interface OperationRecord extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  name: string;
  slug: string;
  objective: string;
  status: OperationStatus;
  kpis: OperationKpi[];
  // References — all nullable, all by id/slug; the operation composes, never copies.
  goalProfileId?: UUID;
  recipeId?: UUID;
  playbookSkillSlug?: string;
  runbookDocumentId?: UUID;
  scheduleId?: UUID;
  sourceReceiptId?: UUID;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface OperationDatasetLink extends ScopedResource {
  id: UUID;
  operationId: UUID;
  datasetId: UUID;
  role: OperationDatasetLinkRole;
  createdAt: string;
}

export interface OperationKpiMeasurement {
  value: number | null;
  source: KpiMeasurementSource;
}

/** The compounding ledger — one row per cycle. */
export interface OperationCycleRecord extends ScopedResource {
  id: UUID;
  operationId: UUID;
  cycleNumber: number;
  status: OperationCycleStatus;
  openedAt: string;
  closedAt?: string;
  /** The data window this cycle covers. */
  windowStart: string;
  windowEnd: string;
  runId?: UUID;
  taskId?: UUID;
  actorId: UUID;
  /** {key: {value, source}}. */
  kpiMeasurements: Record<string, OperationKpiMeasurement>;
  outcomeSummary?: string;
  nextCycleNotes?: string;
  receiptId?: UUID;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

// An agent-reported KPI measurement supplied at cycle close.
export interface OperationCycleReportedKpi {
  key: string;
  value: number | null;
}

// ----------------------------------------------------------------------------------------------
// Operation brief (the deterministic compounding read; pointers, not bodies)
// ----------------------------------------------------------------------------------------------

export interface OperationBriefKpi {
  key: string;
  label: string;
  unit?: string;
  direction: KpiDirection;
  target: number;
  lastValue: number | null;
  lastSource?: KpiMeasurementSource;
  /** lastValue − target (signed); null when no measurement. */
  delta: number | null;
  /** True/false against target+direction; null when no measurement. */
  onTrack: boolean | null;
  /** Oldest → newest over the last K closed cycles. */
  trend: Array<{ cycleNumber: number; value: number | null }>;
}

export interface OperationBriefCycle {
  cycleNumber: number;
  status: OperationCycleStatus;
  windowStart: string;
  windowEnd: string;
  measurements: Record<string, OperationKpiMeasurement>;
  outcomeSummary?: string;
  nextCycleNotes?: string;
}

export interface OperationBriefDataset {
  datasetId: UUID;
  slug: string;
  name: string;
  role: OperationDatasetLinkRole;
  rowCount: number;
  lastObservedAt?: string;
  lastIngestAt?: string;
}

export interface OperationBrief {
  operationId: UUID;
  slug: string;
  name: string;
  objective: string;
  status: OperationStatus;
  kpis: OperationBriefKpi[];
  recentCycles: OperationBriefCycle[];
  openCycle?: OperationBriefCycle;
  datasets: OperationBriefDataset[];
  playbook: {
    skillSlug?: string;
    recipeId?: UUID;
    runbookDocumentId?: UUID;
  };
  goalProfileId?: UUID;
  scheduleId?: UUID;
  /** Honest-truncation flag: a section omitted a member due to budget, not emptiness. */
  truncated: boolean;
}
