import { createDemoDataset, createEmptyDataset, hasSupabaseRuntimeEnv, type HubDataset } from "@serai/core";

// Supabase mode seeds EMPTY, matching the CLI and MCP server. refresh() overlays every
// hydrated facet from Postgres, and demo fixture rows are all ws_demo-scoped — a live
// workspace filtered them out anyway, so the demo seed here only bought a ~106KB
// JSON parse + deep clone per store build (every uncached dashboard request) plus a
// demo-fixture bleed into non-hydrated facets. Must return a FRESH object per call:
// the store mutates its dataset in place during hydration (never share/freeze it).
export function seedDataset(): HubDataset {
  if (hasSupabaseRuntimeEnv()) {
    return createEmptyDataset();
  }
  return createDemoDataset();
}
