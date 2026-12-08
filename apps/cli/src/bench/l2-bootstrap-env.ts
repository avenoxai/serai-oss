import { isAbsolute, resolve } from "node:path";

interface L2LiveEnvRequirement {
  label: string;
  keys: readonly string[];
}

/**
 * Environment required by a hubful live cell's bootstrap path. Keep grouped
 * fallbacks aligned with the core runtime config and hub-token helpers.
 */
export const L2_LIVE_ENV_REQUIREMENTS: readonly L2LiveEnvRequirement[] = [
  { label: "SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL", keys: ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"] },
  { label: "SUPABASE_SERVICE_ROLE_KEY", keys: ["SUPABASE_SERVICE_ROLE_KEY"] },
  // No hub-token secret here: cells run token-less (the arm allowlist withholds all
  // auth markers, so hubTokenAuthIsRequired() is false in the cell env) and the
  // runner mints no cell token — see the cell auth assembly note in handlers/bench.ts.
  { label: "GEMINI_API_KEY or GOOGLE_AI_API_KEY", keys: ["GEMINI_API_KEY", "GOOGLE_AI_API_KEY"] }
] as const;

function hasEnvValue(env: NodeJS.ProcessEnv, key: string): boolean {
  return typeof env[key] === "string" && env[key]!.trim().length > 0;
}

export function missingL2LiveCellEnv(env: NodeJS.ProcessEnv): string[] {
  return L2_LIVE_ENV_REQUIREMENTS
    .filter((requirement) => !requirement.keys.some((key) => hasEnvValue(env, key)))
    .map((requirement) => requirement.label);
}

export function assertL2LiveCellEnv(env: NodeJS.ProcessEnv): void {
  const missing = missingL2LiveCellEnv(env);
  if (missing.length === 0) return;
  throw new Error(
    `bench-l2 run aborted before agent spend: missing required live-cell environment variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. ` +
    "Load the invoking runner's environment before starting the live run."
  );
}

/** Capture the invoking process environment once, after Node has resolved --env-file. */
export function captureL2RunnerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function resolveL2BootstrapTsconfigPath(repoRoot: string, value: string | undefined): string {
  if (value && isAbsolute(value)) return value;
  return resolve(repoRoot, "apps", "cli", value ?? "tsconfig.source.json");
}

export function l2CellBootstrapEnv(input: {
  repoRoot: string;
  runEnv: NodeJS.ProcessEnv;
  overrides?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const merged = { ...input.runEnv, ...input.overrides };
  return {
    ...input.runEnv,
    NO_COLOR: "1",
    SERAI_BENCH_TRACE: "1",
    SERAI_SUPABASE_TIMEOUT_MS: "60000",
    ...input.overrides,
    TSX_TSCONFIG_PATH: resolveL2BootstrapTsconfigPath(input.repoRoot, merged.TSX_TSCONFIG_PATH)
  };
}
