import type { SupabaseClient } from "@supabase/supabase-js";
import type { SupabaseHubStore } from "../supabase-store.js";
import type { MirrorSnapshotStoreOptions } from "./mirror.js";
import type { HubStore } from "./contract.js";

export interface RuntimeStoreOptions {
  supabaseClient?: SupabaseClient;
  /** Filesystem hosts explicitly supply their authenticated launch root. */
  repositoryRoot?: string;
  /**
   * Resolved `<repo>/.serai/cache/` dir for the local-first hook mirror. When set
   * AND `SERAI_STORE_MODE=mirror`, the runtime returns a {@link MirrorSnapshotStore}
   * (warm, network-free reads + an outbox) instead of the Supabase store. Resolved
   * by the host (the CLI) since cache location is a filesystem-surface concern.
   */
  mirrorDir?: string;
  /** Expected mirror header/scope, supplied by filesystem hosts once repo binding is known. */
  mirrorSnapshot?: MirrorSnapshotStoreOptions;
}

/** Optional lifecycle methods carried by concrete runtime stores beyond HubStore. */
export type RuntimeStoreExtras = HubStore & Partial<Pick<
  SupabaseHubStore,
  "refresh" | "flush" | "settleDeferred" | "drainStatus" | "resolveRuntimeId"
>>;
