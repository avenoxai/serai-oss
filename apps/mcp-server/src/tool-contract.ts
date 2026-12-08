import { createHash } from "node:crypto";

/** Hash semantic JSON object order, preserving array order and exact scalar values. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Identity is independent of a generated alias; revision binds that identity to its schema. */
export function toolSchemaRevision(identity: string, inputSchema: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson({ identity, inputSchema })).digest("hex");
}

export function toolContract(identity: string, inputSchema: Record<string, unknown>) {
  return { identity, schemaRevision: toolSchemaRevision(identity, inputSchema) };
}

export function staleToolSchema(name: string, proxy = false) {
  return {
    error: "tool_schema_stale",
    requestedTool: name,
    message: "The tool contract changed. Inspect its current schema before retrying.",
    schemaWith: { tool: "hub_get_tool_schema", arguments: { name } },
    ...(proxy ? { recoveryWith: { tool: "hub_load_tools", arguments: { domain: "proxies" } } } : {})
  };
}

/** Change names are a bounded summary; descriptor/list cursors enumerate the current set. */
export function boundedToolChanges(loaded: readonly string[], removed: readonly string[] = []) {
  return {
    loaded: loaded.slice(0, 20),
    loadedCount: loaded.length,
    loadedTruncated: loaded.length > 20,
    removed: removed.slice(0, 20),
    removedCount: removed.length,
    removedTruncated: removed.length > 20
  };
}

/** Bounded descriptor pages. A cursor belongs to the exact selection/schema revision. */
export function pageToolContracts<T>(
  values: readonly T[],
  options: { limit: number; cursor?: string; revision: string }
): { values: T[]; total: number; returned: number; catalogRevision: string; nextCursor?: string } | undefined {
  let offset = 0;
  if (options.cursor !== undefined) {
    try {
      if (options.cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(options.cursor)) return undefined;
      const bytes = Buffer.from(options.cursor, "base64url");
      if (bytes.toString("base64url") !== options.cursor) return undefined;
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== options.revision ||
        !Number.isSafeInteger(parsed[1]) || parsed[1] < 0 || parsed[1] > values.length) return undefined;
      offset = parsed[1];
    } catch {
      return undefined;
    }
  }
  const selected = values.slice(offset, offset + options.limit);
  const next = offset + selected.length;
  return {
    values: selected,
    total: values.length,
    returned: selected.length,
    catalogRevision: options.revision,
    ...(next < values.length
      ? { nextCursor: Buffer.from(JSON.stringify([options.revision, next])).toString("base64url") }
      : {})
  };
}
