import { hasSupabaseRuntimeEnvironment } from "../decisions/runtime-store.js";
import { assertNotLocalStoreEgress } from "../store/local-authority.js";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { EmbeddingProvider } from "../embedding.js";
import {
  isTransientInfrastructureError,
  SingleAttemptSupabaseClient,
  hasSingleRetryOwner,
  noteSupabaseTransportAttempt,
  supabaseTransportAdmission,
  currentSupabaseRequestPriority,
  registerOwnedQueryTimeoutSignal
} from "../store/transient-retry.js";

import { acquireHydrateMachineSlot } from "./hydrate-politeness.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { hydrateSlotDir } from "./hydrate-politeness.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Two selects match the production Micro instance's two shared vCPUs. The physical
// gate is shared by all clients; this logical cap also avoids queueing an entire diet.
export const DEFAULT_SUPABASE_HYDRATE_CONCURRENCY = 2;

export interface SupabaseRuntimeConfig {
  url: string;
  serviceRoleKey: string;
}

export interface SupabaseHubStoreOptions extends Partial<SupabaseRuntimeConfig> {
  clone?: boolean;
  retrievalEmbeddingProvider?: EmbeddingProvider;
  // Test/advanced seam: inject a pre-built client (e.g. a query recorder) instead of the
  // default service-role client. When set, url/serviceRoleKey are still validated but the
  // injected client is used for all reads/writes. Never used in production wiring.
  client?: SupabaseClient;
}

function isUuid(value: string | undefined): boolean {
  return value !== undefined && UUID_PATTERN.test(value);
}

export function isUniqueViolationError(error: { code?: unknown; message?: string }): boolean {
  return String(error.code) === "23505" || /duplicate key value violates unique constraint/i.test(error.message ?? "");
}

export function normalizeWorkspaceReference(value: string | undefined): string | undefined {
  if (!value || isUuid(value)) return value;
  return value === "ws_demo" ? "northwind" : value;
}

function normalizeProjectReference(value: string | undefined): string | undefined {
  if (!value || isUuid(value)) return value;
  if (value === "proj_avenoxos") return "avenoxos";
  return value === "proj_serai" ? "serai" : value;
}

export function projectLookupCandidates(value: string | undefined): string[] {
  const primary = normalizeProjectReference(value) ?? "serai";
  const candidates = [primary];
  if (!UUID_PATTERN.test(primary) && primary === "serai") candidates.push("default");
  if (!UUID_PATTERN.test(primary) && primary.startsWith("proj_")) candidates.push(primary.replace(/^proj_/, "").replace(/_/g, "-"));
  return [...new Set(candidates)];
}

function getSupabaseUrl(options?: Partial<SupabaseRuntimeConfig>): string | undefined {
  return options?.url ?? process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
}

function getSupabaseServiceRoleKey(options?: Partial<SupabaseRuntimeConfig>): string | undefined {
  return options?.serviceRoleKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
}

export function resolveSupabaseRuntimeConfig(options?: Partial<SupabaseRuntimeConfig>): SupabaseRuntimeConfig | undefined {
  const url = getSupabaseUrl(options);
  const serviceRoleKey = getSupabaseServiceRoleKey(options);
  return url && serviceRoleKey ? { url, serviceRoleKey } : undefined;
}

export function supabaseTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_SUPABASE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return 10_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 10_000;
}

export function supabaseKeyedTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_SUPABASE_KEYED_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return 3_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 3_000;
  const normalized = Math.floor(parsed);
  return normalized >= 1 ? normalized : 3_000;
}

export function supabaseHydrateConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_SUPABASE_HYDRATE_CONCURRENCY;
  if (raw === undefined || raw.trim() === "") return DEFAULT_SUPABASE_HYDRATE_CONCURRENCY;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_SUPABASE_HYDRATE_CONCURRENCY;
}

// G224: an edge/proxy fault (Cloudflare 521/502, an nginx error page, an HTML captive
// portal) answers with an HTML interstitial, not PostgREST JSON. postgrest-js falls back to
// `{ message: <whole body> }` on a parse failure, so that entire page landed verbatim inside
// an Error message and then inside a CLI error envelope. Detect a non-JSON error body at the
// single HTTP boundary and replace it with a bounded, structured error before it can ever
// become an Error message.
export const NON_JSON_ERROR_BODY_SNIPPET_LENGTH = 200;
export const NON_JSON_ERROR_BODY_READ_LIMIT_BYTES = 16 * 1024;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function responseHost(response: Response, requestInput: RequestInfo | URL): string {
  const candidates = [
    response.url,
    typeof requestInput === "string" ? requestInput : undefined,
    requestInput instanceof URL ? requestInput.href : undefined,
    typeof requestInput === "object" && requestInput !== null && "url" in requestInput
      ? String((requestInput as Request).url)
      : undefined
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return new URL(candidate).host;
    } catch {
      // Not a parseable absolute URL; try the next candidate.
    }
  }
  return "unknown-host";
}

/** The bounded structured error that replaces a non-JSON error body. Exported for tests. */
export function boundedNonJsonErrorBody(input: {
  status: number;
  statusText?: string;
  host: string;
  contentType?: string;
  body: string;
}): { message: string; code: string; details: string; hint: string } {
  const snippet = input.body.replace(/\s+/g, " ").trim().slice(0, NON_JSON_ERROR_BODY_SNIPPET_LENGTH);
  const statusText = input.statusText?.trim() ? ` ${input.statusText.trim()}` : "";
  return {
    message:
      `Supabase HTTP ${input.status}${statusText} from ${input.host} returned a non-JSON `
      + `${input.contentType?.split(";")[0]?.trim() || "unknown"} body (first `
      + `${NON_JSON_ERROR_BODY_SNIPPET_LENGTH} chars): ${snippet}`,
    code: String(input.status),
    details: `non-json-error-body:${input.host}`,
    hint: "An edge/proxy fault answered instead of PostgREST; retry, then check the tunnel and project health."
  };
}

function concatBodyChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readErrorBodyBounded(response: Response): Promise<{
  bytes: Uint8Array;
  truncated: boolean;
  readFailed: boolean;
}> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), truncated: false, readFailed: false };
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  let readFailed = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (!next.value.byteLength) continue;
      const remaining = NON_JSON_ERROR_BODY_READ_LIMIT_BYTES + 1 - totalBytes;
      if (remaining > 0) {
        const retained = next.value.byteLength > remaining ? next.value.subarray(0, remaining) : next.value;
        chunks.push(retained);
        totalBytes += retained.byteLength;
      }
      if (totalBytes > NON_JSON_ERROR_BODY_READ_LIMIT_BYTES || next.value.byteLength > remaining) {
        truncated = true;
        try {
          await reader.cancel("non-json-error-body-read-limit");
        } catch {
          // The bounded replacement below remains safer than propagating a cancel failure.
        }
        break;
      }
    }
  } catch {
    readFailed = true;
    truncated = true;
    try {
      await reader.cancel("non-json-error-body-read-failed");
    } catch {
      // Preserve the bounded prefix already read.
    }
  } finally {
    reader.releaseLock();
  }
  const retainedBytes = Math.min(totalBytes, NON_JSON_ERROR_BODY_READ_LIMIT_BYTES);
  return {
    bytes: concatBodyChunks(chunks, totalBytes).subarray(0, retainedBytes),
    truncated,
    readFailed
  };
}

function rebuildConsumedResponse(response: Response, body: Uint8Array): Response {
  const bodyBuffer = body.byteLength > 0 ? new ArrayBuffer(body.byteLength) : null;
  if (bodyBuffer) new Uint8Array(bodyBuffer).set(body);
  return new Response(bodyBuffer, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers)
  });
}

export async function boundNonJsonErrorResponse(
  response: Response,
  requestInput: RequestInfo | URL
): Promise<Response> {
  if (response.ok || NULL_BODY_STATUSES.has(response.status)) return response;
  const contentType = response.headers.get("content-type") ?? undefined;
  const bodyRead = await readErrorBodyBounded(response);
  const body = new TextDecoder().decode(bodyRead.bytes);
  // An empty error body carries no payload to bound. A fully read body that actually PARSES
  // as JSON is a structured error regardless of what the header claims; rebuild it byte-for-byte
  // so PostgREST can consume its code/details/hint normally.
  if (!bodyRead.truncated && !bodyRead.readFailed) {
    if (!body.trim()) return rebuildConsumedResponse(response, bodyRead.bytes);
    try {
      JSON.parse(body);
      return rebuildConsumedResponse(response, bodyRead.bytes);
    } catch {
      // Genuinely non-JSON — including a proxy body falsely labeled application/json.
    }
  }
  const bounded = boundedNonJsonErrorBody({
    status: response.status,
    statusText: response.statusText,
    host: responseHost(response, requestInput),
    contentType,
    body
  });
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Response(JSON.stringify(bounded), { status: response.status, statusText: response.statusText, headers });
}

export function createSupabaseFetchWithTimeout(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = supabaseTimeoutMs(),
  managed = false
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = managed ? new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url) : undefined;
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const admission = url ? await supabaseTransportAdmission(url.origin).acquire(callerSignal ?? undefined) : undefined;
    let machineSlot: Awaited<ReturnType<typeof acquireHydrateMachineSlot>> | undefined;
    let dispatched = false;
    let outcome: "success" | "failure" | "cancelled" = "cancelled";
    try {
      if (url) {
        machineSlot = await acquireHydrateMachineSlot({
          slotDir: join(hydrateSlotDir(), "transport", createHash("sha256").update(url.origin).digest("hex").slice(0, 24)),
          slots: 2,
          priority: currentSupabaseRequestPriority(),
          signal: callerSignal ?? undefined
        });
      }
      callerSignal?.throwIfAborted();
      await admission?.dispatch();
      const queryStartedAtMs = Date.now();
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      registerOwnedQueryTimeoutSignal(timeoutSignal, queryStartedAtMs, timeoutMs);
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
      if (url) noteSupabaseTransportAttempt(init?.method ?? (input instanceof Request ? input.method : "GET"), url.pathname);
      dispatched = true;
      const response = await fetchImpl(input, { ...init, signal });
      // Bound proxy errors before buffering: an endless HTML error body must never
      // consume unbounded memory. Successful PostgREST JSON is consumed in full.
      const bounded = await boundNonJsonErrorResponse(response, input);
      // Hold admission through body consumption, not just headers.
      const complete = managed && bounded.body
        ? new Response(await bounded.arrayBuffer(), { status: bounded.status, statusText: bounded.statusText, headers: bounded.headers })
        : bounded;
      outcome = isTransientInfrastructureError({ status: complete.status }) ? "failure" : "success";
      return complete;
    } catch (error) {
      if (dispatched && !callerSignal?.aborted && isTransientInfrastructureError(error)) outcome = "failure";
      throw error;
    } finally {
      await machineSlot?.release();
      admission?.(outcome);
    }
  }) as typeof fetch;
}

export function createSupabaseRuntimeClient(options?: Partial<SupabaseRuntimeConfig>): SupabaseClient {
  assertNotLocalStoreEgress();
  const config = resolveSupabaseRuntimeConfig(options);
  if (!config) {
    throw new Error("Supabase runtime client requires SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL plus SUPABASE_SERVICE_ROLE_KEY.");
  }
  return SingleAttemptSupabaseClient.configure(createClient(config.url, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: createSupabaseFetchWithTimeout(fetch, supabaseTimeoutMs(), true) }
  }));
}

export function isTransientHydrationError(error: unknown): boolean {
  return isTransientInfrastructureError(error);
}

// One transient retry before a facet read is declared failed: a lone pool blip under fan-out is the
// AbortSignal.timeout this should absorb. Only transient errors retry; an already-aborted refresh (a
// sibling facet hard-failed) skips the retry so the cascade stays fast. Exported for tests and narrow
// repository-level hot reads that need the same transient policy.
export async function retryTransientRead<T>(
  query: () => Promise<T>,
  opts: { retries: number; baseMs: number; isAborted?: () => boolean; random?: () => number }
): Promise<T> {
  const retries = Number.isFinite(opts.retries) ? Math.max(0, Math.floor(opts.retries)) : 1;
  let attempt = 0;
  for (;;) {
    try {
      return await query();
    } catch (error) {
      if (attempt >= retries || hasSingleRetryOwner() || (opts.isAborted?.() ?? false) || !isTransientHydrationError(error)) {
        throw error;
      }
      attempt++;
      const baseDelayMs = opts.baseMs * attempt;
      // Keep the prior linear floor, then spread synchronized callers across one full-jitter increment.
      const jitterMs = Math.floor(Math.max(0, Math.min(0.999_999_999_999_999_9, (opts.random ?? Math.random)())) * baseDelayMs);
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitterMs));
    }
  }
}

export function hasSupabaseRuntimeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return hasSupabaseRuntimeEnvironment(env);
}

// One transient retry per facet read before it is declared failed: a lone connection-pool blip
// under fan-out is exactly the AbortSignal.timeout the retry should absorb (dogfood A1 follow-up).
export const HYDRATE_READ_RETRIES = 1;
export const HYDRATE_RETRY_BASE_MS = 100;

// Minimal counting semaphore: caps concurrent hydrate selects so the ~70-facet fan-out cannot
// saturate the HTTP connection pool and push the losers past their per-request timeout. acquire()
// resolves with a release fn; release hands the slot straight to the next waiter (no lost wakeup).
export function createConcurrencyGate(max: number): () => Promise<() => void> {
  let available = Math.max(1, Math.floor(max));
  const waiters: Array<() => void> = [];
  return async function acquire(): Promise<() => void> {
    if (available > 0) {
      available--;
    } else {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiters.shift();
      if (next) next();
      else available++;
    };
  };
}
