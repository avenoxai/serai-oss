/**
 * Minimal, lenient reader for `~/.codex/config.toml` — just enough to discover
 * MCP servers and the enabled skill set for `hub import`. A SUPERSET of the
 * file-private `parseMinimalToml` in apps/cli/src/wire.ts (which this does NOT
 * import): it additionally supports `[[array.of.tables]]`, inline `[...]` arrays,
 * inline `{ ... }` tables, and dotted-table nesting (`[mcp_servers.x.env]`).
 *
 * NOT a general TOML parser. No TOML dependency is added (keeping v0 boring and
 * the lockfile untouched while a concurrent agent edits package manifests). The
 * read side only needs to degrade gracefully: a malformed user config yields
 * empty sets, never a throw.
 */

export interface ParsedCodexMcpServer {
  command?: string;
  args?: string[];
  url?: string;
  /** Env var name -> value. Values are secret-bearing; callers strip them. */
  env?: Record<string, string>;
  /** Header name -> value (from `headers` or `http_headers`). Secret-bearing. */
  headers?: Record<string, string>;
}

export interface ParsedCodexConfig {
  mcpServers: Record<string, ParsedCodexMcpServer>;
  skillsConfig: Array<{ path: string; enabled: boolean }>;
}

type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
interface TomlTable {
  [key: string]: TomlValue;
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Remove a trailing `# comment`, respecting single/double quoted strings. */
function stripComment(line: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === quote && line[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === "#") {
      break;
    } else {
      out += ch;
    }
  }
  return out;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    const inner = v.slice(1, -1);
    return v.startsWith('"') ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
  }
  return v;
}

/** Split `a, b, "c,d"` on top-level commas, respecting quotes and nested brackets. */
function splitTopLevel(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === quote && inner[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function parseValue(raw: string): TomlValue | undefined {
  const v = raw.trim();
  if (!v) return undefined;
  if (v.startsWith("[") && v.endsWith("]")) {
    return splitTopLevel(v.slice(1, -1)).map((item) => parseValue(item)).filter((item): item is TomlValue => item !== undefined);
  }
  if (v.startsWith("{") && v.endsWith("}")) {
    const table: TomlTable = {};
    for (const pair of splitTopLevel(v.slice(1, -1))) {
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const key = unquote(pair.slice(0, eq).trim());
      const parsed = parseValue(pair.slice(eq + 1));
      if (key && parsed !== undefined) table[key] = parsed;
    }
    return table;
  }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return unquote(v);
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
  if (/^-?\d+\.\d+$/.test(v)) return Number.parseFloat(v);
  return v; // bare/unquoted -> string fallback
}

/** Navigate to the table for a dotted path, descending into array-of-tables tails. */
function resolveParent(root: TomlTable, segments: string[]): TomlTable {
  let cursor: TomlTable = root;
  for (const segment of segments) {
    let next = cursor[segment];
    if (Array.isArray(next)) {
      const tail = next[next.length - 1];
      next = isTable(tail) ? tail : {};
    }
    if (!isTable(next)) {
      next = {};
      cursor[segment] = next;
    }
    cursor = next;
  }
  return cursor;
}

function parseToml(raw: string): TomlTable {
  const root: TomlTable = {};
  let current: TomlTable = root;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;

    const arrayTable = /^\[\[([^\]]+)\]\]$/.exec(line);
    if (arrayTable) {
      const segments = (arrayTable[1] ?? "").split(".").map((segment) => unquote(segment.trim()));
      const key = segments.pop() as string;
      const parent = resolveParent(root, segments);
      const existing = parent[key];
      const arr: TomlValue[] = Array.isArray(existing) ? existing : [];
      const entry: TomlTable = {};
      arr.push(entry);
      parent[key] = arr;
      current = entry;
      continue;
    }

    const table = /^\[([^\]]+)\]$/.exec(line);
    if (table) {
      const segments = (table[1] ?? "").split(".").map((segment) => unquote(segment.trim()));
      const key = segments.pop() as string;
      const parent = resolveParent(root, segments);
      const existing = parent[key];
      const target: TomlTable = isTable(existing) ? existing : {};
      parent[key] = target;
      current = target;
      continue;
    }

    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = unquote(line.slice(0, eq).trim());
    const value = parseValue(line.slice(eq + 1));
    if (key && value !== undefined) current[key] = value;
  }
  return root;
}

function asStringRecord(value: TomlValue | undefined): Record<string, string> | undefined {
  if (!isTable(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (typeof inner === "string") out[key] = inner;
    else if (typeof inner === "number" || typeof inner === "boolean") out[key] = String(inner);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function asStringArray(value: TomlValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => (typeof item === "string" ? item : String(item)));
}

export function parseCodexConfig(raw: string): ParsedCodexConfig {
  const empty: ParsedCodexConfig = { mcpServers: {}, skillsConfig: [] };
  try {
    const root = parseToml(raw);

    const mcpServers: Record<string, ParsedCodexMcpServer> = {};
    const mcpRoot = root.mcp_servers;
    if (isTable(mcpRoot)) {
      for (const [name, value] of Object.entries(mcpRoot)) {
        if (!isTable(value)) continue;
        mcpServers[name] = {
          command: typeof value.command === "string" ? value.command : undefined,
          args: asStringArray(value.args),
          url: typeof value.url === "string" ? value.url : undefined,
          env: asStringRecord(value.env),
          headers: asStringRecord(value.headers) ?? asStringRecord(value.http_headers)
        };
      }
    }

    const skillsConfig: Array<{ path: string; enabled: boolean }> = [];
    const skillsRoot = root.skills;
    const configList = isTable(skillsRoot) ? skillsRoot.config : undefined;
    if (Array.isArray(configList)) {
      for (const entry of configList) {
        if (!isTable(entry)) continue;
        const path = typeof entry.path === "string" ? entry.path : undefined;
        if (!path) continue;
        skillsConfig.push({ path, enabled: entry.enabled === true });
      }
    }

    return { mcpServers, skillsConfig };
  } catch {
    return empty;
  }
}
