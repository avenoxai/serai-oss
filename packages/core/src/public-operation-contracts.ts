import { z } from "zod";
import { PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT, PUBLIC_OPERATION_BRIEF_CYCLE_MAX } from "./operations.js";
export { PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT, PUBLIC_OPERATION_BRIEF_CYCLE_MAX } from "./operations.js";

/**
 * Runtime input authority for the complete dataset/operation family. Compact tokens stay wire
 * compatible with installed catalogs; the paired Zod field is the executable shape. Transport
 * scope and invocation controls are deliberately absent: neither can grant domain authority.
 */
function field<S extends z.ZodTypeAny>(compact: string, schema: S) { return { compact, schema }; }
const string = () => field("string", z.string());
const optionalString = () => field("string?", z.string().optional());
const optionalObject = () => field("object?", z.record(z.unknown()).optional());
const nullableReference = () => field("string|null?", z.string().nullable().optional());
const operationStatus = z.enum(["draft", "active", "paused", "archived"]);
const cell = z.union([z.number().finite(), z.string(), z.boolean()]);
const queryCondition = z.object({
  field: z.string(), op: z.enum(["eq", "neq", "in", "gte", "lte", "gt", "lt"]),
  value: z.union([cell, z.array(cell)])
}).strict();
const queryAggregate = z.object({
  fn: z.enum(["sum", "avg", "min", "max", "count"]), field: z.string().optional(), as: z.string().optional()
}).strict();
const queryOrder = z.object({ field: z.string(), dir: z.enum(["asc", "desc"]).optional() }).strict();
const ingestRow = z.object({
  observedAt: z.string().optional(), dims: z.record(z.string()).optional(), values: z.record(cell)
}).strict();
const reportedKpis = z.union([
  z.array(z.object({ key: z.string(), value: z.number().finite().nullable() }).strict()),
  z.record(z.number().finite().nullable())
]);

export const PUBLIC_OPERATION_LIST_DEFAULT = 50;
export const PUBLIC_OPERATION_LIST_MAX = 200;
const listLimit = () => field("number?", z.number().int().min(1).max(PUBLIC_OPERATION_LIST_MAX)
  .default(PUBLIC_OPERATION_LIST_DEFAULT));

export const publicOperationContracts = {
  "hub.dataset_create": {
    name: string(), slug: optionalString(), description: optionalString(),
    rowSchema: field("DatasetRowSchema", z.record(z.unknown())),
    dims: field("string[]?", z.array(z.string()).optional()),
    sourceReceiptId: optionalString(), metadata: optionalObject()
  },
  "hub.dataset_update": {
    datasetRef: string(), name: optionalString(), description: optionalString(),
    status: field("active|archived?", z.enum(["active", "archived"]).optional()), metadata: optionalObject()
  },
  "hub.dataset_ingest": {
    datasetRef: string(), rows: field("DatasetIngestRowInput[]", z.array(ingestRow).min(1)),
    idempotencyKey: optionalString(), sourceReceiptId: optionalString(), metadata: optionalObject()
  },
  "hub.dataset_void_ingest": { ingestId: string(), reason: optionalString() },
  "hub.dataset_query": {
    dataset: string(), where: field("DatasetQueryCondition[]?", z.array(queryCondition).optional()),
    groupBy: field("string[]?", z.array(z.string()).optional()),
    aggregates: field("DatasetQueryAggregate[]?", z.array(queryAggregate).optional()),
    orderBy: field("DatasetQueryOrderBy[]?", z.array(queryOrder).optional()),
    // The query engine owns its cap and invalid-limit explanation; this pins the wire type only.
    limit: field("number?", z.number().finite().optional())
  },
  "hub.dataset_list": { limit: listLimit() },
  "hub.dataset_describe": { datasetRef: string() },
  "hub.operation_create": {
    name: string(), slug: optionalString(), objective: optionalString(),
    status: field("OperationStatus?", operationStatus.optional()),
    kpis: field("OperationKpi[]?", z.array(z.record(z.unknown())).optional()),
    goalProfileId: optionalString(), recipeId: optionalString(), playbookSkillSlug: optionalString(),
    runbookDocumentId: optionalString(), scheduleId: optionalString(),
    sourceReceiptId: optionalString(), metadata: optionalObject()
  },
  "hub.operation_update": {
    operationRef: string(), name: optionalString(), objective: optionalString(),
    kpis: field("OperationKpi[]?", z.array(z.record(z.unknown())).optional()),
    goalProfileId: nullableReference(), recipeId: nullableReference(), playbookSkillSlug: nullableReference(),
    runbookDocumentId: nullableReference(), scheduleId: nullableReference(), metadata: optionalObject()
  },
  "hub.operation_set_status": {
    operationRef: string(), status: field("draft|active|paused|archived", operationStatus)
  },
  "hub.operation_link_dataset": {
    operationRef: string(), datasetRef: string(), role: field("read|write?", z.enum(["read", "write"]).optional())
  },
  "hub.operation_brief": {
    operationRef: string(), cycleLimit: field("number?", z.number().int().safe().nonnegative()
      .describe(`Recent completed cycles; omitted uses ${PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT}, zero omits history, and the hub caps values at ${PUBLIC_OPERATION_BRIEF_CYCLE_MAX}.`).optional())
  },
  "hub.operation_list": { limit: listLimit() },
  "hub.operation_cycle_open": {
    operationRef: string(), assignedActorId: optionalString(), scheduleId: optionalString(),
    dueAt: optionalString(), windowStart: optionalString(), windowEnd: optionalString(),
    intervalMinutes: field("number?", z.number().int().safe().positive().optional()), idempotencyKey: optionalString()
  },
  "hub.operation_cycle_close": {
    cycleId: string(), outcomeSummary: string(), nextCycleNotes: optionalString(),
    reportedKpis: field("OperationCycleReportedKpiInput?", reportedKpis.optional())
  },
  "hub.operation_cycle_abandon": { cycleId: string(), reason: optionalString() }
} as const;

export type PublicOperationName = keyof typeof publicOperationContracts;
type OperationShape<N extends PublicOperationName> = {
  [K in keyof (typeof publicOperationContracts)[N]]:
    (typeof publicOperationContracts)[N][K] extends { schema: infer S extends z.ZodTypeAny } ? S : never
};
export type PublicOperationInput<N extends PublicOperationName> = z.output<z.ZodObject<OperationShape<N>>>;
export type ParsedPublicOperationInput<N extends PublicOperationName, T extends "cli" | "mcp" | "native"> =
  T extends "cli" ? N extends "hub.dataset_list" | "hub.operation_list" ? { limit?: number } : PublicOperationInput<N>
    : PublicOperationInput<N>;

export function isPublicOperationName(name: string): name is PublicOperationName {
  return Object.hasOwn(publicOperationContracts, name);
}

/** No catalog hydration, provider imports, or mutable tool rows are needed to build these fields. */
export function publicOperationInputShape<N extends PublicOperationName>(name: N): OperationShape<N> {
  return Object.fromEntries(Object.entries(publicOperationContracts[name])
    .map(([key, value]) => [key, value.schema])) as OperationShape<N>;
}

/** Installed compact catalog metadata retains the exact predecessor spelling. */
export function publicOperationCatalogSchema(name: PublicOperationName): Record<string, string> {
  return Object.fromEntries(Object.entries(publicOperationContracts[name]).map(([key, value]) => [key, value.compact]));
}

/**
 * Explicit CLI presentation exception: a list handler that receives no limit lists everything,
 * and zero means an empty page. The `hub` binary's shared `--limit` flag still defaults to 16
 * when it is not typed, so that default is what an untyped command line receives. The flag
 * adapter retains its historical floor/clamp; MCP/native use bounded pages (50/200).
 * This is a transport convention, never an implicit change to a core query default.
 */
export const PUBLIC_OPERATION_TRANSPORT_CONVENTIONS = {
  cli: { listLimit: "handler-omitted-all; shared-flag-default-16; floor-and-clamp-to-zero" },
  mcp: { listLimit: "default-50; integer-1-through-200" },
  native: { listLimit: "default-50; integer-1-through-200" }
} as const;

// Record keys are caller content, unlike the fixed fields published by the contract. A key may
// itself contain a credential; errors show its position as a wildcard without echoing it.
const safeErrorFields = new Set([
  ...Object.values(publicOperationContracts).flatMap(contract => Object.keys(contract)),
  "observedAt", "dims", "values", "field", "op", "value", "fn", "as", "dir", "key"
]);

const publicOperationInputErrors = new WeakSet<object>();

export class PublicOperationInputError extends Error {
  /** Recognize domain diagnostics without inspecting arbitrary values thrown by input traps. */
  static is(error: unknown): error is PublicOperationInputError {
    return publicOperationInputErrors.has(error as object);
  }

  readonly code = "invalid_tool_input";
  readonly fieldErrors: Array<{ field: string; code: string; message: string }>;
  readonly omittedIssueCount: number;
  constructor(name: PublicOperationName, error: z.ZodError) {
    const fields = error.issues.slice(0, 16).map(issue => {
      const rawPath = issue.path.slice(0, 16).map(part => typeof part === "number"
        ? String(part)
        : safeErrorFields.has(part) ? part : "*").join(".");
      const field = rawPath && rawPath.length <= 160 ? rawPath : "$input";
      return { field, code: issue.code, message: `Invalid field ${field} for ${name}; load its input schema.` };
    });
    super(fields.map(field => field.message).join(" "));
    this.name = "PublicOperationInputError";
    publicOperationInputErrors.add(this);
    this.fieldErrors = fields;
    this.omittedIssueCount = Math.max(0, error.issues.length - fields.length);
  }
}

export function parsePublicOperationInput<N extends PublicOperationName, T extends "cli" | "mcp" | "native" = "native">(
  name: N, input: unknown, options: { transport?: T } = {}
): ParsedPublicOperationInput<N, T> {
  const shape = publicOperationInputShape(name);
  const cliList = options.transport === "cli" && (name === "hub.dataset_list" || name === "hub.operation_list");
  const result = z.object(cliList
    ? { ...shape, limit: z.number().int().nonnegative().optional() }
    : shape).strict().safeParse(input);
  if (!result.success) throw new PublicOperationInputError(name, result.error);
  return result.data as ParsedPublicOperationInput<N, T>;
}

/** Catalog admission checks supplied values before policy/idempotency; omission stays handler-owned. */
export function validatePublicOperationFields(name: PublicOperationName, input: unknown): void {
  // `undefined` cannot be authored on the JSON wire; like the compact catalog check, treat an
  // undefined-valued key (object-literal adapters keep them) as omission, not an unknown field.
  const supplied = input && typeof input === "object" && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
    : input;
  const result = z.object(publicOperationInputShape(name)).partial().strict().safeParse(supplied);
  if (!result.success) throw new PublicOperationInputError(name, result.error);
}

/** Forward every declared domain field; invocation scope/control fields stay in their envelope. */
export function selectPublicOperationInput<N extends PublicOperationName>(name: N, input: Record<string, unknown>): PublicOperationInput<N> {
  return parsePublicOperationInput(name, Object.fromEntries(Object.keys(publicOperationContracts[name])
    .filter(key => Object.hasOwn(input, key))
    .map(key => [key, input[key]])));
}
