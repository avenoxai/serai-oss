import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { isRawObjectJsonSchema } from "../delegation.js";
import { isPublicOperationName, PublicOperationInputError, validatePublicOperationFields } from "../public-operation-contracts.js";

export type CatalogInputSchemaKind = "compact" | "json-schema";

// Recognize our own diagnostics without reflecting on an arbitrary thrown value.
const validationErrors = new WeakSet<object>();

export class ToolInputValidationError extends Error {
  readonly code: "invalid_tool_input" | "unsupported_tool_input_schema";
  readonly schemaKind: CatalogInputSchemaKind;
  readonly field?: string;
  readonly expected?: string;

  constructor(input: {
    message: string;
    code?: "invalid_tool_input" | "unsupported_tool_input_schema";
    schemaKind: CatalogInputSchemaKind;
    field?: string;
    expected?: string;
  }) {
    super(input.message);
    this.name = "ToolInputValidationError";
    validationErrors.add(this);
    this.code = input.code ?? "invalid_tool_input";
    this.schemaKind = input.schemaKind;
    this.field = input.field;
    this.expected = input.expected;
  }
}

/**
 * Deepest container nesting (objects and arrays, the top-level value counting as one) a governed
 * invocation input may carry. The hub canonicalizes and hashes the input before any schema check,
 * and that canonicalization recurses once per level, so an input nested far past any real tool
 * shape would exhaust the stack instead of being refused. 64 levels is far above every catalog
 * schema in use and far below the depth at which recursion fails.
 */
export const TOOL_INPUT_MAX_DEPTH = 64;

/** A governed invocation input (or host command request) nested deeper than `TOOL_INPUT_MAX_DEPTH`. */
export class ToolInputDepthError extends Error {
  readonly code = "invalid_tool_input" as const;
  readonly field: string;
  readonly limit: number;

  constructor(field: string, limit: number) {
    super(`${field} nests deeper than ${limit} levels.`);
    this.name = "ToolInputDepthError";
    this.field = field;
    this.limit = limit;
  }
}

/** A payload whose properties cannot be inspected before hashing or execution. */
export class ToolInputInspectionError extends Error {
  readonly code = "invalid_tool_input" as const;

  constructor(readonly field: string) {
    super(`${field} properties could not be inspected.`);
    this.name = "ToolInputInspectionError";
  }
}

/**
 * Refuses a value whose object/array nesting exceeds `limit`, walking it with an explicit stack so
 * the check itself cannot overflow. A cyclic value never bottoms out and is refused the same way.
 * Nonfinite custom limits use the default bound; explicit finite limits retain their exact meaning.
 */
export function assertToolInputDepth(value: unknown, field: string, limit: number = TOOL_INPUT_MAX_DEPTH): void {
  if (!Number.isFinite(limit)) limit = TOOL_INPUT_MAX_DEPTH;
  const pending: Array<{ node: object; depth: number }> = [];
  if (value !== null && typeof value === "object") pending.push({ node: value, depth: 1 });
  while (pending.length > 0) {
    const { node, depth } = pending.pop()!;
    if (depth > limit) throw new ToolInputDepthError(field, limit);
    // Read data properties through their descriptors so the walk never runs an accessor: accessor-backed
    // input is refused later, before hashing, by the plain-data check, and must not execute here first.
    try {
      for (const key of Object.keys(node)) {
        const descriptor = Object.getOwnPropertyDescriptor(node, key);
        if (!descriptor || !("value" in descriptor)) continue;
        const child: unknown = descriptor.value;
        if (child !== null && typeof child === "object") pending.push({ node: child, depth: depth + 1 });
      }
    } catch {
      // Reflection can run Proxy traps. Never inspect or stringify what a trap threw.
      throw new ToolInputInspectionError(field);
    }
  }
}

type CompactSchema =
  | { kind: "unknown"; expected: string }
  | { kind: "handler-owned-object"; expected: string }
  | { kind: "string"; expected: string }
  | { kind: "number"; expected: string }
  | { kind: "boolean"; expected: string }
  | { kind: "null"; expected: string }
  | { kind: "object"; expected: string }
  | {
      kind: "object-shape";
      expected: string;
      fields: Record<string, { schema: CompactSchema; required: boolean }>;
      additionalProperties: boolean;
    }
  | { kind: "array"; expected: string; item?: CompactSchema }
  | { kind: "record"; expected: string; value: CompactSchema }
  | { kind: "structural-union"; expected: string; variants: CompactSchema[] }
  | { kind: "union"; expected: string; values: string[] };

// Named compact tokens expose a runtime shape, not a second schema language. Their
// domain-level membership is still checked by the native handler that owns the type.
// This boundary rejects only structural lies (for example AgentSurface=3) and leaves
// semantic validation/error wording with that canonical handler.
const namedStringTokens = new Set([
  "AgentSurface",
  "CompactionArtifactKind",
  "ContextSourceType",
  "DiagnosticsRedactionPolicy",
  "EncryptionKeyScope",
  "GoalStatus",
  "InboundEventStatus",
  "IntegrationProvider",
  "McpConnectionTransport",
  "ModeName",
  "OperationStatus",
  "OwnerElevationTier",
  "ReceiptStatus",
  "ResourceAudience",
  "RiskLevel",
  "RunEventKind",
  "RunEventStatus",
  "SeatProfileEventType",
  "SeatProfileInjectionMode",
  "SeatProfileStatus",
  "SeatProfileVisibility",
  "SeatRole",
  "SeatTemplateStatus",
  "SensitivityLevel",
  "ShareableResourceKind",
  "SharePermission",
  "SkillForgeFeedbackVerdict",
  "SoulEventType",
  "SoulInjectionMode",
  "TriggerKind",
  "TriggerManagedBy",
  "TriggerStatus",
  "VersionedResourceKind",
  "WarRoomEventType",
  "WorkflowLiveKind",
  "WorkflowLiveStatus",
  "WorkflowScheduleTargetKind"
]);

const namedComplexTokens = new Set([
  "DatasetIngestRowInput",
  "DatasetQueryAggregate",
  "DatasetQueryCondition",
  "DatasetQueryOrderBy",
  "DatasetRowSchema",
  "NormalizedSkill",
  "OperationCycleReportedKpi",
  "OperationKpi"
]);

const rawSchemaValidators = new WeakMap<object, JsonSchemaValidator<Record<string, unknown>>>();

function rawValidatorFor(
  toolName: string,
  schema: Record<string, unknown>
): JsonSchemaValidator<Record<string, unknown>> {
  const cached = rawSchemaValidators.get(schema);
  if (cached) return cached;
  try {
    // Ajv providers cache registered `$id` values. Catalog entries are independent contracts,
    // so two distinct schema objects may legitimately reuse an upstream/provider `$id` while
    // advertising different shapes. Compile each schema object in an isolated provider and
    // cache only the resulting validator by object identity.
    const compiled = new AjvJsonSchemaValidator()
      .getValidator<Record<string, unknown>>(schema as JsonSchemaType);
    rawSchemaValidators.set(schema, compiled);
    return compiled;
  } catch (error) {
    throw new ToolInputValidationError({
      message: `Tool ${toolName} advertises an invalid raw JSON Schema: ${error instanceof Error ? error.message : String(error)}`,
      code: "unsupported_tool_input_schema",
      schemaKind: "json-schema"
    });
  }
}

function unsupportedCompactToken(toolName: string, field: string, token: string): never {
  throw new ToolInputValidationError({
    message: `Tool ${toolName} advertises unsupported input schema token ${JSON.stringify(token)} for field ${JSON.stringify(field)}.`,
    code: "unsupported_tool_input_schema",
    schemaKind: "compact",
    field,
    expected: token
  });
}

function compactSchemaFor(toolName: string, field: string, advertisedToken: unknown): CompactSchema {
  if (typeof advertisedToken !== "string") return unsupportedCompactToken(toolName, field, "<non-string>");
  if (!advertisedToken.trim()) return unsupportedCompactToken(toolName, field, advertisedToken);
  const token = advertisedToken.endsWith("?") ? advertisedToken.slice(0, -1) : advertisedToken;
  if (!token || token.endsWith("?")) return unsupportedCompactToken(toolName, field, token);

  if (token.endsWith("[]")) {
    const itemToken = token.slice(0, -2);
    return {
      kind: "array",
      expected: token,
      item: compactSchemaFor(toolName, field, itemToken)
    };
  }

  // Dataset ingest owns domain-level row-schema validation, but its idempotency lookup happens
  // before that handler logic. Pin the public row container here so malformed replays cannot
  // bypass the catalog boundary and return a prior successful ingest.
  if (token === "DatasetIngestRowInput") {
    const cellValue: CompactSchema = {
      kind: "structural-union",
      expected: "number|string|boolean",
      variants: [
        { kind: "number", expected: "number" },
        { kind: "string", expected: "string" },
        { kind: "boolean", expected: "boolean" }
      ]
    };
    return {
      kind: "object-shape",
      expected: token,
      fields: {
        observedAt: { schema: { kind: "string", expected: "string" }, required: false },
        dims: {
          schema: {
            kind: "record",
            expected: "Record<string, string>",
            value: { kind: "string", expected: "string" }
          },
          required: false
        },
        values: {
          schema: {
            kind: "record",
            expected: "Record<string, number|string|boolean>",
            value: cellValue
          },
          required: true
        }
      },
      additionalProperties: false
    };
  }

  // The public operation-cycle close contract intentionally accepts both a canonical list and
  // an ergonomic key/value map. Keep that dual shape precise without converting the native tool
  // into a generated raw-schema MCP proxy.
  if (token === "OperationCycleReportedKpiInput") {
    return {
      kind: "structural-union",
      expected: token,
      variants: [
        {
          kind: "array",
          expected: "OperationCycleReportedKpi[]",
          item: {
            kind: "object-shape",
            expected: "OperationCycleReportedKpi",
            fields: {
              key: { schema: { kind: "string", expected: "string" }, required: true },
              value: {
                schema: {
                  kind: "structural-union",
                  expected: "number|null",
                  variants: [
                    { kind: "number", expected: "number" },
                    { kind: "null", expected: "null" }
                  ]
                },
                required: true
              }
            },
            additionalProperties: false
          }
        },
        {
          kind: "record",
          expected: "Record<string, number|null>",
          value: {
            kind: "structural-union",
            expected: "number|null",
            variants: [
              { kind: "number", expected: "number" },
              { kind: "null", expected: "null" }
            ]
          }
        }
      ]
    };
  }

  const recordMatch = /^Record<([^,]+),\s*([^>]+)>$/.exec(token);
  if (recordMatch) {
    const keyToken = recordMatch[1]?.trim();
    const valueToken = recordMatch[2]?.trim();
    if (keyToken !== "string" && keyToken !== "ContextCollectionName") {
      return unsupportedCompactToken(toolName, field, token);
    }
    return {
      kind: "record",
      expected: token,
      value: compactSchemaFor(toolName, field, valueToken)
    };
  }

  if (token.includes("|")) {
    const values = token.split("|").map((value) => value.trim());
    if (values.some((value) => !value)) return unsupportedCompactToken(toolName, field, token);
    const structural = values.map((value) =>
      value === "unknown" ||
      value === "string" ||
      value === "number" ||
      value === "boolean" ||
      value === "null" ||
      value === "object" ||
      value === "array" ||
      value.endsWith("[]") ||
      /^Record<[^,]+,\s*[^>]+>$/.test(value) ||
      namedStringTokens.has(value) ||
      namedComplexTokens.has(value)
    );
    if (structural.every(Boolean)) {
      return {
        kind: "structural-union",
        expected: token,
        variants: values.map((value) => compactSchemaFor(toolName, field, value))
      };
    }
    if (structural.some(Boolean)) return unsupportedCompactToken(toolName, field, token);
    return { kind: "union", expected: token, values };
  }

  switch (token) {
    case "unknown": return { kind: "unknown", expected: token };
    case "string": return { kind: "string", expected: token };
    case "number": return { kind: "number", expected: token };
    case "boolean": return { kind: "boolean", expected: token };
    case "null": return { kind: "null", expected: token };
    case "object": return { kind: "object", expected: token };
    case "array": return { kind: "array", expected: token };
    default:
      if (namedStringTokens.has(token)) return { kind: "string", expected: token };
      if (namedComplexTokens.has(token)) return { kind: "handler-owned-object", expected: token };
      return unsupportedCompactToken(toolName, field, token);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function matchesUnionValue(expected: string, value: string): boolean {
  if (expected !== "quorum:N") return value === expected;
  return /^quorum:\d+$/.test(value);
}

function valueMatchesSchema(schema: CompactSchema, value: unknown): boolean {
  switch (schema.kind) {
    case "unknown": return true;
    case "handler-owned-object": return isRecord(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    case "object": return isRecord(value);
    case "object-shape": {
      if (!isRecord(value)) return false;
      if (!schema.additionalProperties && Object.keys(value).some((key) => !schema.fields[key])) return false;
      return Object.entries(schema.fields).every(([key, field]) => {
        if (!Object.prototype.hasOwnProperty.call(value, key)) return !field.required;
        return valueMatchesSchema(field.schema, value[key]);
      });
    }
    case "array":
      return Array.isArray(value) && (!schema.item || value.every((item) => valueMatchesSchema(schema.item!, item)));
    case "record":
      return isRecord(value) && Object.values(value).every((item) => valueMatchesSchema(schema.value, item));
    case "structural-union":
      return schema.variants.some((variant) => valueMatchesSchema(variant, value));
    case "union":
      return typeof value === "string" && schema.values.some((candidate) => matchesUnionValue(candidate, value));
  }
}

function actualShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite number";
  return typeof value;
}

function validateNativePublicFields(toolName: string, input: unknown, schemaKind: CatalogInputSchemaKind): void {
  if (!isPublicOperationName(toolName)) return;
  try { validatePublicOperationFields(toolName, input); }
  catch (error) {
    if (!PublicOperationInputError.is(error)) throw error;
    throw new ToolInputValidationError({
      message: error.message, schemaKind, field: error.fieldErrors[0]?.field,
      expected: "shared public operation field shape"
    });
  }
}

export function assertSupportedCatalogInputSchema(
  toolName: string,
  inputSchema: Record<string, unknown>
): CatalogInputSchemaKind {
  if (isRawObjectJsonSchema(inputSchema)) {
    rawValidatorFor(toolName, inputSchema);
    return "json-schema";
  }
  if (!isRecord(inputSchema)) {
    throw new ToolInputValidationError({
      message: `Tool ${toolName} must advertise an object input schema.`,
      code: "unsupported_tool_input_schema",
      schemaKind: "compact"
    });
  }
  for (const [field, token] of Object.entries(inputSchema)) compactSchemaFor(toolName, field, token);
  return "compact";
}

/**
 * Validate the concrete authored input against the catalog-advertised shape.
 *
 * Compact schemas historically leave missing-required errors to their native handlers,
 * which own field-specific semantics and messages. This boundary therefore validates every
 * supplied field but does not reinterpret omission; an optional field may be absent (or carry
 * `undefined`, which JSON transport omits), while explicit null/wrong-type values must match.
 */
export function validateCatalogToolInput(
  toolName: string,
  inputSchema: Record<string, unknown>,
  input: unknown
): CatalogInputSchemaKind {
  const schemaKind = assertSupportedCatalogInputSchema(toolName, inputSchema);
  const concreteInput = input === undefined ? {} : input;
  if (schemaKind === "json-schema") {
    const validator = rawValidatorFor(toolName, inputSchema);
    let validation: ReturnType<typeof validator>;
    try {
      validation = validator(concreteInput);
    } catch {
      // A compiled validator can itself fault on the value it walks: a self-referencing input or a
      // very deeply nested one checked against a recursive `$ref` exhausts the call stack. The input
      // could not be shown to match, so it is rejected through the normal envelope with a static
      // message rather than escaping as a raw runtime error.
      throw new ToolInputValidationError({
        message: `Tool ${toolName} input could not be validated against its JSON Schema.`,
        schemaKind
      });
    }
    if (!validation.valid) {
      throw new ToolInputValidationError({
        message: `Tool ${toolName} input failed JSON Schema validation: ${validation.errorMessage}`,
        schemaKind
      });
    }
    validateNativePublicFields(toolName, concreteInput, schemaKind);
    return schemaKind;
  }
  try {
    return validateCompactToolInput(toolName, inputSchema, concreteInput);
  } catch (error) {
    // Preserve our diagnostics without instanceof, which itself can run a Proxy trap.
    // WeakSet membership neither inspects nor coerces arbitrary thrown values.
    if (validationErrors.has(error as object)) throw error;
    throw new ToolInputValidationError({
      message: `Tool ${toolName} input could not be validated against its compact schema.`,
      schemaKind
    });
  }
}

function validateCompactToolInput(
  toolName: string,
  inputSchema: Record<string, unknown>,
  concreteInput: unknown
): CatalogInputSchemaKind {
  const schemaKind = "compact";
  if (!isRecord(concreteInput)) {
    throw new ToolInputValidationError({
      message: `Tool ${toolName} expects an object input; received ${actualShape(concreteInput)}.`,
      schemaKind,
      expected: "object"
    });
  }
  for (const field of Object.keys(concreteInput)) {
    // `undefined` cannot be authored on the JSON wire and object-literal adapters commonly
    // preserve optional fields with that value. Treat it exactly as transport omission.
    if (concreteInput[field] === undefined) continue;
    if (Object.prototype.hasOwnProperty.call(inputSchema, field)) continue;
    throw new ToolInputValidationError({
      message: `Tool ${toolName} input contains unadvertised input field ${JSON.stringify(field)}.`,
      schemaKind,
      field,
      expected: "advertised field"
    });
  }
  for (const [field, advertisedToken] of Object.entries(inputSchema)) {
    if (!Object.prototype.hasOwnProperty.call(concreteInput, field)) continue;
    const value = concreteInput[field];
    if (value === undefined && typeof advertisedToken === "string" && advertisedToken.endsWith("?")) continue;
    const schema = compactSchemaFor(toolName, field, advertisedToken);
    if (!valueMatchesSchema(schema, value)) {
      throw new ToolInputValidationError({
        message: `Tool ${toolName} input field ${JSON.stringify(field)} expected ${schema.expected}; received ${actualShape(value)}.`,
        schemaKind,
        field,
        expected: schema.expected
      });
    }
  }
  // Catalog metadata is compatibility spelling; the native dataset/operation implementation
  // owns its complete nested public shape. A customized catalog cannot widen that implementation.
  validateNativePublicFields(toolName, concreteInput, schemaKind);
  return schemaKind;
}
