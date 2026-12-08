/** Passive backend selection. Callers supply all environment facts explicitly. */
export function hasSupabaseRuntimeEnvironment(env: NodeJS.ProcessEnv): boolean {
  if (env.SERAI_RUNTIME_MODE === "demo") return false;
  if (env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1") return false;
  return Boolean((env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL) && env.SUPABASE_SERVICE_ROLE_KEY);
}

export interface RuntimeStoreFacts {
  demoMode: boolean;
  productionMode: boolean;
  storeMode?: string;
  storePath?: string;
  mirrorDir?: string;
  hasSupabaseRuntime: boolean;
  sqliteCreateIfMissing: boolean;
}

export type RuntimeStorePlan =
  | { backend: "in-memory" }
  | { backend: "jsonl"; path: string }
  | { backend: "sqlite"; path: string; createIfMissing: boolean }
  | { backend: "mirror"; directory: string }
  | { backend: "supabase" };

/**
 * Read the backend-selection facts from an environment. This is the one mapping from environment
 * variables to {@link RuntimeStoreFacts}: {@link createRuntimeStore} and any probe that must
 * predict its choice call it, so the two cannot drift apart. It performs no I/O and returns only
 * what {@link planRuntimeStore} reads (never a credential value). An absent environment (a host
 * with no `process`) reads as every fact unset. `mirrorDir` is not environment: the filesystem
 * host resolves it, and a caller without one leaves it out.
 */
export function runtimeStoreFactsFromEnv(
  env: NodeJS.ProcessEnv | undefined,
  options: { mirrorDir?: string } = {}
): RuntimeStoreFacts {
  return {
    demoMode: env?.SERAI_RUNTIME_MODE === "demo",
    productionMode: env?.NODE_ENV === "production",
    storeMode: env?.SERAI_STORE_MODE,
    storePath: env?.SERAI_STORE_PATH,
    mirrorDir: options.mirrorDir,
    hasSupabaseRuntime: env ? hasSupabaseRuntimeEnvironment(env) : false,
    sqliteCreateIfMissing: env?.SERAI_SQLITE_CREATE_IF_MISSING === "1"
  };
}

/** Select a runtime backend from already-resolved facts without reading env or performing I/O. */
export function planRuntimeStore(facts: RuntimeStoreFacts): RuntimeStorePlan {
  const sqliteMode = facts.storeMode === "sqlite";
  if (sqliteMode && !facts.storePath) {
    throw new Error("SERAI_STORE_MODE=sqlite requires SERAI_STORE_PATH.");
  }
  if (facts.demoMode) {
    if (facts.storePath) {
      return sqliteMode
        ? { backend: "sqlite", path: facts.storePath, createIfMissing: facts.sqliteCreateIfMissing }
        : { backend: "jsonl", path: facts.storePath };
    }
    if (facts.productionMode) {
      throw new Error("Serai production demo runtime requires SERAI_STORE_PATH; in-memory production stores are not durable.");
    }
    return { backend: "in-memory" };
  }
  if (facts.storeMode === "mirror" && facts.mirrorDir) {
    return { backend: "mirror", directory: facts.mirrorDir };
  }
  if (sqliteMode && facts.storePath) {
    return { backend: "sqlite", path: facts.storePath, createIfMissing: facts.sqliteCreateIfMissing };
  }
  if (facts.hasSupabaseRuntime) return { backend: "supabase" };
  if (facts.storePath) return { backend: "jsonl", path: facts.storePath };
  if (facts.productionMode) {
    throw new Error("Serai production runtime requires Supabase service-role env or SERAI_STORE_PATH; in-memory stores are demo-only.");
  }
  return { backend: "in-memory" };
}
