import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Repository-owned local selection contains no machine path or credential. */
export function applyRepositoryStoreAuthority(root: string, env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): boolean {
  let gitRoot = resolve(root);
  while (!existsSync(join(gitRoot, ".git"))) {
    const parent = dirname(gitRoot); if (parent === gitRoot) return false; gitRoot = parent;
  }
  let directory = resolve(root);
  while (true) {
    const binding = join(directory, ".serai", "config.json");
    if (existsSync(binding)) {
      let config: unknown;
      try {
        config = JSON.parse(readFileSync(binding, "utf8"));
      } catch {
        throw new Error("Repository binding must contain valid JSON.");
      }
      if (config === null || typeof config !== "object" || Array.isArray(config)) {
        throw new Error("Repository binding must be a JSON object.");
      }
      const repositoryBinding = config as { localStore?: { mode?: unknown } | null };
      if (repositoryBinding.localStore === undefined) return false;
      if (repositoryBinding.localStore?.mode !== "sqlite") throw new Error("Repository localStore authority requires mode sqlite.");
      if (env.SERAI_RUNTIME_MODE === "demo") return false;
      if (env.SERAI_STORE_MODE && env.SERAI_STORE_MODE !== "sqlite") throw new Error("Repository selects SQLite; remove the conflicting SERAI_STORE_MODE or change the repository authority deliberately.");
      env.SERAI_STORE_MODE = "sqlite";
      if (!env.SERAI_STORE_PATH?.trim()) env.SERAI_STORE_PATH = env.SERAI_LOCAL_STORE_PATH?.trim() ? env.SERAI_LOCAL_STORE_PATH : join(homeDir, ".serai", "hub.sqlite");
      return true;
    }
    if (directory === gitRoot) return false;
    const parent = dirname(directory); if (parent === directory) return false; directory = parent;
  }
}

/** Fresh local connect is durable by default. Explicit hosted/service credentials retain hosted setup. */
export function applyFreshConnectStoreDefault(env: NodeJS.ProcessEnv, command: string | undefined, homeDir: string): boolean {
  if (command !== "connect" || env.SERAI_RUNTIME_MODE || env.SERAI_STORE_MODE || env.SERAI_STORE_PATH || ((env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL) && env.SUPABASE_SERVICE_ROLE_KEY)) return false;
  env.SERAI_STORE_MODE = "sqlite";
  env.SERAI_STORE_PATH = join(homeDir, ".serai", "hub.sqlite");
  env.SERAI_SQLITE_CREATE_IF_MISSING = "1";
  return true;
}

export function assertNotLocalStoreEgress(env: NodeJS.ProcessEnv = process.env): void {
  if (env.SERAI_STORE_MODE === "sqlite") throw new Error("SQLite is the active store authority; Supabase runtime access is disabled.");
}
