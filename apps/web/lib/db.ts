import { createSupabaseFetchWithTimeout, SingleAttemptSupabaseClient } from "@serai/core";
import { createServerClient } from "@supabase/ssr";
import type { CookieOptions } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { detectDataSource, type DataSource } from "./data-source";
import { assertCoherentDataSource } from "./data-source-coherence";

export type CookieStoreLike = {
  getAll(): { name: string; value: string }[];
  set?(name: string, value: string, options?: CookieOptions): void;
};

export type DbClient =
  | { kind: "demo"; reason: "no-supabase-env" | "explicit-demo" }
  | { kind: "supabase"; url: string; client: SupabaseClient };

async function resolveCookieStore(cookieStore?: CookieStoreLike): Promise<CookieStoreLike> {
  if (cookieStore) return cookieStore;
  try {
    return await cookies();
  } catch {
    return { getAll: () => [] };
  }
}

function buildDemoClient(source: DataSource): DbClient {
  return {
    kind: "demo",
    reason: source.kind === "demo" ? source.reason : "no-supabase-env"
  };
}

export async function getDbClient(options: { cookieStore?: CookieStoreLike } = {}): Promise<DbClient> {
  // Split-brain guard (R04). The auth wall (this function) and the runtime store
  // (createRuntimeStore -> hasSupabaseRuntimeEnv) read different env vars. If the wall is in demo
  // mode (no-auth, client-trusted actorId/workspaceId) while the store env would build the
  // RLS-bypassing service-role SupabaseHubStore over real tenant data, an unauthenticated request
  // could read any tenant. assertCoherentDataSource is the one choke point and fails closed.
  const source = assertCoherentDataSource(detectDataSource(), { context: "getDbClient" });
  if (source.kind === "demo") {
    return buildDemoClient(source);
  }

  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!anonKey) return { kind: "demo", reason: "no-supabase-env" };

  const cookieStore = await resolveCookieStore(options.cookieStore);
  const client = SingleAttemptSupabaseClient.configure(createServerClient(source.url, anonKey, {
    global: { fetch: createSupabaseFetchWithTimeout(fetch, undefined, true) },
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value, options: cookieOptions } of cookiesToSet) {
          try {
            cookieStore.set?.(name, value, cookieOptions);
          } catch {
            // Server Components can read cookies but cannot set refreshed auth cookies.
          }
        }
      }
    }
  }));

  return { kind: "supabase", url: source.url, client };
}

export function resetDbClientForTesting() {
  // Supabase SSR clients are per-request; there is intentionally no singleton to reset.
}

export type DbPingResult =
  | { kind: "demo"; reason: "no-supabase-env" | "explicit-demo" }
  | { kind: "ok"; url: string; workspaceCount: number; latencyMs: number }
  | { kind: "error"; url: string; message: string; latencyMs: number };

// Default upper bound for a single readiness probe. Supabase JS has no native
// request timeout, so the probe owns an AbortController and also races the
// thenable. This bounds both the caller and the in-flight fetch: a timed-out
// readiness check must not leave retries or sockets running in the container.
export const DEFAULT_DB_PROBE_TIMEOUT_MS = 5000;
export const MAX_DB_PROBE_TIMEOUT_MS = 7500;
export const DB_PROBE_TIMEOUT_ENV = "SERAI_DB_PROBE_TIMEOUT_MS";

export function resolveDbProbeTimeoutMs(
  value: string | number | undefined = process.env[DB_PROBE_TIMEOUT_ENV]
): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DB_PROBE_TIMEOUT_MS;
  return Math.min(MAX_DB_PROBE_TIMEOUT_MS, Math.max(1, Math.trunc(parsed)));
}

type DbProbeErrorContext = {
  status?: number;
  statusText?: string;
};

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function errorField(error: unknown, field: string): unknown {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return undefined;
  try {
    return (error as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

function errorIdentity(error: unknown): string | undefined {
  const name = nonEmptyString(errorField(error, "name"));
  const rawCode = errorField(error, "code");
  const code = nonEmptyString(rawCode) ?? (typeof rawCode === "number" ? String(rawCode) : undefined);
  if (!name && !code) return undefined;
  return `${name ?? "Error"}${code ? ` [${code}]` : ""}`;
}

/**
 * Produce a useful, non-empty probe message without assuming thrown values are
 * same-realm Error instances. Node fetch/undici commonly puts the actionable
 * class/code on `cause`, while PostgREST can return an empty `message` for a
 * bodyless non-2xx response (especially HEAD).
 */
export function normalizeDbProbeError(error: unknown, context: DbProbeErrorContext = {}): string {
  const message = nonEmptyString(errorField(error, "message"));
  if (message) return message;

  const identity = errorIdentity(error);
  const cause = errorField(error, "cause");
  const causeIdentity = errorIdentity(cause);
  if (causeIdentity) {
    return `${identity ?? "Error"} (caused by ${causeIdentity})`;
  }
  const causeMessage = nonEmptyString(errorField(cause, "message"));
  if (causeMessage) return `${identity ?? "Error"} (caused by ${causeMessage})`;
  if (identity) return identity;

  const stringError = nonEmptyString(typeof error === "string" ? error : undefined);
  if (stringError) return stringError;

  if (typeof context.status === "number" && context.status > 0) {
    const statusText = nonEmptyString(context.statusText);
    return `database probe failed (HTTP ${context.status}${statusText ? ` ${statusText}` : ""})`;
  }
  return "database probe failed";
}

/**
 * Race `promise` against a timeout. Resolves with the promise's value if it
 * settles first; rejects with `message` once `timeoutMs` elapses. The timer is
 * always cleared so a fast result never leaves a dangling handle.
 */
export async function withTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
  message: string,
  onTimeout?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Settle the stable timeout first, then cancel the underlying work.
          // This avoids whichever abort error shape the active fetch runtime uses
          // becoming the public readiness message.
          reject(new Error(message));
          try {
            onTimeout?.();
          } catch {
            // The timeout already settled with the stable public message. Abort
            // cleanup is best-effort and must not become an uncaught exception.
          }
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Readiness must probe the dependency the app actually serves with: the runtime
// store runs on the RLS-bypassing service-role client, while getDbClient() builds
// the anon auth-wall client whose RLS policies call helper functions anon may not
// EXECUTE (live 2026-07-16: the function-ACL hardening revoked anon's EXECUTE on
// can_read_workspace, so the anon probe returned `permission denied` while the
// app itself was healthy). Prefer the service-role key for the probe; anon-only
// environments fall back to the auth-wall client.
async function getProbeDbClient(): Promise<DbClient> {
  const source = assertCoherentDataSource(detectDataSource(), { context: "pingDb" });
  if (source.kind === "demo") {
    return buildDemoClient(source);
  }
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return getDbClient({ cookieStore: { getAll: () => [] } });
  const client = SingleAttemptSupabaseClient.configure(createServerClient(source.url, serviceKey, {
    global: { fetch: createSupabaseFetchWithTimeout(fetch, undefined, true) },
    cookies: { getAll: () => [], setAll: () => {} },
    auth: { persistSession: false, autoRefreshToken: false }
  }));
  return { kind: "supabase", url: source.url, client };
}

export async function pingDb(options: { timeoutMs?: number } = {}): Promise<DbPingResult> {
  const db = await getProbeDbClient();
  if (db.kind === "demo") {
    return { kind: "demo", reason: db.reason };
  }
  const timeoutMs = resolveDbProbeTimeoutMs(options.timeoutMs);
  const start = Date.now();
  const controller = new AbortController();
  try {
    // A HEAD error has no response body by definition. postgrest-js therefore
    // turns a bodyless non-2xx HEAD response into `{ message: "" }`, hiding the
    // status that explains an environment-specific proxy/network failure. Fetch
    // one row instead: the payload stays bounded while error responses retain a
    // body, and the exact count remains available through Content-Range.
    const { count, error, status, statusText } = await withTimeout(
      db.client
        .from("workspaces")
        .select("id", { count: "exact" })
        .limit(1)
        .abortSignal(controller.signal),
      timeoutMs,
      `workspaces readiness probe exceeded ${timeoutMs}ms`,
      () => controller.abort()
    );
    const latencyMs = Date.now() - start;
    if (error) {
      return {
        kind: "error",
        url: db.url,
        message: normalizeDbProbeError(error, { status, statusText }),
        latencyMs
      };
    }
    return { kind: "ok", url: db.url, workspaceCount: count ?? 0, latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - start;
    return { kind: "error", url: db.url, message: normalizeDbProbeError(err), latencyMs };
  }
}
