/** Hosted composition. The lazy runtime imports this module only after selecting Supabase. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseRuntimeClient, SupabaseHubStore } from "../supabase-store.js";
import { assertNotLocalStoreEgress } from "./local-authority.js";
import type { HubDataset } from "../types.js";
import type { RuntimeStoreOptions } from "./runtime-types.js";

const SHARED_SUPABASE_CLIENT = Symbol.for("serai.runtime.supabase-client");
type RuntimeGlobal = typeof globalThis & { [SHARED_SUPABASE_CLIENT]?: SupabaseClient };

export function getRuntimeSupabaseClient(): SupabaseClient {
  assertNotLocalStoreEgress();
  const globalRef = globalThis as RuntimeGlobal;
  globalRef[SHARED_SUPABASE_CLIENT] ??= createSupabaseRuntimeClient();
  return globalRef[SHARED_SUPABASE_CLIENT];
}

export function createSupabaseRuntimeStore(dataset: HubDataset, options: RuntimeStoreOptions): SupabaseHubStore {
  // Recheck at construction after a lazy import; injected clients must not bypass a new local authority.
  assertNotLocalStoreEgress();
  return new SupabaseHubStore(dataset, { clone: false, client: options.supabaseClient ?? getRuntimeSupabaseClient() });
}
