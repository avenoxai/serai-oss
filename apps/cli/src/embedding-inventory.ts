// Host-side transport contract only. No vector generation, content persistence, or policy changes.
export interface EmbeddingAllRow {
  id: string;
  source_kind?: string;
  source_metadata: Record<string, unknown> | null;
  embedding?: string | number[] | null;
}

export interface EmbeddingRowQuery {
  workspaceId: string;
  projectId?: string;
  ids?: readonly string[];
  withVectors: boolean;
}

/** Resolves only a complete result; implementations must reject truncated/failed scans. */
export type EmbeddingRowFetcher = ((query: EmbeddingRowQuery) => Promise<EmbeddingAllRow[]>) & {
  probeScope?: (scope: Pick<EmbeddingRowQuery, "workspaceId" | "projectId">) => Promise<string>;
};

interface PostgrestResult {
  data: EmbeddingAllRow[] | null;
  error: { message: string } | null;
}
interface PostgrestFilter extends PromiseLike<PostgrestResult> {
  eq(column: string, value: string): PostgrestFilter;
  is(column: string, value: null): PostgrestFilter;
  or(filter: string, options?: { referencedTable: string }): PostgrestFilter;
  in(column: string, values: readonly string[]): PostgrestFilter;
  order(column: string, options: { ascending: boolean; referencedTable?: string }): PostgrestFilter;
  limit(count: number, options?: { referencedTable: string }): PostgrestFilter;
}
export interface EmbeddingQueryClient {
  from(table: string): {
    // No count option on purpose: a PostgREST exact count re-scans the whole scope (DBPERF-0928
    // DB-F), and completeness never depended on it. The page loop below proves EOF on its own.
    select(columns: string): PostgrestFilter;
  };
}

const PAGE_SIZE = 1_000;
const DEFAULT_MAX_ROWS = 100_000;

// All seven workspace FKs exist (20260619000600_embedding_tenant_fks). The union
// view omits updated_at, so embed one newest timestamp per table through workspaces.
//
// What the watermark cannot see. The embedding tables have no updated_at trigger: writers stamp
// it themselves (packages/core/src/supabase/retrieval-embeddings.ts, embedding-backfill.ts), from
// their own clock, captured before the embed call. A newest-timestamp probe therefore misses
//   - a DELETE (orphan GC, workspace/project cascade) of any row but the newest in its table, and
//   - a write stamped no later than its table's newest row (writer clock skew, or a slow pass
//     committing after a newer one, e.g. behind the cursor of the inventory that recorded it).
// Such a change surfaces at the next write that moves a table's newest stamp, and at the latest at
// the forced full reconciliation (EMBEDDING_FULL_RECONCILIATION_MS, embedding-sync.ts): that
// interval is the staleness bound for them. It is never destructive: an unchanged probe skips the
// pass without pruning, and local deletions come only from a complete inventory.
const EMBEDDING_TABLES = ["embedding_docs", "embedding_chats", "embedding_receipts",
  "embedding_repo_chunks", "skills_embeddings", "tools_embeddings", "embedding_memories"];

async function probeEmbeddingScope(client: EmbeddingQueryClient,
  scope: Pick<EmbeddingRowQuery, "workspaceId" | "projectId">): Promise<string> {
  if (!scope.workspaceId) throw new Error("embedding probe requires a workspace ID");
  let query = client.from("workspaces")
    .select(`id,${EMBEDDING_TABLES.map((table) => `${table}(updated_at)`).join(",")}`)
    .eq("id", scope.workspaceId).limit(1);
  for (const table of EMBEDDING_TABLES) {
    query = scope.projectId !== undefined
      ? query.or(`project_id.is.null,project_id.eq.${quoted(scope.projectId)}`, { referencedTable: table })
      : query.is(`${table}.project_id`, null);
    query = query.order("updated_at", { ascending: false, referencedTable: table })
      .limit(1, { referencedTable: table });
  }
  const { data, error } = await query;
  if (error) throw new Error("embedding probe unavailable; reconcile the full inventory");
  if (!Array.isArray(data) || data.length !== 1 || data[0]?.id !== scope.workspaceId) {
    throw new Error("embedding probe returned no scoped workspace");
  }
  const row = data[0] as unknown as Record<string, unknown>;
  return JSON.stringify(EMBEDDING_TABLES.map((table) => {
    const rows = row[table];
    if (!Array.isArray(rows) || rows.length > 1) throw new Error(`embedding probe invalid ${table} result`);
    if (rows.length === 0) return null;
    const timestamp: unknown = rows[0]?.updated_at;
    if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) {
      throw new Error(`embedding probe invalid ${table} timestamp`);
    }
    // Preserve Postgres microseconds; Date conversion would hide same-millisecond writes.
    return timestamp;
  }));
}

export function embeddingMirrorMaxRowsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_EMBEDDING_MIRROR_MAX_ROWS;
  const value = Number(raw);
  return raw !== undefined && /^\d+$/.test(raw) && Number.isSafeInteger(value) && value > 0
    ? value : DEFAULT_MAX_ROWS;
}

// PostgREST logic filters require quoted values, with both backslashes and quotes escaped.
function quoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * One keyset scan preserves every identity that exists throughout the scan despite churn.
 * No row count is requested on any page (DBPERF-0928 DB-F): the exact count re-scanned the
 * whole scope per inventory and per vector batch, and it was only ever a fail-fast ceiling
 * check, never a snapshot or termination condition. Completeness comes from the page loop:
 * a nonempty short page may be a server row cap (PostgREST db-max-rows below the requested
 * limit), so only an EMPTY page is EOF. The mirror ceiling is enforced on the rows actually
 * read, and the derived page budget fails safely before callers can prune if EOF is never seen.
 */
export function makeEmbeddingRowFetcher(client: EmbeddingQueryClient): EmbeddingRowFetcher {
  const fetchRows: EmbeddingRowFetcher = async (input) => {
    // An explicit empty missing set must never become an unrestricted vector SELECT.
    if (input.ids?.length === 0) return [];
    const scope = `workspace ${JSON.stringify(input.workspaceId)}, project ${JSON.stringify(input.projectId ?? null)}`;
    const fail = (message: string) => new Error(`embedding_all inventory (${scope}): ${message}`);
    if (!input.workspaceId) throw fail("requires a workspace ID; supply a valid workspace scope and retry");
    const maxRows = embeddingMirrorMaxRowsFromEnv();
    const pageBudget = Math.ceil(maxRows / PAGE_SIZE) + 2;
    const rows: EmbeddingAllRow[] = [];
    const seen = new Set<string>();
    let last: EmbeddingAllRow | undefined;
    // The widest page separates the two budget-exhaustion causes: pages narrower than the
    // requested limit are a server row cap, full pages are a scope larger than the ceiling.
    let widestPage = 0;
    for (let page = 0; page < pageBudget; page += 1) {
      let result: PostgrestResult;
      try {
        let query = client.from("embedding_all")
          .select(input.withVectors
            ? "id, source_kind, source_metadata, embedding"
            : "id, source_kind, source_metadata")
          .eq("workspace_id", input.workspaceId);
        query = input.projectId !== undefined
          ? query.or(`project_id.is.null,project_id.eq.${quoted(input.projectId)}`)
          : query.is("project_id", null);
        if (input.ids) query = query.in("id", input.ids);
        if (last) {
          const kind = quoted(last.source_kind!);
          query = query.or(`source_kind.gt.${kind},and(source_kind.eq.${kind},id.gt.${quoted(last.id)})`);
        }
        result = await query.order("source_kind", { ascending: true })
          .order("id", { ascending: true }).limit(PAGE_SIZE);
      } catch (error) {
        throw fail(`select failed: ${error instanceof Error ? error.message : String(error)}; restore transport and retry`);
      }
      const { data, error } = result;
      if (error) throw fail(`select failed: ${error.message}; restore transport and retry`);
      if (!Array.isArray(data)) throw fail("returned no row array; repair the transport response and retry");
      for (const row of data) {
        if (!row || typeof row.id !== "string" || !row.id || typeof row.source_kind !== "string" || !row.source_kind) {
          throw fail("returned an invalid row identity; repair the view/transport identity and retry");
        }
        const key = JSON.stringify([row.source_kind, row.id]);
        if (seen.has(key)) throw fail("repeated a row identity; fix the keyset transport or duplicate view rows and retry");
        seen.add(key);
        rows.push(row);
      }
      if (data.length === 0) {
        // The ceiling a first-page count used to enforce, now on the rows actually read. It is
        // checked at EOF, so the page-budget diagnostics below still name the cause of a scan
        // that never ends; either way nothing is returned for the caller to prune against.
        if (rows.length > maxRows) {
          throw fail(`has ${rows.length} rows, above the ${maxRows} mirror ceiling; raise SERAI_EMBEDDING_MIRROR_MAX_ROWS or narrow the mirror scope`);
        }
        return rows;
      }
      if (data.length > widestPage) widestPage = data.length;
      last = data[data.length - 1];
    }
    throw fail(widestPage < PAGE_SIZE
      ? `exceeded its page budget (${pageBudget}); the widest page the server returned was ${widestPage} of the ${PAGE_SIZE} rows requested, so raise the server row cap (PostgREST db-max-rows) for embedding_all and retry`
      : `exceeded its page budget (${pageBudget}) on full ${PAGE_SIZE}-row pages, so the scope holds more rows than the ${maxRows} mirror ceiling; raise SERAI_EMBEDDING_MIRROR_MAX_ROWS or narrow the mirror scope and retry`);
  };
  fetchRows.probeScope = (scope) => probeEmbeddingScope(client, scope);
  return fetchRows;
}
