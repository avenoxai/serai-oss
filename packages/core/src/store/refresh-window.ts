// Refresh-window sizing knobs.
//
// How many rows one snapshot refresh may pull from a high-churn, append-only table, and the env
// overrides that widen or narrow it. These are pure `process.env` reads over integer defaults —
// they name no table, open no connection, and are read by non-Supabase callers (context stats
// reports the effective event cap alongside the window it actually hydrated). They lived in
// `supabase/refresh-config.ts` next to the per-table ORDER-BY column maps, which is where the
// Supabase-specific half of the refresh contract belongs; that module re-exports every symbol
// here, so its existing callers are unchanged.
//
// Keeping the sizing half out of `supabase/` is what lets `context-stats.ts` — and through it the
// slim hook entrypoint — read the cap without linking the Supabase runtime graph
// (`apps/cli/test/hook-import-graph.test.ts` ratchets that).

// Without an explicit order + limit, a plain selectRows() returns a single PostgREST page
// (server-capped, ~1000) in arbitrary order: past the cap the snapshot silently drops the NEWEST
// rows and computes a stale view. These tables are windowed newest-first to a fixed ceiling; the
// durable tables remain the system of record, so the in-memory window only needs the recent slice.
export const REFRESH_EVENT_WINDOW = 2000;
export const REFRESH_ROW_WINDOW = 1000;
export const REFRESH_DOCUMENT_ROW_WINDOW = 1000;

// Audience markings (`resource_scope_bindings`) are an authorization input, not telemetry, so the
// newest-first row window above must never apply to them: an absent marking resolves to the
// resource's scope audience, which is WIDER than a seat-private marking, so a windowed-out private
// marking leaked the resource to every seat in scope (PRLAND-0923-F10). The rows are small and
// bounded by the number of shareable resources (one row per resource, unique on
// workspace/kind/resource), so refresh pages through all of them. This ceiling only bounds a
// pathological workspace; past it the snapshot records a truncation horizon and every unmarked
// resource at or before it resolves to an owner-only audience instead of its scope audience
// (`markingAbsenceIsConclusive` in sharing/audience.ts).
export const REFRESH_MARKING_CEILING = 10_000;

function positiveIntegerEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return defaultValue;
  const normalized = Math.floor(parsed);
  return normalized >= 1 ? normalized : defaultValue;
}

export function refreshEventWindow(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntegerEnv(env, "SERAI_REFRESH_EVENT_WINDOW", REFRESH_EVENT_WINDOW);
}

export function refreshRowWindow(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntegerEnv(env, "SERAI_REFRESH_ROW_WINDOW", REFRESH_ROW_WINDOW);
}

export function refreshRowWindowForTable(
  table: string,
  env: NodeJS.ProcessEnv = process.env
): number {
  const globalWindow = refreshRowWindow(env);
  const tableKey = table.trim().replace(/[^a-zA-Z0-9_]+/g, "_").toUpperCase();
  if (!tableKey) return globalWindow;
  return positiveIntegerEnv(env, `SERAI_REFRESH_ROW_WINDOW_${tableKey}`, globalWindow);
}

export function refreshDocumentRowWindow(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntegerEnv(env, "SERAI_REFRESH_DOCUMENT_ROW_WINDOW", REFRESH_DOCUMENT_ROW_WINDOW);
}

// Deliberately independent of SERAI_REFRESH_ROW_WINDOW[_RESOURCE_SCOPE_BINDINGS]: narrowing the
// generic row window to save cost must not quietly re-window an ACL table.
export function refreshMarkingCeiling(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntegerEnv(env, "SERAI_REFRESH_MARKING_CEILING", REFRESH_MARKING_CEILING);
}
