// Phase 2 (Context Economics) P2.R3 — strip server-derived identity fields from
// the AGENT-FACING (published) tool schema.
//
// The MCP server derives the request scope from the verified hub token's claims
// (workspaceId/actorId) and reads the token itself from the SERAI_HUB_TOKEN env
// (authenticateMcpRequest), then injects them onto the handler input. So when
// token auth is configured, the agent never needs to send workspaceId/actorId/
// hubToken — they are pure noise in the manifest and a hallucination hazard.
//
// IMPORTANT — env-gated, not unconditional:
//   • The MCP SDK parses tool arguments with a plain z.object(shape), which STRIPS
//     unknown keys (zod default). So a field removed from the published schema is
//     also dropped from the handler's runtime input.
//   • In token-less dev/demo mode (hubTokenAuthIsRequired() === false) the server
//     has NO claims to derive scope from — authenticateMcpRequest then REQUIRES the
//     caller to pass workspaceId (no ws_demo fallback, per P0.R1). Stripping it
//     there would break every governed call.
//   Therefore the strip is applied only when token auth is configured (the real
//   agent-facing/production posture); token-less dev keeps the fields. The caller
//   (index.ts) decides via hubTokenAuthIsRequired() and passes `stripScope`.
//
// Per-call hubToken note: most tools rely on the server environment token after
// stripping hubToken. Bootstrap discovery is exempt because it must be able to
// discover the governed catalog with an explicit per-call token when no environment
// token is available.

// The three keys the server reconstructs from token claims / env. projectId is
// intentionally NOT here: unbound/non-filesystem clients still choose it and the
// runtime parser must always retain it for cross-project denial. Bound filesystem
// servers strip projectId only from publication through the separate stripProject
// option, then inject the repository project after runtime parsing. Cross-actor fields
// (sourceActorId/targetActorId/assignedActorId/granteeWorkspaceId) are distinct
// keys and are likewise never stripped.
export const SERVER_SCOPE_KEYS: ReadonlySet<string> = new Set(["workspaceId", "actorId", "hubToken"]);

// Per-tool exemptions: tools that legitimately publish a scope key to the agent.
//   • hub_create_hub_token MINTS the token, so it cannot derive workspaceId from a
//     claim — its workspaceId stays required (it bypasses the scope block entirely).
//   • hub_ingest_harness_run_report's optional workspaceId/actorId are self-
//     validation HINTS cross-checked against the embedded report scope
//     (assertOptionalScopeMatch), not auth-scope derivation, so they are kept.
//   • discovery tools must retain explicit scope and per-call auth so catalog lookup
//     can bootstrap both token-less explicit-scope and per-call-token clients.
export const SCHEMA_KEEP: Record<string, ReadonlySet<string>> = {
  hub_create_hub_token: new Set(["workspaceId"]),
  hub_ingest_harness_run_report: new Set(["workspaceId", "actorId"]),
  hub_find_tools: new Set(["workspaceId", "actorId", "hubToken"]),
  hub_get_tool_schema: new Set(["workspaceId", "actorId", "hubToken"])
};

/**
 * Project an internal tool input schema to its agent-facing shape. When
 * `stripScope` is true, removes SERVER_SCOPE_KEYS except any kept for `name` via
 * SCHEMA_KEEP. When false (token-less dev), returns the schema unchanged.
 * Pure — the same input always yields the same output; no env reads here.
 */
export function publishToolSchema<T>(
  name: string,
  inputSchema: Record<string, T>,
  options: { stripScope: boolean; stripProject?: boolean }
): Record<string, T> {
  if (!options.stripScope && !options.stripProject) return (inputSchema ?? {}) as Record<string, T>;
  const keep = SCHEMA_KEEP[name];
  return Object.fromEntries(
    Object.entries(inputSchema ?? {}).filter(([key]) => {
      if (options.stripProject && key === "projectId") return false;
      return !options.stripScope || !SERVER_SCOPE_KEYS.has(key) || Boolean(keep?.has(key));
    })
  ) as Record<string, T>;
}

/**
 * Project one registered Zod input shape to the same JSON Schema form exposed
 * through MCP tools/list, without publishing or activating the tool.
 */
export function buildPublishedToolJsonSchema(
  name: string,
  inputSchema: Record<string, unknown>,
  options: { stripScope: boolean; stripProject?: boolean }
): Record<string, unknown> {
  const publicSchema = publishToolSchema(name, inputSchema, options);
  const normalized = normalizeObjectSchema(publicSchema as any);
  return normalized
    ? toJsonSchemaCompat(normalized, { strictUnions: true, pipeStrategy: "input" })
    : { type: "object", properties: {} };
}

export type PublishedInputFieldSchema = {
  type: string;
  required: boolean;
  description?: string;
  values?: unknown[];
  items?: { type: string; values?: unknown[] };
  default?: unknown;
};

type ZodLike = {
  _def?: Record<string, unknown>;
  def?: Record<string, unknown>;
  description?: string;
};

function zodDef(schema: unknown): Record<string, unknown> {
  const value = schema as ZodLike | undefined;
  return value?._def ?? value?.def ?? {};
}

function zodKind(def: Record<string, unknown>): string {
  if (typeof def.type === "string") return def.type;
  if (typeof def.typeName === "string") return def.typeName.replace(/^Zod/, "").toLowerCase();
  return "unknown";
}

function zodDescription(schema: unknown): string | undefined {
  const value = schema as ZodLike | undefined;
  return typeof value?.description === "string" && value.description.length > 0 ? value.description : undefined;
}

function unwrapRequiredSchema(schema: unknown): { schema: unknown; required: boolean; defaultValue?: unknown } {
  let current = schema;
  let required = true;
  let defaultValue: unknown;
  const visited = new Set<unknown>([schema]);
  for (;;) {
    const def = zodDef(current);
    const kind = zodKind(def);
    if (kind === "optional" || kind === "nullable") {
      required = false;
      if (visited.has(def.innerType)) return { schema: current, required, defaultValue };
      visited.add(def.innerType);
      current = def.innerType;
      continue;
    }
    if (kind === "default") {
      required = false;
      defaultValue = def.defaultValue;
      if (visited.has(def.innerType)) return { schema: current, required, defaultValue };
      visited.add(def.innerType);
      current = def.innerType;
      continue;
    }
    return { schema: current, required, defaultValue };
  }
}

function enumValues(def: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(def.values)) return def.values;
  if (!def.entries || typeof def.entries !== "object") return undefined;
  return Object.values(def.entries as Record<string, unknown>);
}

function describeSchemaType(schema: unknown, visited = new Set<unknown>()): { type: string; values?: unknown[]; items?: { type: string; values?: unknown[] } } {
  if (visited.has(schema)) return { type: "unknown" };
  visited.add(schema);
  const def = zodDef(schema);
  const type = zodKind(def);
  if (type === "enum") return { type, values: enumValues(def) };
  if (type === "array") return { type, items: describeSchemaType(def.element ?? def.type, visited) };
  if (type === "record" || type === "object") return { type: "object" };
  return { type };
}

function safeDefault(value: unknown): unknown {
  if (typeof value !== "function") return value;
  try {
    return (value as () => unknown)();
  } catch {
    return undefined;
  }
}

/**
 * Return a compact, JSON-safe descriptor for lazy-loaded MCP tool schemas.
 * This is intentionally not full JSON Schema; it gives agents the field types
 * and required/default hints without serializing opaque Zod internals.
 */
export function describePublishedInputSchema(inputSchema: Record<string, unknown>): Record<string, PublishedInputFieldSchema> {
  return Object.fromEntries(
    Object.entries(inputSchema ?? {}).map(([name, rawSchema]) => {
      const unwrapped = unwrapRequiredSchema(rawSchema);
      const field: PublishedInputFieldSchema = {
        ...describeSchemaType(unwrapped.schema),
        required: unwrapped.required
      };
      const description = zodDescription(rawSchema) ?? zodDescription(unwrapped.schema);
      if (description) field.description = description;
      const defaultValue = safeDefault(unwrapped.defaultValue);
      if (defaultValue !== undefined) field.default = defaultValue;
      return [name, field];
    })
  );
}
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
