import type { SupabaseClient } from "@supabase/supabase-js";
import type { SupabaseStoreContext } from "./context.js";
import { assertEventKeysetProgress, refreshEventPageSize } from "./keyset.js";
import type { DbRecord } from "./row-mappers.js";

const SCOPED_WINDOW_READERS = {
  retrieval_receipts: { rpc: "read_retrieval_receipt_window", column: "created_at", cursor: "p_before_at" },
  skill_attribution_events: { rpc: "read_skill_attribution_event_window", column: "occurred_at", cursor: "p_before_at" },
  war_room_events: { rpc: "read_war_room_event_window", column: "sequence", cursor: "p_before_sequence" }
} as const;

export type ScopedWindowTable = keyof typeof SCOPED_WINDOW_READERS;

// A migration can land while a long-lived optional-backend process is still running. Cache only
// actual missing-function errors, by client and reader, and try the new schema again after a minute.
// A denied or broken function must never be mistaken for an unapplied migration.
const missingUntil = new WeakMap<SupabaseClient, Map<ScopedWindowTable, number>>();
const MISSING_RPC_RECHECK_MS = 60_000;

function isMissingWindowRpc(error: unknown, rpc: string): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  // Only the requested public function may authorize schema-lag fallback. A missing
  // helper with this name as a prefix is an error inside an installed reader.
  const functionName = new RegExp(`\\bfunction\\s+(?:["']?public["']?\\.)?["']?${rpc}["']?(?=[\\s(]|$)`, "i");
  return (code === "PGRST202" || code === "42883") &&
    typeof message === "string" && functionName.test(message) &&
    /could not find|does not exist|undefined function/i.test(message);
}

/**
 * Bounded project-plus-global read. Each RPC merges two disjoint, independently limited SQL
 * branches in one statement; a page transfers at most the old page budget, not twice that budget.
 * The SQL function owns the native tuple seek, so rare projects do not scan unrelated workspace
 * rows or old timestamp ties just to satisfy an expanded PostgREST OR predicate.
 *
 * This is a live traversal, not a cross-request snapshot. With immutable keys, an insert before
 * the cursor cannot shift later pages; an insert after it may join a later page. A later refresh
 * discovers newly committed rows before a cursor that has already passed them.
 */
export async function selectScopedWindow(
  ctx: SupabaseStoreContext,
  table: ScopedWindowTable,
  columns: string,
  workspaceId: string,
  projectId: string | undefined,
  options: { window: number; singlePage?: boolean; warnOnFull?: boolean },
  legacy: () => Promise<DbRecord[]>
): Promise<DbRecord[]> {
  const window = options.window;
  if (!Number.isSafeInteger(window) || window < 1) throw new Error("Scoped window must be a positive safe integer.");
  const spec = SCOPED_WINDOW_READERS[table];
  if (typeof ctx.client.rpc !== "function" || (missingUntil.get(ctx.client)?.get(table) ?? 0) > Date.now()) {
    return legacy();
  }
  // The event-page knob applies only to the previously paginated event readers. Applying it to a
  // one-page attribution/war-room reader would silently shrink that reader's existing window.
  const pageSize = Math.min(window, options.singlePage ? 1000 : refreshEventPageSize(), 1000);
  const rows: DbRecord[] = [];
  let cursor: DbRecord | undefined;
  try {
    while (rows.length < window) {
      const limit = Math.min(pageSize, window - rows.length);
      // selectRows supplies the existing per-page timeout, active abort signal, admission and
      // table-read accounting. Its unused base builder is never awaited and sends no request.
      const page = await ctx.selectRows(table, columns, () => ctx.withActiveRefreshAbortSignal(ctx.client.rpc(spec.rpc, {
        p_workspace_id: workspaceId,
        p_limit: limit,
        // GET RPC arguments are strings on the wire. Omit nullable arguments to use the SQL
        // defaults; serializing JavaScript null would send the literal text "null" for a UUID.
        ...(projectId === undefined ? {} : { p_project_id: projectId }),
        ...(cursor ? { [spec.cursor]: cursor[spec.column], p_before_id: cursor.id } : {})
      }, { get: true }).select(columns)
        .order(spec.column, { ascending: false }).order("id", { ascending: false }).limit(limit))
        .then((result) => {
          if (result.error) {
            throw Object.assign(new Error(`${table} select failed: ${result.error.message}`), { code: result.error.code });
          }
          return result;
        }));
      if (page.length > limit) throw new Error(`${table} scoped read exceeded its ${limit}-row page budget.`);
      assertEventKeysetProgress(table, page, cursor, [spec.column, "id"], false);
      rows.push(...page);
      if (page.length < limit || options.singlePage) break;
      cursor = page.at(-1);
    }
  } catch (error) {
    if (!isMissingWindowRpc(error, spec.rpc)) throw error;
    let absent = missingUntil.get(ctx.client);
    if (!absent) { absent = new Map(); missingUntil.set(ctx.client, absent); }
    absent.set(table, Date.now() + MISSING_RPC_RECHECK_MS);
    // Discard any already-read new-path pages. Mixing two traversals can inflate the budget or
    // change membership if an operator removes a function between continuation requests.
    return legacy();
  }
  missingUntil.get(ctx.client)?.delete(table);
  if (options.singlePage && rows.length === pageSize && rows.length < window) {
    // Preserve a row reader's one-page transfer limit without claiming that a server-clipped page
    // exhausted a larger configured window.
    ctx.recordHydrationTableStatus({ table, status: "windowed", returned: rows.length, window,
      countsAsSaturation: options.warnOnFull !== false, reason: "Scoped row window reached its single-page ceiling." });
  } else {
    ctx.adoptWindowedRows(table, rows, { limit: window, warnOnFull: options.warnOnFull });
  }
  return rows;
}
