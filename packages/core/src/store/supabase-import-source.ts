import type { ImportSourceIdentity } from "./sqlite-import-source-manifest.js";
import type { DbRecord } from "../supabase/row-mappers.js";
import { sha256 } from "../receipt.js";

export interface ImportTable { name: string; order: string[]; keyset?: true }
export type ImportCursor = (string | number | boolean)[];
/** Counts are optional; hasMore distinguishes server caps from terminal short pages. */
export interface ReadOnlyHubImportSource {
  /** Stable source/SELECT-visibility identity; required when resuming retained staging. */
  readonly resumeIdentity?: string;
  /** Credential-free endpoint/schema identity for independent source evidence. */
  identity?(): ImportSourceIdentity;
  inventory(): Promise<ImportTable[]>;
  /** Live capture's inclusive upper key, read before a bounded relation walk. */
  cutPoint?(table: ImportTable): Promise<ImportCursor | undefined>;
  page(table: ImportTable, offset: number, limit: number, after?: ImportCursor, through?: ImportCursor): Promise<{ rows: DbRecord[]; count?: number; hasMore?: boolean }>;
}
export interface SupabaseImportReadOptions {
  onProgress?: (message: string) => void;
  /** Upper bound for the source's configured row cap (default 1000). */
  maxPageSize?: number;
}

const MAX_ATTEMPTS = 8;
const identifier = /^[a-z][a-z0-9_]*$/;
function validate(table: ImportTable) {
  if (!identifier.test(table.name) || table.order.some((column) => !identifier.test(column)) || new Set(table.order).size !== table.order.length || (table.keyset && !table.order.length)) throw new Error("Invalid import table inventory.");
}
export function importRowCursor(table: ImportTable, row: DbRecord): ImportCursor {
  return table.order.map((column) => {
    const value = row[column];
    if (typeof value !== "string" && typeof value !== "boolean" && (typeof value !== "number" || !Number.isSafeInteger(value))) throw new Error(`Import table ${table.name} has a missing or unsafe pagination key (${column}); use a restored source exposing a stable unique key.`);
    return value;
  });
}
function literal(value: ImportCursor[number]) {
  // Logical-filter delimiters require quoting; simple UUID/text keys stay bare.
  return typeof value === "string" && (!value.length || /[,.:()"\\\s]/.test(value)) ? `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : String(value);
}
function cursorFilter(table: ImportTable, after: ImportCursor, query: URLSearchParams) {
  if (after.length !== table.order.length) throw new Error("Invalid import cursor.");
  // Scalar filters consume the raw value after "gt.". Unlike logical expressions,
  // quotes are data here (and invalidate UUID casts); URLSearchParams encodes it.
  if (after.length === 1) { query.set(table.order[0]!, `gt.${String(after[0]!)}`); return; }
  // (a > A) OR (a = A AND b > B) ... for a unique composite key.
  query.set("or", `(${table.order.map((column, index) => {
    const greater = `${column}.gt.${literal(after[index]!)}`;
    return index === 0 ? greater : `and(${table.order.slice(0, index).map((key, prior) => `${key}.eq.${literal(after[prior]!)}`).join(",")},${greater})`;
  }).join(",")})`);
}

/** GET-only reader using separate import credentials; never constructs a runtime client. */
export class SupabaseReadOnlyImportSource implements ReadOnlyHubImportSource {
  private readonly pageLimits = new Map<string, number>();
  private readonly pageCaps = new Map<string, number>();
  private readonly fastPages = new Map<string, number>();
  readonly resumeIdentity: string;
  constructor(private readonly url: string, private readonly key: string, private readonly request: typeof fetch = fetch, private readonly options: SupabaseImportReadOptions = {}) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") throw new Error("Import source requires HTTPS (or a loopback restored fixture).");
    if (options.maxPageSize !== undefined && (!Number.isSafeInteger(options.maxPageSize) || options.maxPageSize < 1)) throw new Error("Invalid import source row cap.");
    this.resumeIdentity = sha256({ url: url.replace(/\/$/, ""), visibility: sha256(key) });
  }
  identity(): ImportSourceIdentity {
    const url = new URL(this.url);
    if (url.username || url.password || url.search || url.hash) throw new Error("Independent source identity cannot contain credentials, query or fragment.");
    return { endpoint: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, schema: "public" };
  }
  private shape(relation: string, query?: URLSearchParams) {
    return `relation=${relation || "inventory"} request=${query ? "page" : "inventory"} count=none pagination=${query?.has("offset") ? "offset" : query ? "keyset" : "none"} offset=${query?.get("offset") ?? "none"} limit=${query?.get("limit") ?? "none"} order=${query?.get("order") ?? "none"} cursor=${query && (query.has("or") || [...query.keys()].some((key) => !["select", "limit", "offset", "order"].includes(key))) ? "present" : "none"}`;
  }
  private failure(relation: string, query: URLSearchParams | undefined, status: string, attempts: number) {
    return new Error(`Read-only import source failed: ${this.shape(relation, query)}; ${status}; attempts=${attempts}. Inspect this relation's source logs/SELECT visibility or use a frozen read-only restore, then retry. No Supabase writes were attempted.`);
  }
  private async get(relation: string, query?: URLSearchParams): Promise<{ response: Response; body: unknown; latencyMs: number }> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      this.options.onProgress?.(`${this.shape(relation, query)} attempt=${attempt}/${MAX_ATTEMPTS}`);
      let result: Response | undefined; let timeout = false; let status = "transport failure (HTTP status unavailable)";
      const started = Date.now(); let body: unknown; let text = "";
      try {
        result = await this.request(`${this.url.replace(/\/$/, "")}/rest/v1/${relation}${query ? `?${query}` : ""}`, {
          method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000),
          headers: { apikey: this.key, Authorization: `Bearer ${this.key}`, ...(!query ? { Accept: "application/openapi+json" } : {}) }
        });
        // Consume the body inside the deadline/retry boundary: fetch can resolve
        // headers and then fail or time out while streaming the page.
        text = await result.text();
      } catch (error) {
        result = undefined;
        timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
        if (timeout) status = "transport timeout (HTTP status unavailable)";
      }
      if (result?.ok) {
        try { body = JSON.parse(text); } catch { throw this.failure(relation, query, `HTTP ${result.status} invalid JSON`, attempt); }
      } else if (result) timeout = result.status === 504 || /57014|statement timeout|canceling statement due to|query timeout/i.test(text);
      const latencyMs = Math.max(0, Date.now() - started);
      this.options.onProgress?.(`${this.shape(relation, query)} attempt=${attempt}/${MAX_ATTEMPTS} latencyMs=${latencyMs} rowsPerSecond=${Array.isArray(body) ? (body.length * 1000 / Math.max(1, latencyMs)).toFixed(2) : "0.00"}`);
      if (result?.ok) return { response: result, body, latencyMs };
      if (result) {
        status = `HTTP ${result.status}`;
        // Do not expose arbitrary provider error text, query values or credentials.
        if (timeout) status += " (statement/request timeout)";
        if (result.status < 500 || result.status > 599) throw this.failure(relation, query, status, attempt);
      }
      if (attempt === MAX_ATTEMPTS) throw this.failure(relation, query, status, attempt);
      if (timeout && query) {
        const previous = Number(query.get("limit"));
        query.set("limit", String(Math.max(1, Math.floor(previous / 2))));
        this.pageLimits.set(relation, Number(query.get("limit")));
        this.pageCaps.set(relation, Math.min(this.pageCaps.get(relation) ?? Infinity, Math.max(1, previous - 1)));
        this.fastPages.set(relation, 0);
      }
      // 8 attempts, 60s deadlines, and 191-319s total backoff: patient but bounded.
      const delay = Math.round(Math.min(60_000, 5_000 * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5));
      this.options.onProgress?.(`retry ${this.shape(relation, query)} ${status} backoffMs=${delay}`);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    throw this.failure(relation, query, "retry budget exhausted", MAX_ATTEMPTS);
  }
  async inventory(): Promise<ImportTable[]> {
    const { response, body } = await this.get("");
    let api: { paths?: Record<string, unknown>; definitions?: Record<string, { properties?: Record<string, { description?: string }> }> };
    api = body as typeof api;
    if (!api || typeof api !== "object" || !api.paths || typeof api.paths !== "object" || Array.isArray(api.paths)) throw this.failure("", undefined, `HTTP ${response.status} invalid inventory`, 1);
    return Object.keys(api.paths ?? {}).filter((name) => /^\/[a-z][a-z0-9_]*$/.test(name)).map((path) => {
      const name = path.slice(1); const properties = api.definitions?.[name]?.properties ?? {};
      const primary = Object.keys(properties).filter((key) => typeof properties[key]?.description === "string" && properties[key].description.includes("<pk/>"));
      // Only advertised primary keys establish unique keyset authority. Id-bearing
      // views retain ordered offset reads; a nonempty keyless relation is refused.
      const order = primary.length ? primary : "id" in properties ? ["id"] : name === "checkpoint_items" ? ["checkpoint_id", "version_id"] : [];
      const table: ImportTable = { name, order, ...(primary.length ? { keyset: true as const } : {}) }; validate(table); return table;
    }).sort((a, b) => a.name.localeCompare(b.name));
  }
  async cutPoint(table: ImportTable): Promise<ImportCursor | undefined> {
    validate(table);
    const query = new URLSearchParams({ select: table.order.length ? table.order.join(",") : "*", limit: "1" });
    if (table.order.length) query.set("order", table.order.map((column) => `${column}.desc`).join(","));
    const { body } = await this.get(table.name, query);
    if (!Array.isArray(body) || body.length > 1 || body.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw new Error(`Import table ${table.name} returned an invalid cut point.`);
    if (!body.length) return undefined;
    if (!table.order.length) throw new Error(`Import table ${table.name} has no deterministic key; it cannot be verified.`);
    return importRowCursor(table, body[0] as DbRecord);
  }
  async page(table: ImportTable, offset: number, limit: number, after?: ImportCursor, through?: ImportCursor) {
    validate(table);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || (after && !table.keyset) || (table.keyset && offset > 0 && !after)) throw new Error("Invalid import page/cursor; keyset reads require the last unique key.");
    const cap = Math.min(limit, this.options.maxPageSize ?? 1000, this.pageCaps.get(table.name) ?? Infinity);
    const query = new URLSearchParams({ select: "*", limit: String(Math.min(cap, this.pageLimits.get(table.name) ?? 500)) });
    if (!table.keyset) query.set("offset", String(offset));
    if (table.order.length) query.set("order", table.order.map((column) => `${column}.asc`).join(","));
    if (after) cursorFilter(table, after, query);
    if (through) {
      if (through.length !== table.order.length || !through.length) throw new Error("Invalid import cut point.");
      if (through.length === 1) query.set(table.order[0]!, after ? `gt.${String(after[0]!)}` : `lte.${String(through[0]!)}`);
      // Keep the lower and upper bounds conjunctive (including scalar keys).
      const upper = through.length === 1 ? `${table.order[0]!}.lte.${literal(through[0]!)}` : `or(${table.order.map((column, index) => {
        const bound = `${column}.${index === through.length - 1 ? "lte" : "lt"}.${literal(through[index]!)}`;
        return index === 0 ? bound : `and(${table.order.slice(0, index).map((key, prior) => `${key}.eq.${literal(through[prior]!)}`).join(",")},${bound})`;
      }).join(",")})`;
      if (through.length > 1 || after) query.set("and", `(${upper})`);
    }
    const { response: result, body, latencyMs } = await this.get(table.name, query);
    this.pageLimits.set(table.name, Number(query.get("limit")));
    let rows: DbRecord[];
    rows = body as DbRecord[];
    if (!Array.isArray(rows) || rows.length > Number(query.get("limit")) || rows.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw this.failure(table.name, query, `HTTP ${result.status} invalid rows`, 1);
    // A timeout may reduce the actual request below the caller's limit. Do not
    // treat a full reduced page as terminal. An advertised remaining total also
    // preserves capped-page walks, without requesting an expensive exact count.
    const range = result.headers.get("Content-Range")?.match(/^(\d+)-(\d+)\/(\d+)$/);
    const hasMore = rows.length > 0 && (range ? Number(range[2]) + 1 < Number(range[3]) : rows.length === Number(query.get("limit")));
    const effective = Number(query.get("limit"));
    if (range && hasMore && rows.length < effective) this.pageCaps.set(table.name, rows.length);
    const fast = latencyMs <= 2000 && rows.length === effective && hasMore ? (this.fastPages.get(table.name) ?? 0) + 1 : 0;
    this.fastPages.set(table.name, fast);
    if (fast >= 2) {
      this.pageLimits.set(table.name, Math.min(cap, this.pageCaps.get(table.name) ?? Infinity, Math.ceil(effective * 1.25)));
      this.fastPages.set(table.name, 0);
    }
    return { rows, hasMore };
  }
}
