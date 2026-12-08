import type { Mem0SearchHit, Mem0ProviderAdapter, Mem0ProviderRequest, Mem0ProviderAcknowledgement } from "./mem0.js";
import { externalMemoryLiveSearchPurposes } from "./context/purpose.js";
import { MEM0_WORKSPACE_SECRET_NAME, buildMem0WorkspaceSecretCredentialRef, mem0CredentialRefWorkspace, createMem0ProviderProtocolAdapter, parseMem0AddEventId } from "./mem0.js";
import type { HubStore } from "./store.js";
import type { UUID } from "./types.js";

// Host-side mem0 helpers shared by every surface that assembles a context frame with live
// external-memory enrichment (the CLI `hub` command, the MCP server, the harness hook core,
// and the sync daemon). Previously these were copy-pasted per app and had DIVERGED (two
// deadline policies, two credential resolvers, near-identical parsers). They live in core now
// as ONE source of truth. Per the mem0 core doctrine, this module holds only the PURE request
// builders / policy — the actual network fetch (`fetchMem0SearchHits`) stays in each host so
// core stays passive and testable without a live provider.

/**
 * Deadlines (ms) for the mem0 live-search leg of context-frame assembly.
 *
 * The hub's context frame can merge live mem0 hits into retrieval. Boot (session-start) is
 * latency-critical — the agent is blocked on its very first call — while explicit `context`
 * reads and failure-shaped hook searches are user/event initiated and can wait longer. We
 * therefore split the deadline by purpose instead of using one blanket 1.5s abort.
 */

/** Full deadline for the mem0 live-search leg of an explicit, user-initiated context read. */
export const MEM0_CONTEXT_TIMEOUT_MS = 1500;

/**
 * Default best-effort deadline for the mem0 live-search leg of the latency-critical BOOT frame.
 *
 * PRODUCT TRADEOFF (intentional, not a regression): a mem0 host that responds slower than this
 * deadline contributes no hits to the BOOT frame; those memories still surface on the agent's
 * next explicit `context` call (full 1.5s deadline). We deliberately favor a snappy session-start
 * over exhaustive boot-time recall, since boot blocks the agent and external memory is best-effort
 * enrichment. 400ms keeps boot snappy and catches fast mem0 hits while cleanly bounding the
 * worst-case boot hang to +400ms (down from +1500ms). Operators who prefer fuller boot recall can
 * raise SERAI_MEM0_BOOT_TIMEOUT_MS up to the explicit-read deadline.
 */
export const MEM0_BOOT_TIMEOUT_DEFAULT_MS = 400;

/**
 * Resolve the best-effort boot mem0 deadline (ms). Reads SERAI_MEM0_BOOT_TIMEOUT_MS from `env`
 * (defaults to process.env; injectable for tests). Parsing is strict and bounded so a bad
 * override can never produce an unbounded or pathological setTimeout delay:
 *   - unset / blank / non-numeric / NaN / < 1  -> the default
 *   - valid                                    -> floored to an integer
 *   - above the explicit-read deadline         -> clamped to MEM0_CONTEXT_TIMEOUT_MS
 * Boot must never wait longer than an explicit `context` read, so the upper bound is the
 * context deadline.
 */
export function mem0BootTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_MEM0_BOOT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return MEM0_BOOT_TIMEOUT_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return MEM0_BOOT_TIMEOUT_DEFAULT_MS;
  return Math.min(Math.floor(parsed), MEM0_CONTEXT_TIMEOUT_MS);
}

/**
 * framePurpose-aware mem0 deadline. BOTH the latency-critical boot frame AND the mid-session
 * `reanchor` frame use the snappy best-effort budget: reanchor re-grounds a running agent and is
 * just as latency-sensitive as boot (a slow/unreachable mem0 must not stall either). Every other
 * purpose keeps the full explicit-read deadline. The set of short-deadline purposes is exactly the
 * set of purposes for which live search runs at all (externalMemoryLiveSearchPurposes).
 */
export function mem0DeadlineForFramePurpose(framePurpose: unknown, env: NodeJS.ProcessEnv = process.env): number {
  return typeof framePurpose === "string" && externalMemoryLiveSearchPurposes.has(framePurpose)
    ? mem0BootTimeoutMs(env)
    : MEM0_CONTEXT_TIMEOUT_MS;
}

/**
 * Resolve the mem0 API key for a host fetch. A credential is only ever returned for a Serai vault
 * reference (`vault://mem0/...`) — never for an arbitrary ref — and it is read from the host
 * environment (SERAI_MEM0_API_KEY, then MEM0_API_KEY), trimmed. `env` defaults to process.env and
 * is injectable for tests. Returns undefined when the ref is absent/non-vault or no key is set, so
 * the caller degrades to store-internal retrieval instead of calling the provider unauthenticated.
 */
export function resolveMem0HostCredential(
  credentialRef?: string,
  env: NodeJS.ProcessEnv = process.env,
  workspaceId?: UUID
): string | undefined {
  if (!credentialRef) return undefined;
  // `vault://mem0/default` is the one workspace-agnostic legacy host ref. Full-form refs carry a
  // workspace name and are authorization-bearing: an unscoped caller must never turn one into the
  // machine-global key, and a scoped caller may resolve only its own workspace. Malformed prefix
  // matches are rejected rather than inheriting authority from `startsWith`.
  if (credentialRef !== "vault://mem0/default") {
    const refWorkspaceId = mem0CredentialRefWorkspace(credentialRef);
    if (!workspaceId || refWorkspaceId !== workspaceId) return undefined;
  }
  return env.SERAI_MEM0_API_KEY?.trim() || env.MEM0_API_KEY?.trim() || undefined;
}

/**
 * Resolve mem0 custody from the hub store first, with the legacy host-env reference retained as
 * a migration fallback. Custody loads on demand to keep it off the slim hook eager graph.
 * The plaintext exists only in this host call stack and is never returned
 * through a tool result or receipt.
 */
export async function resolveMem0CredentialOnStore(
  store: HubStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    credentialRef?: string;
    env?: NodeJS.ProcessEnv;
  }
): Promise<string | undefined> {
  const credentialRef = input.credentialRef;
  if (!credentialRef) return undefined;
  // Hub custody is the canonical workspace-secret ref, or a full-form legacy mem0 ref that names
  // THIS workspace. Previously any `vault://mem0/` prefix read this workspace's secret, so a ref
  // naming another workspace was answered with the local key. The generic MCP resolver enforces the
  // same boundary; both now share `mem0CredentialRefWorkspace` so they cannot drift apart again.
  const hubCustody = credentialRef === buildMem0WorkspaceSecretCredentialRef()
    || mem0CredentialRefWorkspace(credentialRef) === input.workspaceId;
  if (hubCustody) {
    try {
      const { getWorkspaceSecretOnStore } = await import("./secrets.js");
      return getWorkspaceSecretOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        name: MEM0_WORKSPACE_SECRET_NAME
      }).value;
    } catch {
      // Legacy connections may still be backed by a host environment while they are migrated.
    }
  }
  return resolveMem0HostCredential(credentialRef, input.env, input.workspaceId);
}

/**
 * Normalize a mem0 search response into typed hits. Tolerant of the several envelope shapes the
 * provider (and its compatibility layers) return: a bare array, or `{ results | memories | data }`.
 * Each hit must carry a string `id` (or `memory_id`); score falls back to `relevance`, text to
 * `content`, and metadata is only kept when it is a plain object. Unusable rows are dropped.
 */
export function parseMem0SearchHits(payload: unknown): Mem0SearchHit[] {
  payload = normalizeMem0ProviderResponse(payload);
  const envelope = Array.isArray(payload) ? undefined : mem0Object(payload);
  // A payload that is neither an array nor an object is not a search response at all.
  if (!Array.isArray(payload) && !envelope) throw new Mem0ProviderError("malformed-response", "not-sent");
  let list = Array.isArray(payload) ? payload : undefined;
  if (envelope) {
    for (const key of ["results", "memories", "data"] as const) {
      const value = envelope[key];
      if (value === undefined || value === null) continue;
      // A RECOGNISED envelope key with a non-list value is a protocol violation and must not be
      // read as "zero hits". An envelope we do not recognise at all is NOT: the provider may add
      // or rename a wrapper, and a search that silently degrades every latency-critical boot frame
      // on an unknown key is a worse failure than reading it as empty. Unchanged from pre-SP-04.
      if (!Array.isArray(value)) throw new Mem0ProviderError("malformed-response", "not-sent");
      list = value;
      break;
    }
  }
  return (list ?? [])
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    .flatMap((item): Mem0SearchHit[] => {
      const id = typeof item.id === "string" ? item.id : typeof item.memory_id === "string" ? item.memory_id : undefined;
      if (!id) return [];
      const score = typeof item.score === "number" ? item.score : typeof item.relevance === "number" ? item.relevance : undefined;
      const metadata = item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
        ? item.metadata as Record<string, unknown>
        : undefined;
      return [{
        id,
        memory: typeof item.memory === "string" ? item.memory : undefined,
        text: typeof item.text === "string" ? item.text : typeof item.content === "string" ? item.content : undefined,
        score,
        metadata
      }];
    });
}

/**
 * Whether a context input should attempt the live external-memory (mem0) leg. Gated to the
 * latency-tolerant/live-search purposes (boot + reanchor) and only when external memory is enabled
 * for the call. The mem0-live-search engine applies the same purpose gate internally; keeping the
 * host-side pre-check in sync avoids paying a hydrate + snapshot for a purpose that would skip.
 */
export function contextInputWantsExternalMemory(input: { framePurpose?: unknown }, enabled: boolean): boolean {
  return enabled && typeof input.framePurpose === "string" && externalMemoryLiveSearchPurposes.has(input.framePurpose);
}

// SP-04: runtime provider contracts. No IO, key lookup or new eager module dependency here.
export type Mem0ProviderFailureReason =
  | "quota-exceeded" | "rate-limited" | "invalid-filters" | "missing-credential"
  | "cancelled" | "timeout" | "provider-error" | "malformed-response";
export type Mem0ProviderDelivery = "not-sent" | "unknown" | "accepted";
/**
 * Who refused. Only Serai's own filter validator produces "local"; every classification of a
 * provider response or transport failure is "provider". The distinction matters for refused
 * filters: a local refusal is repaired by re-sending the corrected shape the message names, but a
 * provider refusal of a shape Serai already accepted would loop if the agent were told the same.
 */
export type Mem0ProviderFailureOrigin = "local" | "provider";

const mem0FailureMessages: Record<Mem0ProviderFailureReason, string> = {
  "quota-exceeded": "Mem0 provider quota exceeded; restore quota before another request.",
  "rate-limited": "Mem0 provider rate limited the request; do not immediately repeat it.",
  "invalid-filters": 'Unsupported Mem0 filters. Accepted fields: user_id, agent_id, app_id, metadata, AND, OR. Use nested metadata, for example {"metadata":{"type":"decision"}}, not metadata.type, type or memory_type.',
  "missing-credential": "Mem0 credential unresolved; configure the scoped provider credential before retrying.",
  cancelled: "Mem0 provider operation cancelled; storage is not confirmed.",
  timeout: "Mem0 provider operation timed out; storage is not confirmed.",
  "provider-error": "Mem0 provider operation failed; storage is not confirmed.",
  "malformed-response": "Mem0 provider response was malformed; storage is not confirmed."
};

const mem0ProviderRefusedFiltersMessage =
  "Mem0 provider refused the filters; do not resend them unchanged. Retry without filters, or narrow with a single nested metadata predicate.";

/**
 * Reason-level transience: could an identical fresh attempt plausibly succeed at all? Quota, rate
 * limiting, bad filters, a missing credential, a caller cancellation and a malformed response all
 * need an operator or a different request first. Only an unclassified provider failure and a
 * deadline are transient.
 */
export function mem0ProviderReasonRetryable(reason: Mem0ProviderFailureReason): boolean {
  return reason === "timeout" || reason === "provider-error";
}

/** Only fixed, local messages/codes cross the boundary; never retain provider text or credentials. */
export class Mem0ProviderError extends Error {
  readonly name = "Mem0ProviderError";
  /**
   * THE retry policy for this failure — every surface (MCP search diagnostic, executor receipt)
   * reads these two fields instead of recomputing their own answer, so they cannot disagree about
   * the same failure. Transience alone is not enough: a request that may already have reached the
   * provider ("unknown"/"accepted" delivery) must never be replayed, because a duplicate memory is
   * worse than a missing one. A read dispatches no write and carries "not-sent".
   */
  readonly retryable: boolean;
  readonly doNotRetrySameRoute: boolean;
  readonly code: "CREDENTIAL_UNRESOLVED" | "INVALID_TOOL_INPUT" | "REQUEST_CANCELLED" | "DEADLINE_EXCEEDED" | "CONNECTOR_CALL_FAILED";
  constructor(
    readonly reason: Mem0ProviderFailureReason,
    readonly delivery: Mem0ProviderDelivery = "unknown",
    readonly eventId?: string,
    readonly origin: Mem0ProviderFailureOrigin = "provider"
  ) {
    super(reason === "invalid-filters" && origin === "provider" ? mem0ProviderRefusedFiltersMessage : mem0FailureMessages[reason]);
    this.retryable = mem0ProviderReasonRetryable(reason) && delivery === "not-sent";
    // Refused filters are the one non-retryable failure whose repair IS this route: the identical
    // request fails again (retryable:false), but a changed request is meant to be re-sent here —
    // the INVALID_TOOL_INPUT taxonomy says the same. Telling the caller to abandon the governed
    // route would push it back to the ungoverned provider tool. A request that may already have
    // reached the provider still never gets a same-route retry. The message decides WHICH change:
    // a local refusal names the corrected nested shape; a provider refusal of a shape Serai already
    // accepted says not to resend it unchanged, so an agent cannot loop on the same filter.
    this.doNotRetrySameRoute = !this.retryable && !(reason === "invalid-filters" && delivery === "not-sent");
    this.code = reason === "missing-credential" ? "CREDENTIAL_UNRESOLVED"
      : reason === "invalid-filters" ? "INVALID_TOOL_INPUT"
      : reason === "cancelled" ? "REQUEST_CANCELLED"
      : reason === "timeout" ? "DEADLINE_EXCEEDED" : "CONNECTOR_CALL_FAILED";
  }
}

/**
 * Normalize any read-path failure into a Mem0ProviderError. A search dispatches no write, so its
 * delivery is always "not-sent" — that is what makes a transient read failure retryable while the
 * same reason on a half-delivered write is not.
 */
export function mem0ReadFailure(error: unknown): Mem0ProviderError {
  return new Mem0ProviderError(
    mem0ProviderFailureReason(error), "not-sent", undefined,
    error instanceof Mem0ProviderError ? error.origin : "provider"
  );
}

function mem0Object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Classify known signals without reflecting arbitrary provider error text into agent context. */
export function mem0ProviderFailureReason(error: unknown): Mem0ProviderFailureReason {
  if (error instanceof Mem0ProviderError) return error.reason;
  const record = mem0Object(error);
  if (record?.name === "TimeoutError") return "timeout";
  if (record?.name === "AbortError") return "cancelled";
  const text = typeof error === "string" ? error
    : [record?.code, record?.message, record?.detail, record?.error]
      .filter((value): value is string => typeof value === "string").join(" ");
  if (/quota|billing period|insufficient_quota/i.test(text)) return "quota-exceeded";
  // An explicit throttle phrase outranks the looser "usage limit": a rate-limit body commonly adds
  // "upgrade to raise your usage limit", which is an upsell, not an exhausted quota.
  if (/rate.?limit|too many requests|HTTP 429/i.test(text)) return "rate-limited";
  if (/usage limit/i.test(text)) return "quota-exceeded";
  if (/unknown filter|unsupported (?:filter|field)|invalid.?filter/i.test(text)) return "invalid-filters";
  if (/credential.*(?:unresolved|missing)|HTTP 40[13]/i.test(text)) return "missing-credential";
  if (/cancelled|canceled|operation was aborted/i.test(text)) return "cancelled";
  if (/timed? ?out|timeout|HTTP 408|HTTP 504/i.test(text)) return "timeout";
  return "provider-error";
}

function mem0EnvelopeFailure(record: Record<string, unknown>): Mem0ProviderFailureReason | undefined {
  const error = record.error;
  const hasError = error !== undefined && error !== null && error !== false && error !== "";
  const status = typeof record.status === "string" ? record.status.trim().toUpperCase() : "";
  if (/^(?:CANCELLED|CANCELED|ABORTED)$/.test(status)) return "cancelled";
  if (hasError || record.isError === true || record.ok === false || /^(?:FAILED|FAILURE|ERROR)$/.test(status)) {
    return mem0ProviderFailureReason(hasError ? error : record);
  }
  return undefined;
}

/** Error indicators dominate success data. Only protocol envelopes, never hit metadata, are inspected. */
export function normalizeMem0ProviderResponse(payload: unknown, httpStatus?: number): unknown {
  let value = payload;
  let failure: Mem0ProviderFailureReason | undefined;
  for (let depth = 0; depth < 5; depth += 1) {
    const record = mem0Object(value);
    if (!record) break;
    const localFailure = mem0EnvelopeFailure(record);
    // A useful inner cause (e.g. quota) refines an outer isError:true without hiding either error.
    if (localFailure && (!failure || failure === "provider-error")) failure = localFailure;
    if (record.structuredContent !== undefined) {
      if (depth === 4) throw new Mem0ProviderError("malformed-response");
      value = record.structuredContent;
      continue;
    }
    // Event endpoints also return {event:{status, results}}. Do not combine conflicting envelopes.
    const event = mem0Object(record.event);
    if (event) {
      const eventFailure = mem0EnvelopeFailure(event);
      if (eventFailure && (!failure || failure === "provider-error")) failure = eventFailure;
      if (!failure && typeof record.status === "string" && typeof event.status === "string"
        && record.status.trim().toUpperCase() !== event.status.trim().toUpperCase()) failure = "malformed-response";
      if (record.status === undefined) value = event;
    }
    break;
  }
  const httpFailure = httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 300);
  // An error envelope that names no known cause ({"error":"unauthorized"}) must not hide the
  // status it arrived with: a refused credential or a throttle would read as a generic outage.
  if (failure && !(failure === "provider-error" && httpFailure)) throw new Mem0ProviderError(failure);
  if (httpFailure) {
    const bodyReason = mem0ProviderFailureReason(value);
    throw new Mem0ProviderError(bodyReason === "provider-error" ? mem0ProviderFailureReason(`HTTP ${httpStatus}`) : bodyReason);
  }
  return value;
}

/** A JSON-only, bounded predicate tree. Unsupported fields fail before dispatch, never get dropped. */
export function governedMem0SearchFilters(
  entityFilters: Record<string, unknown>, filters?: unknown
): Record<string, unknown> {
  if (filters === undefined) return { ...entityFilters };
  const invalid = () => new Mem0ProviderError("invalid-filters", "not-sent", undefined, "local");
  let nodes = 0;
  const seen = new Set<object>();
  const copyJson = (value: unknown, depth: number): unknown => {
    if (++nodes > 256 || depth > 8) throw invalid();
    if (value === null || typeof value === "boolean" || typeof value === "string") {
      if (typeof value === "string" && value.length > 4096) throw invalid();
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (!value || typeof value !== "object" || seen.has(value)) throw invalid();
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => copyJson(item, depth + 1));
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw invalid();
      const result: Record<string, unknown> = {};
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
        if (!descriptor.enumerable) continue;
        if (!Object.hasOwn(descriptor, "value") || ["__proto__", "constructor", "prototype"].includes(key)) throw invalid();
        result[key] = copyJson(descriptor.value, depth + 1);
      }
      return result;
    } finally { seen.delete(value); }
  };
  const validate = (value: unknown, depth = 0): Record<string, unknown> => {
    if (++nodes > 256 || depth > 8) throw invalid();
    const record = mem0Object(value);
    if (!record || seen.has(record)) throw invalid();
    if (Object.getPrototypeOf(record) !== Object.prototype && Object.getPrototypeOf(record) !== null) throw invalid();
    seen.add(record);
    try {
      const result: Record<string, unknown> = {};
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(record))) {
        if (!descriptor.enumerable) continue;
        if (!Object.hasOwn(descriptor, "value")) throw invalid();
        const item: unknown = descriptor.value;
        if (["user_id", "agent_id", "app_id"].includes(key)) {
          if (typeof item !== "string" || !item.trim() || item.length > 512) throw invalid();
          result[key] = item;
        } else if (key === "metadata") {
          if (!mem0Object(item)) throw invalid();
          result[key] = copyJson(item, depth + 1);
        } else if (key === "AND" || key === "OR") {
          if (!Array.isArray(item) || item.length === 0 || item.length > 32) throw invalid();
          result[key] = item.map((child) => validate(child, depth + 1));
        } else {
          throw invalid();
        }
      }
      return result;
    } finally { seen.delete(record); }
  };
  const narrowed = validate(filters);
  return Object.keys(narrowed).length ? { AND: [{ ...entityFilters }, narrowed] } : { ...entityFilters };
}

const MEM0_EVENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface Mem0ContractAdapter extends Mem0ProviderAdapter {
  addAndAwaitAcknowledgement(input: {
    request: Mem0ProviderRequest; credential: string; timeoutMs?: number; signal?: AbortSignal;
  }): Promise<Mem0ProviderAcknowledgement>;
}

/**
 * The governed host binding around the existing add/event protocol. A single add, bounded total
 * wait (including an abort-ignoring transport), no retries of writes. Pending delivery is NOT storage.
 * Hosts own requestJson and receive the cancellation signal. The low-level protocol stays reusable.
 */
export function createMem0ProviderContractAdapter(host: {
  requestJson(request: Mem0ProviderRequest, credential: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  now?: () => number;
  delay?: (milliseconds: number) => Promise<void>;
}): Mem0ContractAdapter {
  return {
    async addAndAwaitAcknowledgement(input) {
      const budget = input.timeoutMs ?? 5_000;
      if (!Number.isFinite(budget) || budget < 1 || budget > 2_147_483_647) {
        throw new RangeError("Mem0 timeoutMs must be a finite positive timer duration.");
      }
      if (input.signal?.aborted) throw new Mem0ProviderError("cancelled", "not-sent");
      const controller = new AbortController();
      let delivery: Mem0ProviderDelivery = "not-sent";
      let eventId: string | undefined;
      let rejectStopped: (error: Mem0ProviderError) => void = () => {};
      const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
      const stop = (reason: "cancelled" | "timeout") => {
        if (controller.signal.aborted) return;
        const error = new Mem0ProviderError(reason, delivery, eventId);
        controller.abort(error);
        rejectStopped(error);
      };
      const cancel = () => stop("cancelled");
      input.signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(() => stop("timeout"), budget);
      const check = () => {
        if (controller.signal.aborted) throw controller.signal.reason;
      };
      try {
        const adapter = createMem0ProviderProtocolAdapter({
          now: host.now,
          delay: async (milliseconds) => {
            check();
            await Promise.race([
              host.delay ? host.delay(milliseconds) : new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
              stopped
            ]);
            check();
          },
          requestJson: async (request, credential, timeoutMs) => {
            check();
            if (request.method === "POST") delivery = "unknown";
            const raw = await Promise.race([host.requestJson(request, credential, timeoutMs, controller.signal), stopped]);
            check();
            const payload = normalizeMem0ProviderResponse(raw);
            if (request.method === "POST") {
              try { eventId = parseMem0AddEventId(payload); }
              catch { throw new Mem0ProviderError("malformed-response"); }
              // The id is provider-controlled and lands in failed-receipt metadata an agent reads, so
              // accept only an opaque token (mem0 issues UUIDs), never free text.
              if (!MEM0_EVENT_ID_PATTERN.test(eventId) || (credential.length > 0 && eventId.includes(credential))) {
                eventId = undefined;
                throw new Mem0ProviderError("malformed-response");
              }
              delivery = "accepted";
            } else if (!mem0Object(payload)) {
              // A non-object event body is a protocol violation, not an unclassified provider
              // failure: parseMem0ProviderEvent would throw a generic Error the classifier files
              // as provider-error. Label it before it gets there.
              throw new Mem0ProviderError("malformed-response");
            }
            return payload;
          }
        });
        return await Promise.race([adapter.addAndAwaitAcknowledgement(input), stopped]);
      } catch (error) {
        throw new Mem0ProviderError(mem0ProviderFailureReason(error), delivery, eventId);
      } finally {
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", cancel);
        // Stop any remaining host IO, without declaring cancellation after a successful acknowledgement.
        controller.abort();
      }
    }
  };
}
