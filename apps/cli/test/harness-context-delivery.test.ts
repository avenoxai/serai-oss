import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import {
  buildContextBundle,
  contextDeliverySource,
  copyContextDeliverySource,
  createDemoDataset,
  InMemoryHubStore,
  redactAgentVisibleText,
  renderHarnessContext
} from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHarnessContextInjectionResult } from "../src/harness-hook.js";
import { recordHarnessContextEmission, writeContextStdout, writeContextStdoutSync } from "../src/harness-context-delivery.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

function context() {
  const dataset = createDemoDataset();
  const seed = dataset.memories[0]!;
  dataset.memories = Array.from({ length: 4 }, (_, index) => ({
    ...seed, id: `delivery_memory_${index}`, workspaceId: scope.workspaceId,
    projectId: scope.projectId, namespace: "delivery", subject: "delivery_unique_keyword",
    content: `delivery_unique_keyword evidence ${index}; ${"bounded body ".repeat(20)}`
  }));
  return buildContextBundle(dataset, { ...scope, task: "delivery_unique_keyword", budget: "high", limit: 50 });
}

afterEach(() => vi.unstubAllEnvs());

describe("native hook delivery at the final stdout boundary", () => {
  it("captures the rendered payload after final appends and sanitization, including repeated injection cost", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const bundle = context();
    const render = buildHarnessContextInjectionResult(bundle, { injectionTokenCap: 10_000, advertisementMode: "off" });
    expect(render.evidenceDelivery.deliveredCount).toBeGreaterThan(0);
    const out = copyContextDeliverySource(render, renderHarnessContext("SessionStart", `${render.text}\n\nFinal housekeeping Ω`, "codex"));
    const serialized = redactAgentVisibleText(out.stdout);
    const chunks: Buffer[] = [];
    const writer = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const store = new InMemoryHubStore(createDemoDataset());
    const emissions: string[] = [];
    for (let repeat = 0; repeat < 2; repeat++) {
      chunks.length = 0;
      await writeContextStdout(serialized, writer);
      const actuallyWritten = Buffer.concat(chunks).toString("utf8");
      emissions.push(actuallyWritten);
      await recordHarnessContextEmission(store, out, {
        command: "hook-start", ...scope, sessionRef: "delivery_test_session", serialized: actuallyWritten
      });
    }
    writer.end();
    const actuallyWritten = emissions[0]!;
    expect(emissions[1]).toBe(actuallyWritten);
    const traces = await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    expect(traces).toHaveLength(2);
    const captures = traces.map(trace => trace.payload.kind === "context.output" ? trace.payload.delivery : undefined);
    expect(captures[0]?.payload.sha256).toBe(createHash("sha256").update(actuallyWritten).digest("hex"));
    expect(captures[0]?.payload.utf8Bytes).toBe(Buffer.byteLength(actuallyWritten));
    expect(captures[0]?.emitted.count).toBe(render.evidenceDelivery.deliveredCount);
    expect(captures[0]?.emitted.entries.every(entry => entry.contentTruncated)).toBe(true);
    expect(captures[0]?.emitted.entries.every(entry => !entry.citationPresent)).toBe(true);
    expect(captures[0]?.payload.sha256).toBe(captures[1]?.payload.sha256);
    expect(captures[0]?.observationId).not.toBe(captures[1]?.observationId);
    expect(captures[0]?.coverage.remoteReceipt).toBe("UNKNOWN");
  });

  it("records real injection-budget drops while leaving the recovery pointer outside evidence", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const bundle = context();
    const render = buildHarnessContextInjectionResult(bundle, { injectionTokenCap: 1, advertisementMode: "off" });
    expect(render.droppedSections).toContain("memories");
    const out = copyContextDeliverySource(render, renderHarnessContext("SessionStart", render.text, "codex"));
    const store = new InMemoryHubStore(createDemoDataset());
    const serialized = redactAgentVisibleText(out.stdout);
    const writer = new Writable({ write(_chunk, _encoding, done) { done(); } });
    await writeContextStdout(serialized, writer);
    writer.end();
    await recordHarnessContextEmission(store, out, { command: "hook-start", ...scope, serialized });
    const [trace] = await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    if (trace?.payload.kind !== "context.output") throw new Error("Expected final output trace");
    expect(trace.payload.delivery?.compiled.count).toBeGreaterThan(0);
    expect(trace.payload.delivery?.emitted.count).toBe(0);
    expect(trace.payload.delivery?.postCompileDropped.count).toBe(trace.payload.delivery?.compiled.count);
  });

  it("leaves capture off unless the existing bench trace switch is positively enabled", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "0");
    const bundle = context();
    const options = { injectionTokenCap: 1, advertisementMode: "off" as const };
    const off = buildHarnessContextInjectionResult(bundle, options);
    expect(contextDeliverySource(off)).toBeUndefined();
    const store = new InMemoryHubStore(createDemoDataset());
    await recordHarnessContextEmission(store, { stdout: off.text, exitCode: 0 }, {
      command: "hook-start", ...scope,
      get serialized(): string { throw new Error("disabled capture must not read output"); }
    });
    expect(await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    const chunks: Buffer[] = [];
    const writer = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    await writeContextStdout(`${off.text}\n`, writer);
    writer.end();
    expect(Buffer.concat(chunks).toString("utf8")).toBe(`${off.text}\n`);
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const on = buildHarnessContextInjectionResult(bundle, options);
    expect(on.text).toBe(off.text);
    expect(contextDeliverySource(on)).toBeDefined();
  });

  it("waits for delayed writer completion before recording the exact rendered bytes", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const out = renderHarnessContext("SessionStart", "Delayed context Ω 😀", "codex");
    const serialized = redactAgentVisibleText(out.stdout);
    const store = new InMemoryHubStore(createDemoDataset());
    let completeWrite!: () => void;
    const chunks: Buffer[] = [];
    const writer = new Writable({ highWaterMark: 1_048_576, write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      completeWrite = done;
    } });
    const emitted = (async () => {
      await writeContextStdout(serialized, writer);
      await recordHarnessContextEmission(store, out, { command: "hook-start", ...scope, serialized });
    })();
    expect(Buffer.concat(chunks).toString("utf8")).toBe(serialized);
    expect(await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    completeWrite();
    await emitted;
    writer.end();
    const [trace] = await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    if (trace?.payload.kind !== "context.output") throw new Error("Expected completed-write trace");
    expect(trace.payload.delivery?.payload.sha256).toBe(createHash("sha256").update(serialized).digest("hex"));
  });

  it("does not record delivery when an asynchronous write fails after accepting the string", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const out = renderHarnessContext("SessionStart", "Failed context Ω", "codex");
    const serialized = redactAgentVisibleText(out.stdout);
    const store = new InMemoryHubStore(createDemoDataset());
    const writer = new Writable({ highWaterMark: 1_048_576, write(_chunk, _encoding, done) {
      setImmediate(() => done(new Error("fixture asynchronous stdout failure")));
    } });
    await expect((async () => {
      await writeContextStdout(serialized, writer);
      await recordHarnessContextEmission(store, out, { command: "hook-start", ...scope, serialized });
    })()).rejects.toThrow("fixture asynchronous stdout failure");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it.each([false, true])("does not record a prematurely closed write, including a late callback error: %s", async lateError => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const out = renderHarnessContext("SessionStart", "Incomplete context Ω", "codex");
    const serialized = redactAgentVisibleText(out.stdout);
    const store = new InMemoryHubStore(createDemoDataset());
    let completeWrite!: (error?: Error | null) => void;
    const writer = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) { completeWrite = done; } });
    const emitted = (async () => {
      await writeContextStdout(serialized, writer);
      await recordHarnessContextEmission(store, out, { command: "hook-start", ...scope, serialized });
    })();
    const rejected = expect(emitted).rejects.toThrow("closed before write completion");
    writer.destroy();
    await rejected;
    completeWrite(lateError ? new Error("fixture late stdout error") : undefined);
    // No test error listener masks a late error from the already-submitted write.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("finishes partial synchronous writes by byte offset without corrupting UTF-8", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const out = renderHarnessContext("SessionStart", "Partial Ω 😀 context", "codex");
    const serialized = redactAgentVisibleText(out.stdout);
    const store = new InMemoryHubStore(createDemoDataset());
    const dir = mkdtempSync(join(tmpdir(), "serai-context-writer-"));
    const path = join(dir, "stdout");
    const fd = openSync(path, "w");
    try {
      // Force byte-sized returns at the fs adapter while retaining a real file sink.
      writeContextStdoutSync(serialized, fd, (handle, buffer, offset, length) => writeSync(handle, buffer, offset, Math.min(1, length)));
      expect(readFileSync(path)).toEqual(Buffer.from(serialized, "utf8"));
      await recordHarnessContextEmission(store, out, { command: "hook-start", ...scope, serialized });
      const [trace] = await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
      if (trace?.payload.kind !== "context.output") throw new Error("Expected completed-write trace");
      expect(trace.payload.delivery?.payload.utf8Bytes).toBe(Buffer.byteLength(serialized, "utf8"));
    } finally { closeSync(fd); rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(["zero-progress", "error"] as const)("does not record a partial synchronous write that stops with %s", async failure => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const out = renderHarnessContext("SessionStart", "Partial failure Ω", "codex");
    const serialized = redactAgentVisibleText(out.stdout);
    const store = new InMemoryHubStore(createDemoDataset());
    const dir = mkdtempSync(join(tmpdir(), "serai-context-writer-"));
    const path = join(dir, "stdout");
    const fd = openSync(path, "w");
    let first = true;
    try {
      await expect((async () => {
        writeContextStdoutSync(serialized, fd, (handle, buffer, offset, length) => {
          if (first) { first = false; return writeSync(handle, buffer, offset, Math.min(2, length)); }
          if (failure === "zero-progress") return 0;
          throw new Error("fixture synchronous stdout failure");
        });
        await recordHarnessContextEmission(store, out, { command: "hook-start", ...scope, serialized });
      })()).rejects.toThrow(failure === "zero-progress" ? "no valid progress" : "fixture synchronous stdout failure");
      expect(readFileSync(path)).toEqual(Buffer.from(serialized, "utf8").subarray(0, 2));
      expect(await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    } finally { closeSync(fd); rmSync(dir, { recursive: true, force: true }); }
  });
});
