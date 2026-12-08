import type { Mem0ProviderRequest } from "@serai/core";
import { Mem0ProviderError, mem0ProviderFailureReason, normalizeMem0ProviderResponse, parseMem0SearchHits, type Mem0SearchHit } from "@serai/core/hook";

// The pure mem0 host helpers (credential resolution + response parsing) moved to @serai/core
// (packages/core/src/mem0-host.ts, ctx-audit-v1 P2) so every surface shares one copy. This module
// re-exports them for the CLI's existing import sites (harness-hook-core, sync-daemon, index) and
// keeps the ONE host-owned piece that must not live in passive core: the network fetch.
export { resolveMem0HostCredential, parseMem0SearchHits } from "@serai/core/hook";

/** Host-owned HTTP with a deadline covering headers AND JSON body, and no write retries. */
export async function requestMem0Json(
  request: Mem0ProviderRequest, credential: string, timeoutMs: number, signal?: AbortSignal
): Promise<unknown> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Mem0 timeoutMs must be a finite positive timer duration.");
  }
  if (signal?.aborted) throw new Mem0ProviderError(signal.reason instanceof Mem0ProviderError && signal.reason.reason === "timeout" ? "timeout" : "cancelled", "not-sent");
  const controller = new AbortController();
  let rejectStopped: (error: Mem0ProviderError) => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => { rejectStopped = reject; });
  const stop = (reason: "timeout" | "cancelled") => {
    if (controller.signal.aborted) return;
    const error = new Mem0ProviderError(reason);
    controller.abort(error);
    rejectStopped(error);
  };
  const cancel = () => stop(signal?.reason instanceof Mem0ProviderError && signal.reason.reason === "timeout" ? "timeout" : "cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => stop("timeout"), timeoutMs);
  try {
    const operation = async () => {
      const response = await fetch(request.url, {
        method: request.method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          authorization: `Token ${credential}`,
          "x-api-key": credential
        },
        ...(request.method === "POST" ? { body: JSON.stringify(request.body ?? {}) } : {})
      });
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        const bodyFailure = mem0ProviderFailureReason(error);
        if (bodyFailure === "cancelled" || bodyFailure === "timeout") throw new Mem0ProviderError(bodyFailure);
        if (response.ok) throw new Mem0ProviderError("malformed-response");
        // A non-JSON HTTP failure still carries its status, never its raw response body.
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      return normalizeMem0ProviderResponse(payload, response.status);
    };
    return await Promise.race([operation(), stopped]);
  } catch (error) {
    throw new Mem0ProviderError(mem0ProviderFailureReason(error));
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
    controller.abort();
  }
}

export async function fetchMem0SearchHits(input: {
  url: string;
  body?: Record<string, unknown>;
  credential: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Mem0SearchHit[]> {
  return parseMem0SearchHits(await requestMem0Json(
    { method: "POST", url: input.url, body: input.body }, input.credential, input.timeoutMs ?? 1500, input.signal
  ));
}
