import {
  createMem0ProviderContractAdapter, Mem0ProviderError, mem0ProviderFailureReason,
  normalizeMem0ProviderResponse, type Mem0ContractAdapter, type Mem0ProviderRequest
} from "@serai/core";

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

export function createMem0ProviderAdapter(): Mem0ContractAdapter {
  return createMem0ProviderContractAdapter({ requestJson: requestMem0Json });
}
