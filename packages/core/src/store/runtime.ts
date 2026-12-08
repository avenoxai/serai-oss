// Compatibility composition for the established synchronous factory. New local/narrow
// consumers use @serai/core/runtime so unselected adapters do not enter their eager graph.
import { createSupabaseRuntimeStore } from "./runtime-supabase.js";
import { InMemoryHubStore } from "./in-memory.js";
import { MirrorSnapshotStore } from "./mirror.js";
import { JsonlHubStore } from "./jsonl.js";
import { SqliteHubStore } from "./sqlite.js";
import { constructPreparedRuntimeStore, prepareRuntimeStore } from "./runtime-construction.js";
import type { HubDataset } from "../types.js";
import type { RuntimeStoreExtras, RuntimeStoreOptions } from "./runtime-types.js";

export type { RuntimeStoreExtras, RuntimeStoreOptions } from "./runtime-types.js";
export { planRuntimeStore, runtimeStoreFactsFromEnv, type RuntimeStoreFacts, type RuntimeStorePlan } from "../decisions/runtime-store.js";
export { assertApprovalReservationCapability, resolveDeploymentConcurrency, type DeploymentConcurrency } from "./runtime-construction.js";
export { getRuntimeSupabaseClient } from "./runtime-supabase.js";

/**
 * Construct the runtime store with strict persistence precedence:
 * demo mode (optionally file-backed) > warm mirror > explicit SQLite mode >
 * Supabase service-role runtime > JSONL dogfood store > in-memory.
 *
 * `seed` is optional and defaults to {@link createEmptyDataset}. Production
 * entry points (CLI, MCP server) only pass `demoDataset` when explicitly opted
 * in via `SERAI_RUNTIME_MODE=demo`; otherwise the runtime carries no demo
 * gravity and scope misses fail closed (dogfood-recon R3).
 */
export function createRuntimeStore(seed?: HubDataset, options: RuntimeStoreOptions = {}): RuntimeStoreExtras {
  const prepared = prepareRuntimeStore(seed, options);
  const backends = {
    "in-memory": { InMemoryHubStore },
    jsonl: { JsonlHubStore },
    sqlite: { SqliteHubStore },
    mirror: { MirrorSnapshotStore },
    supabase: { createSupabaseRuntimeStore }
  };
  return constructPreparedRuntimeStore(prepared, backends[prepared.plan.backend]);
}
