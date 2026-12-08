// hub_call input repair: pure zod-issue -> agent-actionable field error shaping.
// Moved verbatim out of server-context.ts (A-MCP-SERVER-CONTEXT-LEAVES). The only
// change is that the module-init STRIP_SERVER_SCOPE decision arrives as the explicit
// `stripServerScope` parameter, so this leaf never imports server-context.ts.
import { z } from "zod";
import { isPublicOperationName, publicOperationContracts, redactAgentVisibleText } from "@serai/core";
import { buildPublishedToolJsonSchema, publishToolSchema, SERVER_SCOPE_KEYS } from "./published-schema.js";
import type { DeferredToolEntry } from "./tool-loader.js";

// Unknown top-level fields are REJECTED on the intake tools that carry alias repair and on the
// migrated public-operation family. Every other hub_call target keeps its existing contract for an
// unknown field (stripped by its schema, or allowed by a raw schema's additionalProperties);
// what every target now gets is the field-level repair for a genuine schema failure, which
// also names any unknown field the failed input carried.
export const HUB_CALL_UNSUPPORTED_FIELD_TOOLS = new Set([
  "hub_intake",
  "hub_scratchpad_write",
  "hub_report_tool_issue",
  ...Object.keys(publicOperationContracts).map(name => name.replace("hub.", "hub_"))
]);

export function hasStrictPublicOperationInput(name: string): boolean {
  return name.startsWith("hub_") && isPublicOperationName(name.replace("hub_", "hub."));
}

export type McpInputFieldError = {
  field: string;
  code: "required" | "invalid_type" | "invalid_value" | "invalid_bound" | "invalid_field" | "unsupported_field";
  message: string;
  suggestion?: string;
};

const HUB_CALL_FIELD_ALIASES: Record<string, Record<string, readonly string[]>> = {
  hub_intake: {
    content: ["body", "report"],
    tool: ["toolName"]
  },
  hub_scratchpad_write: {
    body: ["content", "report"]
  },
  hub_report_tool_issue: {
    report: ["content", "body"],
    toolName: ["tool"]
  }
};

/** Only schema-owned property names and array indices may appear in repair paths. */
function schemaOwnedPath(path: PropertyKey[], root: Record<string, unknown>): PropertyKey[] {
  function alternatives(nodes: unknown[]): Record<string, unknown>[] {
    const pending = [...nodes];
    const seen = new Set<object>();
    const expanded: Record<string, unknown>[] = [];
    while (pending.length && seen.size < 64) {
      const node = pending.pop();
      if (!node || typeof node !== "object" || Array.isArray(node) || seen.has(node)) continue;
      seen.add(node);
      const schema = node as Record<string, unknown>;
      expanded.push(schema);
      for (const key of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(schema[key])) pending.push(...schema[key]);
      if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
        let target: unknown = root;
        for (const part of schema.$ref.slice(2).split("/")) {
          const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
          target = target && typeof target === "object" && Object.hasOwn(target, key)
            ? (target as Record<string, unknown>)[key] : undefined;
        }
        pending.push(target);
      }
    }
    return expanded;
  }
  let nodes: unknown[] = [root];
  return path.slice(0, 16).map(segment => {
    const candidates = alternatives(nodes);
    if (typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0) {
      nodes = candidates.flatMap(schema => schema.items ? [schema.items] : []);
      return nodes.length ? segment : "*";
    }
    const known = candidates.flatMap(schema => {
      const properties = schema.properties;
      return typeof segment === "string" && properties && typeof properties === "object" && Object.hasOwn(properties, segment)
        ? [(properties as Record<string, unknown>)[segment]] : [];
    });
    nodes = known.length ? known : candidates.flatMap(schema =>
      schema.additionalProperties && typeof schema.additionalProperties === "object" ? [schema.additionalProperties] : []);
    return known.length ? segment : "*";
  });
}

export function safeMcpFieldPath(path: PropertyKey[], schema?: Record<string, unknown>): string {
  const field = (schema ? schemaOwnedPath(path, schema) : path)
    .map((segment) => typeof segment === "string" || typeof segment === "number" ? String(segment) : "")
    .filter(Boolean)
    .join(".");
  return field && /^[A-Za-z0-9_.*-]+$/.test(field) && redactAgentVisibleText(field) === field ? field : "$input";
}

const ZOD_BOUND_UNITS: Partial<Record<string, string>> = {
  string: " characters",
  array: " items",
  set: " items"
};

/** "at least 1", "at most 50 characters", ... — undefined for bounds with no plain reading (dates). */
export function zodBoundPhrase(issue: z.ZodTooSmallIssue | z.ZodTooBigIssue): string | undefined {
  if (issue.type === "date") return undefined;
  const limit = issue.code === z.ZodIssueCode.too_small ? issue.minimum : issue.maximum;
  if (typeof limit !== "number" && typeof limit !== "bigint") return undefined;
  const comparator = issue.exact
    ? "exactly"
    : issue.code === z.ZodIssueCode.too_small
      ? issue.inclusive ? "at least" : "greater than"
      : issue.inclusive ? "at most" : "less than";
  return `${comparator} ${String(limit)}${ZOD_BOUND_UNITS[issue.type] ?? ""}`;
}

const MAX_ACCEPTED_VALUES_LISTED = 24;

/** "helped, neutral, misled, stale" — undefined when the schema's accepted set has no plain listing. */
export function zodAcceptedValues(issue: z.ZodInvalidEnumValueIssue | z.ZodInvalidLiteralIssue): string | undefined {
  const values = issue.code === z.ZodIssueCode.invalid_enum_value ? issue.options : [issue.expected];
  const listed = values.filter((value): value is string | number | boolean =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean");
  if (listed.length === 0 || listed.length !== values.length) return undefined;
  const shown = listed.slice(0, MAX_ACCEPTED_VALUES_LISTED).map(String).join(", ");
  return listed.length > MAX_ACCEPTED_VALUES_LISTED ? `${shown}, ...` : shown;
}

export function actionableHubCallFieldErrors(
  toolName: string,
  error: z.ZodError,
  input?: unknown,
  schema?: Record<string, unknown>
): McpInputFieldError[] {
  return error.issues.map((issue) => {
    const field = safeMcpFieldPath(issue.path, schema);
    if (issue.code === z.ZodIssueCode.invalid_type) {
      const missing = issue.received === "undefined";
      return {
        field,
        code: missing ? "required" : "invalid_type",
        message: missing
          ? `Field "${field}" is required for ${toolName}.`
          : `Field "${field}" has the wrong type for ${toolName}.`
      };
    }
    if (issue.code === z.ZodIssueCode.invalid_enum_value || issue.code === z.ZodIssueCode.invalid_literal) {
      // The accepted values are the schema's own published constants, so naming them is safe;
      // the rejected value is caller content and is never echoed.
      const accepted = zodAcceptedValues(issue);
      return {
        field,
        code: "invalid_value",
        message: accepted
          ? `Field "${field}" has an unsupported value for ${toolName}; expected one of: ${accepted}.`
          : `Field "${field}" has an unsupported value for ${toolName}; load the tool schema for accepted values.`
      };
    }
    if (issue.code === z.ZodIssueCode.too_small || issue.code === z.ZodIssueCode.too_big) {
      const value = issue.path.reduce<unknown>((current, segment) =>
        current && typeof current === "object" ? (current as Record<string, unknown>)[String(segment)] : undefined,
      input);
      if (field === "budget.perSourceSoftCap" && typeof value === "number") {
        return {
          field,
          code: "invalid_bound",
          message: `Field "${field}" received ${value}; expected a fraction greater than 0 and at most 1 of budget.maxItems, not an item count.`
        };
      }
      // The bound is already published in the tool schema, so naming it discloses nothing new.
      // The received value is echoed only when it is a number: a too-long string or array is
      // caller content (possibly a credential) and never goes back out in an error.
      const bound = zodBoundPhrase(issue);
      const received = typeof value === "number" ? `, received ${value}` : "";
      return {
        field,
        code: "invalid_bound",
        message: bound
          ? `Field "${field}" is outside the accepted bounds for ${toolName}: expected ${bound}${received}.`
          : `Field "${field}" is outside the accepted bounds for ${toolName}.`
      };
    }
    return {
      field,
      code: "invalid_field",
      message: `Field "${field}" is invalid for ${toolName}; load the tool schema for its contract.`
    };
  });
}

export function actionableHubCallUnsupportedFields(
  toolName: string,
  input: unknown,
  entry: DeferredToolEntry,
  stripServerScope: boolean
): McpInputFieldError[] {
  if (!entry) return [];
  const record = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const publicSchema = entry.rawInputSchema
    ? entry.rawInputSchema
    : publishToolSchema(toolName, entry.inputSchema, { stripScope: stripServerScope });
  const allowedFields = new Set(entry.rawInputSchema
    ? Object.keys((publicSchema.properties as Record<string, unknown> | undefined) ?? {})
    : Object.keys(publicSchema ?? {}));
  const aliases = HUB_CALL_FIELD_ALIASES[toolName] ?? {};
  const canonicalByAlias = new Map<string, string>();
  for (const [canonical, knownAliases] of Object.entries(aliases)) {
    for (const alias of knownAliases) canonicalByAlias.set(alias, canonical);
  }
  const errors: McpInputFieldError[] = [];
  for (const rawField of Object.keys(record)) {
    // SERVER_SCOPE_KEYS (workspaceId/actorId/hubToken) are absent from the PUBLISHED schema
    // under token auth by design — the server derives them from the verified claims and the
    // SDK's z.object() silently strips them from the handler input. Rejecting them here
    // turned a previously harmless, ignored field into a hard invalid_tool_input for any
    // agent that still passes its own scope. They are stripped server-side, never honored.
    if (allowedFields.has(rawField) || (stripServerScope && SERVER_SCOPE_KEYS.has(rawField))) continue;
    const canonical = canonicalByAlias.get(rawField);
    // Name-shaped typos remain actionable; secret-shaped or unsafe labels stay redacted.
    const field = safeMcpFieldPath([rawField]);
    errors.push({
      field,
      code: "unsupported_field",
      message: canonical
        ? `Field "${field}" does not supply "${canonical}" for ${toolName}.`
        : field === "$input"
          ? `The request includes an unsupported field for ${toolName}.`
          : `Field "${field}" is not supported by ${toolName}.`,
      ...(canonical ? { suggestion: `Rename "${field}" to "${canonical}".` } : {})
    });
  }
  return errors;
}

export function actionableHubCallValidationErrors(
  toolName: string,
  input: unknown,
  entry: DeferredToolEntry,
  stripServerScope: boolean,
  error?: z.ZodError
): McpInputFieldError[] {
  if (!entry) return [];
  const schemaErrors = error ? actionableHubCallFieldErrors(toolName, error, input,
    entry.rawInputSchema ?? buildPublishedToolJsonSchema(toolName, entry.inputSchema, { stripScope: stripServerScope })) : [];
  // A call that already failed its schema names every unknown field in the rejection; a call
  // that parsed is only newly rejected for unknown fields on the alias-bearing intake tools.
  const unsupportedErrors = HUB_CALL_UNSUPPORTED_FIELD_TOOLS.has(toolName) || error
    ? actionableHubCallUnsupportedFields(toolName, input, entry, stripServerScope)
    : [];
  const seen = new Set<string>();
  return [...schemaErrors, ...unsupportedErrors].filter((fieldError) => {
    const key = `${fieldError.field}:${fieldError.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
