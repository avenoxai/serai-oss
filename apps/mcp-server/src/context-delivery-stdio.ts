import { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { benchTraceCaptureEnabled } from "@serai/core";

type ResultWritten = (serializedResult: string) => Promise<void>;

// Trace/source state stays weakly keyed by the application result. The SDK's tools/call
// validator clones that object, so a bounded per-connection request bridge carries ONLY a
// WeakRef across validation. No raw payload, scope or source data enters that bridge.
const pendingResults = new WeakMap<object, ResultWritten | null>();
interface PendingRequest { ambiguous: boolean; claimed: boolean; result?: WeakRef<object> }
interface RequestBridge { disabled: boolean; requests: Map<RequestId, PendingRequest> }
const requestBridges = new WeakMap<Transport, RequestBridge>();
const MAX_PENDING_REQUESTS = 128;
const MAX_REQUEST_ID_CHARS = 128;

function bridgeFor(transport: Transport): RequestBridge {
  let bridge = requestBridges.get(transport);
  if (!bridge) { bridge = { disabled: false, requests: new Map() }; requestBridges.set(transport, bridge); }
  return bridge;
}

function validRequestId(requestId: RequestId): boolean {
  return typeof requestId === "string" ? requestId.length <= MAX_REQUEST_ID_CHARS : Number.isFinite(requestId);
}

function reserveRequest(bridge: RequestBridge, requestId: RequestId, claim: boolean): PendingRequest | undefined {
  if (bridge.disabled) return undefined;
  let pending = bridge.requests.get(requestId);
  if (pending) {
    if (claim && !pending.claimed) pending.claimed = true;
    else pending.ambiguous = true;
  } else {
    if (bridge.requests.size >= MAX_PENDING_REQUESTS) {
      // Do not evict an in-flight id and later associate its old response with a new one.
      // Overflow disables this connection's capture, without changing tools or output.
      bridge.disabled = true;
      bridge.requests.clear();
      return undefined;
    }
    pending = { ambiguous: false, claimed: claim };
    bridge.requests.set(requestId, pending);
  }
  return pending;
}

export function deferMcpContextDelivery(result: unknown, written: ResultWritten): void {
  if (result !== null && typeof result === "object") {
    // Reusing the same object for separate handler invocations makes its attribution
    // ambiguous. Prefer an uncaptured emission to silently swapping its scope/source.
    pendingResults.set(result, pendingResults.has(result) ? null : written);
  }
}

export async function withMcpContextDeliveryRequest<T>(
  transport: Transport | undefined,
  requestId: RequestId,
  dispatch: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  if (!transport || signal?.aborted || !benchTraceCaptureEnabled() || !validRequestId(requestId)) return dispatch();
  const bridge = bridgeFor(transport);
  const pending = reserveRequest(bridge, requestId, true);
  if (!pending) return dispatch();
  const result = await dispatch();
  if (!signal?.aborted && !pending.ambiguous && bridge.requests.get(requestId) === pending &&
    result !== null && typeof result === "object" && pendingResults.get(result)) pending.result = new WeakRef(result);
  return result;
}

/** Slice the exact result value from SDK-serialized JSON, without reparsing a large payload. */
export function serializedResult(wire: string): string | undefined {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let start = -1;
  for (let index = 0; index < wire.length; index++) {
    const char = wire[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (depth === 1 && start === -1 && wire.startsWith('"result"', index)) {
      let cursor = index + 8;
      while (
        cursor < wire.length &&
        (wire[cursor] === " " || wire[cursor] === "\t" || wire[cursor] === "\r" || wire[cursor] === "\n")
      ) {
        cursor++;
      }
      if (wire[cursor] === ":") {
        cursor++;
        while (
          cursor < wire.length &&
          (wire[cursor] === " " || wire[cursor] === "\t" || wire[cursor] === "\r" || wire[cursor] === "\n")
        ) {
          cursor++;
        }
        start = cursor;
        index = cursor - 1;
        continue;
      }
    }
    if (start !== -1 && depth === 1 && (char === "," || char === "}")) {
      const sliced = wire.slice(start, index).trim();
      return sliced.length > 0 ? sliced : undefined;
    }
    if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
  }
  return undefined;
}

/**
 * Keep the SDK's framing and input implementation; strengthen only output acknowledgement.
 * SDK send() resolves when write() returns true, before an asynchronous write error is known.
 * Here a result is observed only after its actual write callback succeeds and backpressure
 * clears. This is local writer completion, never proof of a host/model receiving the result.
 */
export class ContextDeliveryStdioTransport extends StdioServerTransport {
  private readonly output: Writable;
  private readonly writes = new Set<(error: Error) => void>();
  private submittedCallbacks = 0;
  private detachErrorListener?: ReturnType<typeof setImmediate>;
  private closed = false;
  private outputFailure?: Error;

  constructor(stdin: Readable = process.stdin, stdout: Writable = process.stdout) {
    super(stdin, stdout);
    this.output = stdout;
    stdout.on("error", this.onOutputError);
    stdout.on("close", this.onOutputClose);
  }

  private readonly onOutputError = (error: Error) => {
    this.outputFailure = error;
    for (const reject of [...this.writes]) reject(error);
    this.onerror?.(error);
  };

  private readonly onOutputClose = () => {
    void this.close();
  };

  private detachOutputErrorWhenIdle(): void {
    if (!this.closed || this.submittedCallbacks !== 0 || this.detachErrorListener) return;
    // Node emits a failed write's error after invoking its callback. Closing rejects
    // send() immediately, but submitted callbacks still need this listener through
    // that error event; a late callback must neither crash nor confirm delivery.
    this.detachErrorListener = setImmediate(() => {
      this.detachErrorListener = undefined;
      if (this.closed && this.submittedCallbacks === 0) this.output.off("error", this.onOutputError);
    });
    this.detachErrorListener.unref();
  }

  override async start(): Promise<void> {
    const receive = this.onmessage;
    this.onmessage = message => {
      if ("method" in message && "id" in message && benchTraceCaptureEnabled() && validRequestId(message.id)) {
        // Reserve all RPC methods before asynchronous dispatch. A ping or invalid tool
        // call using an active tool id must not inherit that tool's source observation.
        reserveRequest(bridgeFor(this), message.id, false);
      }
      if ("method" in message && message.method === "notifications/cancelled") {
        const id = message.params?.requestId;
        const bridge = requestBridges.get(this);
        // A duplicated id may name more than one SDK handler; one cancellation does
        // not prove every response was dropped, so its quarantine must remain intact.
        if ((typeof id === "string" || typeof id === "number") && !bridge?.requests.get(id)?.ambiguous) bridge?.requests.delete(id);
      }
      receive?.(message);
    };
    await super.start();
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const reject of [...this.writes]) reject(new Error("MCP stdout closed before write completion."));
    this.output.off("close", this.onOutputClose);
    const bridge = requestBridges.get(this);
    if (bridge) { bridge.disabled = true; bridge.requests.clear(); }
    requestBridges.delete(this);
    this.detachOutputErrorWhenIdle();
    await super.close();
  }

  override async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed || this.outputFailure) throw this.outputFailure ?? new Error("MCP stdout transport is closed.");
    const bridge = requestBridges.get(this);
    // Server-originated requests use an independent id namespace from client requests.
    const requestId = !("method" in message) && "id" in message ? message.id : undefined;
    const pending = requestId === undefined ? undefined : bridge?.requests.get(requestId);
    const result = requestId !== undefined && "result" in message && message.result !== null && typeof message.result === "object"
      ? message.result : undefined;
    const original = pending?.result?.deref();
    const direct = result ? pendingResults.get(result) : undefined;
    const observe = result && !bridge?.disabled && !pending?.ambiguous
      ? direct === undefined ? original ? pendingResults.get(original) : undefined : direct : undefined;
    let wire: string;
    try { wire = serializeMessage(message); }
    catch (error) { if (requestId !== undefined && pending && !pending.ambiguous) bridge?.requests.delete(requestId); throw error; }
    // Do not reread the mutable object after the writer runs. This projection is cut from
    // the very bytes accepted by stdout, including JSON escaping and any serializer changes.
    const resultWire = observe ? serializedResult(wire) : undefined;
    try { await new Promise<void>((resolve, reject) => {
      let callbackDone = false;
      let drained = false;
      let writeReturned = false;
      let settled = false;
      let submissionFinished = false;
      const finishSubmission = () => {
        if (submissionFinished) return;
        submissionFinished = true;
        this.submittedCallbacks--;
        this.detachOutputErrorWhenIdle();
      };
      const cleanup = () => { this.writes.delete(fail); this.output.off("drain", onDrain); };
      const fail = (error: Error) => { if (!settled) { settled = true; cleanup(); reject(error); } };
      const finish = () => {
        if (!settled && callbackDone && drained && writeReturned) { settled = true; cleanup(); resolve(); }
      };
      const onDrain = () => { drained = true; finish(); };
      this.writes.add(fail);
      this.output.on("drain", onDrain);
      this.submittedCallbacks++;
      try {
        drained = this.output.write(wire, error => {
          finishSubmission();
          if (error) { fail(error); return; }
          callbackDone = true;
          finish();
        }) || drained;
        writeReturned = true;
        finish();
      } catch (error) {
        finishSubmission();
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
      // The SDK may accept the next request as soon as these bytes are written. Release
      // its id before optional persistence, so telemetry does not extend its lifetime.
      if (requestId !== undefined && pending && !pending.ambiguous && bridge?.requests.get(requestId) === pending) bridge.requests.delete(requestId);
      if (observe && resultWire !== undefined && !bridge?.disabled && !pending?.ambiguous) {
        try {
          void observe(resultWire).catch(() => { /* Telemetry cannot turn a completed write into a tool error. */ });
        } catch { /* A synchronous observer failure is also outside the write contract. */ }
      }
    } finally {
      // Ambiguous ids stay quarantined for the connection's lifetime. A later response
      // with a reused id must never inherit a different request's source observation.
      if (requestId !== undefined && pending && !pending.ambiguous && bridge?.requests.get(requestId) === pending) bridge.requests.delete(requestId);
    }
  }
}
