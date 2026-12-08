import { hasSupabaseRuntimeEnv } from "@serai/core";
import { detectWebRuntimeConfiguration, type DataSource } from "./data-source";

// The single web data-source coherence predicate (R04). The web auth wall (detectDataSource ->
// NEXT_PUBLIC_SUPABASE_URL + NEXT_PUBLIC_SUPABASE_ANON_KEY) and the runtime store
// (hasSupabaseRuntimeEnv -> (SUPABASE_URL | NEXT_PUBLIC_SUPABASE_URL) + SUPABASE_SERVICE_ROLE_KEY)
// read different env vars. The dangerous "split-brain" state is exactly:
//
//     web auth resolved demo/no-auth  AND  the runtime store would build the RLS-bypassing
//     service-role SupabaseHubStore over real tenant data.
//
// In that state an unauthenticated, client-trusted demo request could be paired with a real
// service-role store and read/write any tenant. Previously this guard was re-derived in three
// places (db.ts, actor-auth.ts, owner-api-key-auth.ts). This module is the one choke point.

export class WebAuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string
  ) {
    super(message);
    this.name = "WebAuthError";
  }
}

const SAFE_MESSAGE =
  "Serai data-source misconfiguration: the web authentication wall resolved demo/no-auth while a live Supabase service-role runtime (SUPABASE_SERVICE_ROLE_KEY) is configured. Set NEXT_PUBLIC_SUPABASE_URL + NEXT_PUBLIC_SUPABASE_ANON_KEY to enable the auth wall, or SERAI_FORCE_DEMO=1 to force the in-memory demo store on both sides. Refusing to serve real data without an auth wall.";

// What the guard accepts. db.ts hands us a DbClient (which carries a live `client`), the other
// call sites a plain DataSource. Both narrow on `.kind`, which is all the predicate needs.
export type WebDataSourceLike =
  | DataSource
  | { kind: "demo"; reason?: string }
  | { kind: "supabase"; url: string };

export class DataSourceCoherenceError extends Error {
  readonly code = "web_demo_with_live_service_role";
  readonly status = 503;
  readonly safeMessage = SAFE_MESSAGE;

  constructor(readonly context: string) {
    super(`${context}: ${SAFE_MESSAGE}`);
    this.name = "DataSourceCoherenceError";
  }
}

/**
 * THE web data-source coherence choke point. Returns `source` unchanged when the env is coherent;
 * throws `DataSourceCoherenceError` when the web wall is in demo mode but the runtime store would
 * select the RLS-bypassing service-role backend. Always fails closed.
 */
export function assertCoherentDataSource<T extends WebDataSourceLike>(
  source: T,
  options: { env?: NodeJS.ProcessEnv; context?: string } = {}
): T {
  const env = options.env ?? process.env;
  const config = detectWebRuntimeConfiguration(env);
  if ((config.backend === "jsonl" || config.backend === "sqlite") && (config.authentication === "none" || source.kind !== "supabase")) {
    throw new WebAuthError(401, "Authentication required.");
  }
  if (source.kind === "demo" && hasSupabaseRuntimeEnv(env)) {
    throw new DataSourceCoherenceError(options.context ?? "web-data-source");
  }
  if (source.kind === "demo" && config.backend === "unconfigured") {
    throw new WebAuthError(401, "Authentication required.");
  }
  return source;
}
