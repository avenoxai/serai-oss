import type { ToolEnrichmentMode, ToolEnrichmentRequest, VersionedResourceKind } from "./types.js";
import { isVersionedResourceKind } from "./versioning.js";

const enrichmentModes = ["off", "lean", "standard", "deep"] as const satisfies readonly ToolEnrichmentMode[];

export const toolEnrichmentRequestFields = [
  "mode",
  "softLatencyMs",
  "hardLatencyMs",
  "contextTokenBudget",
  "maxPrewarmTools",
  "allowPaidPrewarm",
  "paidPrewarmBudget",
  "forceRefresh",
  "destructiveChain",
  "checkpointResourceKinds",
  "executePrewarm"
] as const satisfies readonly (keyof ToolEnrichmentRequest)[];

const enrichmentRequestFieldSet = new Set<PropertyKey>(toolEnrichmentRequestFields);

export class ToolEnrichmentRequestValidationError extends Error {
  readonly code = "invalid_enrichment_request";

  constructor(
    readonly field: string,
    readonly expected: string
  ) {
    const path = field === "false" ? "enrichment:false" : field ? `enrichment.${field}` : "enrichment";
    super(`${path} is not accepted; expected ${expected}.`);
    this.name = "ToolEnrichmentRequestValidationError";
  }
}

function fail(field: string, expected: string): never {
  throw new ToolEnrichmentRequestValidationError(field, expected);
}

function isStrictObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fieldName(key: PropertyKey): string {
  return typeof key === "string" ? key : String(key);
}

function extractOwnDataProperties(input: Record<string, unknown>): Record<string, unknown> {
  const prototype = Object.getPrototypeOf(input);
  if (prototype === Object.prototype) {
    for (const key of Reflect.ownKeys(prototype)) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
      if (descriptor && (enrichmentRequestFieldSet.has(key) || descriptor.enumerable)) {
        fail(fieldName(key), "an own data property on the enrichment request");
      }
    }
  }

  const ownData = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(input)) {
    if (!enrichmentRequestFieldSet.has(key)) {
      fail(fieldName(key), "a documented enrichment request field");
    }

    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !("value" in descriptor)) {
      fail(fieldName(key), "an own data property");
    }
    ownData[key as string] = descriptor.value;
  }
  return ownData;
}

function optionalNumber(
  input: Record<string, unknown>,
  field: "softLatencyMs" | "hardLatencyMs" | "contextTokenBudget" | "maxPrewarmTools" | "paidPrewarmBudget",
  options: { integer?: boolean } = {}
): number | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(field, options.integer ? "a finite nonnegative integer" : "a finite nonnegative number");
  }
  if (options.integer && !Number.isInteger(value)) {
    fail(field, "a finite nonnegative integer");
  }
  return value;
}

function optionalBoolean(
  input: Record<string, unknown>,
  field: "allowPaidPrewarm" | "forceRefresh" | "destructiveChain" | "executePrewarm"
): boolean | undefined {
  const value = input[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(field, "a boolean");
  return value;
}

function optionalMode(input: Record<string, unknown>): ToolEnrichmentMode | undefined {
  const value = input.mode;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !enrichmentModes.includes(value as ToolEnrichmentMode)) {
    fail("mode", `one of ${enrichmentModes.join(", ")}`);
  }
  return value as ToolEnrichmentMode;
}

function optionalCheckpointResourceKinds(input: Record<string, unknown>): VersionedResourceKind[] | undefined {
  const value = input.checkpointResourceKinds;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail("checkpointResourceKinds", "an array of canonical versioned resource kinds");

  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (!lengthDescriptor || !("value" in lengthDescriptor) || typeof lengthDescriptor.value !== "number") {
    fail("checkpointResourceKinds", "a dense array of canonical versioned resource kinds");
  }
  const length = lengthDescriptor.value;
  const expectedKeys = new Set<PropertyKey>(["length"]);
  for (let index = 0; index < length; index += 1) {
    expectedKeys.add(String(index));
  }
  for (const key of Reflect.ownKeys(value)) {
    if (!expectedKeys.has(key)) {
      fail(`checkpointResourceKinds.${fieldName(key)}`, "a dense array index");
    }
  }

  const normalized: VersionedResourceKind[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor)) {
      fail(`checkpointResourceKinds[${index}]`, "an own data property containing a canonical versioned resource kind");
    }
    const item = descriptor.value;
    if (typeof item !== "string" || !isVersionedResourceKind(item)) {
      fail(`checkpointResourceKinds[${index}]`, "a canonical versioned resource kind");
    }
    normalized.push(item);
  }
  return normalized;
}

export interface ParseToolEnrichmentRequestOptions {
  /** Trusted core callers may use false; public transports must opt out explicitly. */
  allowFalse?: boolean;
}

/**
 * Runtime authority for the enrichment request envelope. This deliberately normalizes to a
 * fresh object so unknown, inherited, or accessor-backed fields cannot ride into planning,
 * providers, replay, prewarm, receipts, or execution.
 */
export function parseToolEnrichmentRequest(
  value: unknown,
  options: ParseToolEnrichmentRequestOptions = {}
): false | ToolEnrichmentRequest | undefined {
  if (value === undefined) return undefined;
  if (value === false) {
    if (options.allowFalse === false) {
      throw new ToolEnrichmentRequestValidationError("false", "a strict enrichment request object");
    }
    return false;
  }
  if (!isStrictObject(value)) fail("", "a strict enrichment request object or the trusted false sentinel");

  const ownData = extractOwnDataProperties(value);
  const mode = optionalMode(ownData);
  const softLatencyMs = optionalNumber(ownData, "softLatencyMs");
  const hardLatencyMs = optionalNumber(ownData, "hardLatencyMs");
  const contextTokenBudget = optionalNumber(ownData, "contextTokenBudget", { integer: true });
  const maxPrewarmTools = optionalNumber(ownData, "maxPrewarmTools", { integer: true });
  const allowPaidPrewarm = optionalBoolean(ownData, "allowPaidPrewarm");
  const paidPrewarmBudget = optionalNumber(ownData, "paidPrewarmBudget", { integer: true });
  const forceRefresh = optionalBoolean(ownData, "forceRefresh");
  const destructiveChain = optionalBoolean(ownData, "destructiveChain");
  const checkpointResourceKinds = optionalCheckpointResourceKinds(ownData);
  const executePrewarm = optionalBoolean(ownData, "executePrewarm");

  // Keep the normalized envelope detached from Object.prototype too. Extracting into a
  // null-prototype object protects validation, but rebuilding with an object literal would
  // make absent fields observable again through later prototype pollution (for example,
  // `request.mode` could inherit `Object.prototype.mode`). Direct assignments preserve the
  // same own enumerable JSON shape while ensuring downstream reads see only validated data.
  const normalized = Object.create(null) as ToolEnrichmentRequest;
  if (mode !== undefined) normalized.mode = mode;
  if (softLatencyMs !== undefined) normalized.softLatencyMs = softLatencyMs;
  if (hardLatencyMs !== undefined) normalized.hardLatencyMs = hardLatencyMs;
  if (contextTokenBudget !== undefined) normalized.contextTokenBudget = contextTokenBudget;
  if (maxPrewarmTools !== undefined) normalized.maxPrewarmTools = maxPrewarmTools;
  if (allowPaidPrewarm !== undefined) normalized.allowPaidPrewarm = allowPaidPrewarm;
  if (paidPrewarmBudget !== undefined) normalized.paidPrewarmBudget = paidPrewarmBudget;
  if (forceRefresh !== undefined) normalized.forceRefresh = forceRefresh;
  if (destructiveChain !== undefined) normalized.destructiveChain = destructiveChain;
  if (checkpointResourceKinds !== undefined) normalized.checkpointResourceKinds = checkpointResourceKinds;
  if (executePrewarm !== undefined) normalized.executePrewarm = executePrewarm;
  return normalized;
}
