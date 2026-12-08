import { writeSync } from "node:fs";
import type { Writable } from "node:stream";
import {
  benchTraceCaptureEnabled,
  buildContextOutputDraft,
  captureContextDelivery,
  contextDeliverySource,
  createBufferingBenchTraceCollector,
  type AgentSurface,
  type HarnessHookOutput,
  type HookExecutionContext,
  type HubStore
} from "@serai/core/hook";

/** A successful synchronous write can still be partial; advance by UTF-8 bytes, not characters. */
export function writeContextStdoutSync(
  serialized: string,
  fd = 1,
  write: (fd: number, buffer: Buffer, offset: number, length: number) => number = writeSync
): void {
  const bytes = Buffer.from(serialized, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const remaining = bytes.length - offset;
    const written = write(fd, bytes, offset, remaining);
    if (!Number.isInteger(written) || written <= 0 || written > remaining) throw new Error("Context stdout write made no valid progress.");
    offset += written;
  }
}

/** Preserve exact output bytes, and confirm the real writer before any delivery observation. */
export function writeContextStdout(serialized: string, output: Writable = process.stdout): Promise<void> {
  if (!serialized) return Promise.resolve();
  if (output.destroyed || output.writableEnded || !output.writable) return Promise.reject(new Error("Context stdout is closed."));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let callbackDone = false;
    let submitted = true;
    let writeReturned = false;
    let drained = false;
    let detachErrorListener: ReturnType<typeof setImmediate> | undefined;
    const detachErrorWhenIdle = () => {
      if (!settled || submitted || detachErrorListener) return;
      // Node can emit a write error immediately after its callback. Keep the listener
      // through that event even if close already rejected the pending write.
      detachErrorListener = setImmediate(() => output.off("error", onError));
      detachErrorListener.unref();
    };
    const cleanup = () => {
      output.off("drain", onDrain);
      output.off("close", onClose);
      detachErrorWhenIdle();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const finish = () => {
      if (!settled && callbackDone && drained && writeReturned) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    const onError = (error: Error) => fail(error);
    const onClose = () => fail(new Error("Context stdout closed before write completion."));
    const onDrain = () => { drained = true; finish(); };
    output.on("error", onError);
    output.on("close", onClose);
    output.on("drain", onDrain);
    try {
      drained = output.write(serialized, error => {
        submitted = false;
        if (error) fail(error);
        else { callbackDone = true; finish(); }
        detachErrorWhenIdle();
      }) || drained;
      writeReturned = true;
      finish();
    } catch (error) {
      submitted = false;
      fail(error instanceof Error ? error : new Error(String(error)));
      detachErrorWhenIdle();
    }
  });
}

/** Call after the final redacted stdout was accepted by the application writer. */
export async function recordHarnessContextEmission(
  store: Pick<HubStore, "appendBenchTraces">,
  out: HarnessHookOutput,
  input: {
    command: string;
    surface: AgentSurface;
    workspaceId: string;
    projectId?: string;
    sessionRef?: string;
    serialized: string;
    executionContext?: HookExecutionContext;
  }
): Promise<void> {
  if (!benchTraceCaptureEnabled() || !input.serialized) return;
  try {
    const collector = createBufferingBenchTraceCollector({
      codeVersion: process.env.SERAI_COMMIT ?? "dev",
      tuningProvenance: input.executionContext?.tuning.kind === "resolved"
        ? { kind: "consumed", tuningVersion: input.executionContext.tuning.value.tuningVersion }
        : { kind: "not-consumed" },
      sessionRef: input.sessionRef
    });
    const draft = buildContextOutputDraft({
      at: new Date().toISOString(), workspaceId: input.workspaceId, projectId: input.projectId,
      surface: input.surface, sessionRef: input.sessionRef, command: input.command,
      outputKind: input.command === "hook-start" || input.command === "session-start" ? "session-start" : "other-hub-content",
      projection: [{ channel: "hook.stdout", serialized: input.serialized, modelVisible: true }]
    });
    if (draft.payload.kind === "context.output") draft.payload.delivery = captureContextDelivery({
      source: contextDeliverySource(out), serialized: input.serialized, transport: "hook.stdout"
    });
    collector.emit(draft);
    await store.appendBenchTraces(collector.drain());
  } catch {
    // Trace storage/measurement cannot change a lifecycle decision already handed to the host.
    // Missing rows remain unavailable evidence; there is no fabricated successful capture.
  }
}
