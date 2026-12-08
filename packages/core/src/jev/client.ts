import { resolveVaultCredentialReference, type SecretReadableStore } from "../secrets.js";
import type { UUID } from "../types.js";
import { canonicalJson } from "./canonical.js";
import type { PreparedJevRequest } from "./privacy.js";
import { JevFailure, JEV_CREDENTIAL_REF, JEV_MAX_CONCURRENT, JEV_MAX_REQUEST_BYTES, JEV_MAX_RESPONSE_BYTES, JEV_MODEL_ID, JEV_TIMEOUT_MS, validateJevResponse, type JevResult } from "./protocol.js";

/**
 * The one admitted endpoint (ADR jev-typed-scorer.v1; outbound-HTTP allowlist in
 * test/no-model-sdk.test.ts). No URL or model environment override exists.
 */
const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
/**
 * Where the key is held: the workspace-secret custody `{{vault:NAME}}` references resolve against.
 * There is no second credential path: the client resolves `JEV_CREDENTIAL_REF` through
 * `resolveVaultCredentialReference` (secrets.ts), the same seam and fail-closed rule the external
 * tool boundary uses, inside the request deadline and never at construction.
 */
export interface JevCredentialSource {
  readonly store: SecretReadableStore;
  readonly workspaceId: UUID;
}
export interface JevClientHost {
  readonly fetch: typeof globalThis.fetch;
  readonly confirmConsent: (signal: AbortSignal) => Promise<boolean>;
  readonly credentials: JevCredentialSource;
}
export interface JevClient {
  evaluate(request: PreparedJevRequest): Promise<JevResult>;
}

/** Retry-After is an advisory cooldown for FUTURE calls, not a hidden retry of this draw. */
export function retryAfterMilliseconds(value: string | null, now: number): number {
  if (!value) return 1_000;
  const seconds = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) * 1_000 : Date.parse(value) - now;
  return Number.isFinite(seconds) ? Math.min(3_600_000, Math.max(1_000, Math.ceil(seconds))) : 1_000;
}

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > JEV_MAX_RESPONSE_BYTES)) {
    await response.body?.cancel().catch(() => undefined);
    throw new JevFailure("malformed-answer");
  }
  if (!response.body) throw new JevFailure("malformed-answer");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      if (signal.aborted) throw new JevFailure("timeout");
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > JEV_MAX_RESPONSE_BYTES) throw new JevFailure("malformed-answer");
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof JevFailure) throw error;
    throw new JevFailure(signal.aborted ? "timeout" : "malformed-answer");
  } finally {
    // Do not let an uncooperative stream's cancel promise extend the caller's deadline.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Shared per-process protection across short-lived HTTP handlers and all workspace clients. */
export class JevRequestBudget {
  private active = 0;
  private cooldownUntil = 0;
  acquire(): () => void {
    if (Date.now() < this.cooldownUntil) throw new JevFailure("rate-limited", this.cooldownUntil - Date.now());
    if (this.active >= JEV_MAX_CONCURRENT) throw new JevFailure("capacity");
    this.active += 1;
    return () => { this.active -= 1; };
  }
  coolDown(milliseconds: number): void { this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + milliseconds); }
}
const sharedBudget = new JevRequestBudget();

/**
 * Internal constructor for the master-gated runner. Its endpoint is the one model-inference host
 * core may name, admitted for this module only by the outbound-HTTP guard in no-model-sdk.test.ts
 * (named exception JEV_TYPED_SCORER, ADR jev-typed-scorer.v1).
 */
export function createJevClient(host: JevClientHost, budget: JevRequestBudget = sharedBudget): JevClient {
  return {
    async evaluate(request) {
      if (request.wire.model !== JEV_MODEL_ID) throw new JevFailure("invalid-request");
      const body = canonicalJson(request.wire);
      if (Buffer.byteLength(body, "utf8") > JEV_MAX_REQUEST_BYTES) throw new JevFailure("invalid-request");
      const release = budget.acquire();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new JevFailure("timeout"));
        }, JEV_TIMEOUT_MS);
      });
      const confirm = async () => {
        try { return await host.confirmConsent(controller.signal); }
        catch { throw new JevFailure("consent-unavailable"); }
      };
      const operation = (async () => {
        if (!await confirm()) throw new JevFailure("consent-unavailable");
        if (controller.signal.aborted) throw new JevFailure("timeout");
        let key: string | undefined;
        try {
          const source = host.credentials;
          const resolved = resolveVaultCredentialReference(source.store, { workspaceId: source.workspaceId, reference: JEV_CREDENTIAL_REF });
          // An unresolved reference aborts the call, exactly as at the external tool boundary.
          key = resolved.ok ? resolved.value : undefined;
        } catch { throw new JevFailure("credentials-unavailable"); }
        if (controller.signal.aborted) throw new JevFailure("timeout");
        if (!key || key.length > 4_096 || /[\s\r\n{}]/.test(key)) throw new JevFailure("credentials-unavailable");
        if (!await confirm()) throw new JevFailure("consent-unavailable");
        if (controller.signal.aborted) throw new JevFailure("timeout");
        let response: Response;
        try {
          response = await host.fetch(JEV_ENDPOINT, {
            method: "POST", redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body, signal: controller.signal
          });
        } catch { throw new JevFailure(controller.signal.aborted ? "timeout" : "transport-error"); }
        finally { key = undefined; }
        if (controller.signal.aborted) { void response.body?.cancel().catch(() => undefined); throw new JevFailure("timeout"); }
        if (response.status === 429 || response.status === 529) {
          const retryAfterMs = retryAfterMilliseconds(response.headers.get("retry-after"), Date.now());
          budget.coolDown(retryAfterMs);
          void response.body?.cancel().catch(() => undefined);
          throw new JevFailure(response.status === 429 ? "rate-limited" : "overloaded", retryAfterMs);
        }
        if (!response.ok || response.redirected) {
          void response.body?.cancel().catch(() => undefined);
          throw new JevFailure("http-error");
        }
        return validateJevResponse(await readBoundedJson(response, controller.signal), request.wire.questions);
      })();
      // Retain the capacity slot until the underlying operation settles, even after timeout.
      // Otherwise a transport ignoring abort could start unbounded abandoned requests.
      void operation.finally(release).catch(() => undefined);
      try { return await Promise.race([operation, deadline]); }
      finally { if (timer !== undefined) clearTimeout(timer); }
    }
  };
}
