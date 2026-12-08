import type { SupabaseStoreContext } from "./context.js";
import { assertEventKeysetProgress, refreshEventPageSize } from "./keyset.js";
import { projectScopedRows, type DbRecord } from "./row-mappers.js";

function missingHeadsRelation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const wrapped = error as { cause?: unknown };
  const { code, message } = (wrapped.cause ?? error) as { code?: unknown; message?: unknown };
  if (typeof message !== "string") return false;
  return (code === "42P01" && /relation ["']?(?:public\.)?resource_version_heads["']? does not exist/i.test(message)) ||
    (code === "PGRST205" && /could not find the table ["']?(?:public\.)?resource_version_heads["']? in the schema cache/i.test(message));
}

/**
 * Read every current lineage, including old-but-current resources. A head advances without moving
 * its immutable (resource_kind,resource_id) key across pages. Both the original DISTINCT ON view
 * and the maintained projection expose this key; the operator can apply the projection separately.
 *
 * PostgreSQL owns resource_kind's enum ordering. Do not compare kinds lexically in JavaScript or
 * page by the mutable head's created_at/id. Across requests this remains a live traversal: a new
 * lineage inserted before an already-consumed cursor belongs to the next refresh, not this one.
 */
export async function selectResourceVersionHeads(
  ctx: SupabaseStoreContext,
  workspaceId: string,
  projectId: string | undefined,
  options: { pageSize?: number } = {}
): Promise<DbRecord[]> {
  const requested = options.pageSize ?? refreshEventPageSize();
  if (!Number.isSafeInteger(requested) || requested < 1) throw new Error("Version-head page size must be a positive safe integer.");
  const pageSize = Math.min(requested, refreshEventPageSize(), 1000);
  const read = async (table: "resource_version_heads" | "resource_versions"): Promise<DbRecord[]> => {
    const heads = table === "resource_version_heads";
    const rows: DbRecord[] = [];
    const keys = new Set<string>();
    let cursor: DbRecord | undefined;
    for (;;) {
      const page = await ctx.selectRows(table, "*", (base) => {
        let query = projectScopedRows(base.eq("workspace_id", workspaceId), projectId);
        if (heads) {
          query = query.order("resource_kind", { ascending: true }).order("resource_id", { ascending: true });
          if (cursor) {
            const kind = JSON.stringify(cursor.resource_kind), id = JSON.stringify(cursor.resource_id);
            query = query.gte("resource_kind", cursor.resource_kind)
              .or(`resource_kind.gt.${kind},and(resource_kind.eq.${kind},resource_id.gt.${id})`);
          }
        } else {
          query = query.order("created_at", { ascending: true }).order("id", { ascending: true });
          if (cursor) {
            const at = JSON.stringify(cursor.created_at), id = JSON.stringify(cursor.id);
            query = query.gte("created_at", cursor.created_at)
              .or(`created_at.gt.${at},and(created_at.eq.${at},id.gt.${id})`);
          }
        }
        // Keep the structured error code through the legacy selectRows wrapper. Only a genuinely
        // absent view permits the historical fallback; denied/invalid-column reads must propagate.
        return ctx.withActiveRefreshAbortSignal(query.limit(pageSize)).then((result: { data: DbRecord[] | null; error: { code?: string; message: string } | null }) => {
          if (result.error) throw Object.assign(new Error(`${table} select failed: ${result.error.message}`), {
            code: result.error.code, cause: result.error
          });
          return result;
        });
      });
      if (page.length > pageSize) throw new Error(`${table} exceeded its ${pageSize}-row page budget.`);
      if (!heads) assertEventKeysetProgress(table, page, cursor, ["created_at", "id"], true);
      for (const row of page) {
        if (heads && (typeof row.resource_kind !== "string" || typeof row.resource_id !== "string")) {
          throw new Error("resource_version_heads page is missing its (resource_kind,resource_id) cursor.");
        }
        const key = heads ? `${row.resource_kind}\u0000${row.resource_id}` : String(row.id);
        if (keys.has(key)) throw new Error(`${table} repeated a previously consumed key.`);
        keys.add(key);
      }
      rows.push(...page);
      if (page.length < pageSize) {
        ctx.recordHydrationTableStatus({ table, status: rows.length === 0 ? "empty" : "complete", returned: rows.length });
        return rows;
      }
      cursor = page.at(-1);
    }
  };
  try {
    return await read("resource_version_heads");
  } catch (error) {
    if (!missingHeadsRelation(error)) throw error;
    ctx.recordHydrationTableStatus({ table: "resource_version_heads", status: "absent", returned: 0,
      reason: error instanceof Error ? error.message : String(error) });
    return read("resource_versions");
  }
}
