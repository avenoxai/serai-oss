import { isoInstantToEpochNanos } from "../iso-instant.js";
import type { DbRecord } from "./row-mappers.js";

/**
 * Keyset page size for the two event-window paging loops (selectRecentRunEventRows /
 * selectRecentEventRows).
 *
 * PostgREST clips EVERY response at the project's `db-max-rows` ("Max rows") setting. That is a
 * server setting the client cannot observe, and a short page is indistinguishable from an exhausted
 * table without spending an extra round trip — so this knob is how an operator DECLARES it. Keep it
 * at or below the server ceiling: a page size above the real cap makes the loop stop one page in
 * (the pre-paging behavior), and a page size below it just costs extra round trips.
 *
 * 1000 is the stock Supabase ceiling and stays the default; SERAI_REFRESH_EVENT_PAGE_SIZE overrides
 * it for projects that hardened the setting downward.
 */
export const REFRESH_EVENT_PAGE_SIZE = 1000;

export function refreshEventPageSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_REFRESH_EVENT_PAGE_SIZE;
  if (typeof raw !== "string" || raw.trim() === "") return REFRESH_EVENT_PAGE_SIZE;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return REFRESH_EVENT_PAGE_SIZE;
  const normalized = Math.floor(parsed);
  return normalized >= 1 ? normalized : REFRESH_EVENT_PAGE_SIZE;
}

/**
 * A continuation must advance through the exact SQL order before any row is accepted. Validate
 * short pages too: accepting a repeated short response and then declaring exhaustion is just as
 * wrong as filling a window with duplicate full pages. Timestamptz values compare by instant,
 * retaining PostgreSQL microseconds and treating different offsets for the same instant as ties.
 */
export function assertEventKeysetProgress(
  table: string,
  page: DbRecord[],
  cursor: DbRecord | undefined,
  columns: readonly string[],
  ascending: boolean
): void {
  let previous = cursor;
  for (const row of page) {
    const valid = columns.every((column) => {
      const value = row[column];
      if (column === "id") return typeof value === "string";
      if (column === "sequence") {
        // The canonical bigint columns permit signed values. Validate precision and ordering
        // without imposing an extra range constraint on legacy or directly inserted rows.
        return typeof value === "number" ? Number.isSafeInteger(value)
          : typeof value === "string" && /^-?\d+$/.test(value);
      }
      return isoInstantToEpochNanos(value) !== null;
    });
    if (!valid) throw new Error(`${table} keyset page is missing its (${columns.join(",")}) cursor.`);
    if (previous) {
      let comparison = 0;
      for (const column of columns) {
        if (column === "sequence") {
          let left: bigint, right: bigint;
          try {
            left = BigInt(String(row[column]));
            right = BigInt(String(previous[column]));
          } catch {
            throw new Error(`${table} keyset cursor has an invalid sequence value.`);
          }
          comparison = left < right ? -1 : left > right ? 1 : 0;
        } else if (column === "id") {
          comparison = row.id === previous.id ? 0 : String(row.id) < String(previous.id) ? -1 : 1;
        } else {
          // compareIsoInstants deliberately breaks equal-instant ties by spelling for in-memory
          // total ordering; SQL timestamptz instead proceeds straight to the next cursor column.
          const left = isoInstantToEpochNanos(row[column])!;
          const right = isoInstantToEpochNanos(previous[column]);
          if (right === null) throw new Error(`${table} keyset cursor has an invalid ${column} instant.`);
          comparison = left < right ? -1 : left > right ? 1 : 0;
        }
        if (comparison) break;
      }
      if (ascending ? comparison <= 0 : comparison >= 0) {
        throw new Error(`${table} keyset cursor did not advance in (${columns.join(",")}) ${ascending ? "ascending" : "descending"} order.`);
      }
    }
    previous = row;
  }
}
