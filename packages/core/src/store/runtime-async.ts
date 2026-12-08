/**
 * Narrow runtime entry. Importing this module neither evaluates a backend nor constructs a store.
 * Existing synchronous consumers retain createRuntimeStore through the compatibility barrel.
 */
import { constructPreparedRuntimeStore, prepareRuntimeStore } from "./runtime-construction.js";
import type { HubDataset } from "../types.js";
import type { RuntimeStoreExtras, RuntimeStoreOptions } from "./runtime-types.js";

export type { RuntimeStoreExtras, RuntimeStoreOptions } from "./runtime-types.js";
export { planRuntimeStore, runtimeStoreFactsFromEnv, type RuntimeStoreFacts, type RuntimeStorePlan } from "../decisions/runtime-store.js";

/**
 * Select exactly once, then import only that backend. Uses the same authority, precedence,
 * seed ownership and capability checks as createRuntimeStore. No retries or fallback backend.
 */
export async function openRuntimeStore(seed?: HubDataset, options: RuntimeStoreOptions = {}): Promise<RuntimeStoreExtras> {
  const prepared = prepareRuntimeStore(seed, options);
  const { plan } = prepared;
  switch (plan.backend) {
    case "in-memory": return constructPreparedRuntimeStore(prepared, await import("./in-memory.js"));
    case "jsonl": return constructPreparedRuntimeStore(prepared, await import("./jsonl.js"));
    case "sqlite": return constructPreparedRuntimeStore(prepared, await import("./sqlite.js"));
    case "mirror": return constructPreparedRuntimeStore(prepared, await import("./mirror.js"));
    case "supabase": return constructPreparedRuntimeStore(prepared, await import("./runtime-supabase.js"));
  }
}
