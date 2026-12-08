import { createHash } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { measureContextOutput } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function textContent(result: unknown): string {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("expected MCP object response");
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) throw new Error("expected MCP content array");
  const text = content.find((item) =>
    Boolean(item && typeof item === "object" && !Array.isArray(item) && (item as { type?: unknown }).type === "text")
  );
  if (!text || typeof (text as { text?: unknown }).text !== "string") throw new Error("expected MCP text content");
  return (text as { text: string }).text;
}

describe("MCP context.output tracing", () => {
  const writerClosers: Array<() => Promise<void>> = [];

  async function connectWriter(output?: Writable) {
    const { server } = await import("../src/server-context.js");
    const { ContextDeliveryStdioTransport } = await import("../src/context-delivery-stdio.js");
    const stdin = new PassThrough();
    const chunks: string[] = [];
    const stdout = output ?? new Writable({ write(chunk, _encoding, done) { chunks.push(chunk.toString("utf8")); done(); } });
    const transport = new ContextDeliveryStdioTransport(stdin, stdout);
    server.server.registerCapabilities({ tools: { listChanged: true } });
    await server.connect(transport);
    writerClosers.push(async () => { await server.close(); stdin.destroy(); stdout.destroy(); });
    return { stdin, stdout, transport, chunks };
  }

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", "");
  });

  afterEach(async () => {
    for (const close of writerClosers.splice(0)) await close();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("emits one context.output trace for exact allowlisted MCP content text", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const runtimeStore = getRuntimeStore();
    const result = await executeToolEntry(
      "hub_skill_get",
      {
        description: "test skill read",
        inputSchema: {},
        options: {},
        handler: async () => jsonResponse({ found: true, skill: { id: "skill-test", body: "# Test\n\nBody" } })
      },
      { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" }
    );

    const serialized = textContent(result);
    const measured = measureContextOutput(serialized);
    const traces = await runtimeStore.listBenchTraces({ workspaceId: "ws_demo", decisionKind: "context.output" });
    expect(traces).toHaveLength(1);
    const trace = traces[0];
    expect(trace?.projectId).toBe("proj_serai");
    expect(trace?.actorId).toBe("agent_codex");
    expect(trace?.surface).toBe("mcp");
    expect(trace?.payload.kind).toBe("context.output");
    if (trace?.payload.kind !== "context.output") throw new Error("expected context.output payload");
    expect(trace.payload.command).toBe("hub_skill_get");
    expect(trace.payload.outputKind).toBe("skill");
    expect(trace.payload.outputHash).toBe(measured.outputHash);
    expect(trace.payload.outputBytes).toBe(measured.outputBytes);
    expect(trace.payload.estimatedTokens.total).toBe(measured.estimatedTokens.total);
    expect(trace.payload.delivery).toBeUndefined(); // A direct dispatcher return is not a write.
  });

  it("does not emit context.output for non-content MCP tools", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const runtimeStore = getRuntimeStore();
    await executeToolEntry(
      "hub_get_active_mode",
      {
        description: "test mode read",
        inputSchema: {},
        options: {},
        handler: async () => jsonResponse({ activeMode: null })
      },
      { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" }
    );

    await expect(runtimeStore.listBenchTraces({ workspaceId: "ws_demo", decisionKind: "context.output" })).resolves.toEqual([]);
  });

  it("captures every final text/resource channel without treating resource links as delivered bodies", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { transport } = await connectWriter();
    const { attachContextDeliverySource, contextDeliverySourceFromFrame } = await import("@serai/core");
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const selected = ["a", "b", "dropped"].map(id => ({ sourceKind: "memories", sourceId: `multi_${id}`, citationId: `cite_${id}`, content: `body ${id} Ω` }));
    const frame = { retrieval: { items: selected, citations: selected.map(item => ({ id: item.citationId, sourceKind: item.sourceKind, sourceId: item.sourceId })) } };
    const source = contextDeliverySourceFromFrame({ items: selected, contextSnapshotId: "multi_snapshot", contract: { scope } }, frame);
    const result = await executeToolEntry("hub_get_context_frame", {
      description: "multiple context channels", inputSchema: {}, options: {},
      handler: async () => attachContextDeliverySource({
        ...jsonResponse({ frame: { retrieval: { items: [selected[0]], citations: [frame.retrieval.citations[0]] } } }),
        content: [
          ...jsonResponse({ frame: { retrieval: { items: [selected[0]], citations: [frame.retrieval.citations[0]] } } }).content,
          { type: "resource" as const, resource: { uri: "serai://context/multi_snapshot/memories", mimeType: "application/json", text: JSON.stringify({ kind: "section", rel: "memories", section: [{ id: "multi_b", content: "body b Ω" }] }) } },
          { type: "resource_link" as const, uri: "serai://context/multi_snapshot/facts", name: "Facts" }
        ]
      }, source)
    }, scope);
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    await transport.send({ result, jsonrpc: "2.0", id: "multi-channel" });
    await vi.waitFor(async () => expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toHaveLength(1));
    const traces = await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    expect(traces).toHaveLength(1);
    if (traces[0]?.payload.kind !== "context.output") throw new Error("Expected output trace");
    const capture = traces[0].payload.delivery;
    expect(capture?.transport).toBe("mcp.tool-result");
    expect(capture?.payload.sha256).toBe(createHash("sha256").update(JSON.stringify(result)).digest("hex"));
    expect(capture?.channels.map(channel => channel.path)).toEqual(["content[0].text", "content[1].resource.text"]);
    expect(capture?.emitted.entries.map(entry => entry.sourceId)).toEqual(["multi_a", "multi_b"]);
    expect(capture?.postCompileDropped.count).toBe(1);
    expect(capture?.pointers.count).toBe(1);
  });

  it("records the final session-start response after recommendation trimming and keeps repeated requests distinct", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { transport } = await connectWriter();
    const { attachContextDeliverySource, buildContextFrameFromBundle, contextDeliverySourceFromFrame } = await import("@serai/core");
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" as const };
    const store = getRuntimeStore();
    const bundle = store.getContext(scope);
    const frame = buildContextFrameFromBundle(bundle, { framePurpose: "boot", maxFrameTokens: 4_000 });
    const source = contextDeliverySourceFromFrame(bundle, frame);
    const recommendedToolSets = Array.from({ length: 24 }, (_, i) => ({ domain: `example_${i}`, toolNames: Array.from({ length: 80 }, (_, j) => `hub_example_${i}_${j}`) }));
    const handler = async () => attachContextDeliverySource(jsonResponse({ frame, recommendedToolSets }), source);
    const results = [];
    for (let i = 0; i < 2; i++) {
      const result = await executeToolEntry("hub_session_start", { description: "budgeted bootstrap", inputSchema: {}, options: {}, handler }, scope);
      results.push(result);
      await transport.send({ result, jsonrpc: "2.0", id: `repeat-${i}` });
    }
    await vi.waitFor(async () => expect(await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toHaveLength(2));
    const traces = await store.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    expect(traces).toHaveLength(2);
    for (let i = 0; i < results.length; i++) {
      const parsed = JSON.parse(textContent(results[i]));
      expect(parsed.recommendedToolSets.flatMap((set: { toolNames: string[] }) => set.toolNames).length).toBeLessThan(24 * 80);
      const trace = traces[i]!;
      if (trace.payload.kind !== "context.output") throw new Error("Expected output trace");
      expect(trace.payload.delivery?.payload.sha256).toBe(createHash("sha256").update(JSON.stringify(results[i])).digest("hex"));
      expect(trace.payload.delivery?.coverage.sourceObserved).toBe(true);
    }
    const captures = traces.map(trace => trace.payload.kind === "context.output" ? trace.payload.delivery : undefined);
    expect(captures[0]?.observationId).not.toBe(captures[1]?.observationId);
    expect(captures[0]?.coverage.remoteReceipt).toBe("UNKNOWN");
  });

  it("does not persist delivery captures when the existing trace opt-in is off", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "0");
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { transport } = await connectWriter();
    const result = await executeToolEntry("hub_get_context_frame", {
      description: "capture disabled", inputSchema: {}, options: {}, handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } } })
    }, { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" });
    await transport.send({ result, jsonrpc: "2.0", id: "capture-disabled" });
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: "ws_demo", decisionKind: "context.output" })).toEqual([]);
  });

  it("matches the captured application result inside actual SDK stdio JSON-RPC output", async () => {
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_AUTH_MODE", "local");
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
    const { ContextDeliveryStdioTransport } = await import("../src/context-delivery-stdio.js");
    const { getRuntimeStore } = await import("../src/server-context.js");
    const { server } = await import("../src/index.js");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const pending = new Map<number, (value: { wire: string; result: unknown }) => void>();
    let buffered = "";
    stdout.on("data", chunk => {
      buffered += chunk.toString("utf8");
      for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n")) {
        const wire = buffered.slice(0, end + 1);
        buffered = buffered.slice(end + 1);
        const message = JSON.parse(wire);
        const resolve = pending.get(message.id);
        if (resolve) { pending.delete(message.id); resolve({ wire, result: message.result ?? message.error }); }
      }
    });
    const request = (id: number, method: string, params: Record<string, unknown>) => {
      const response = new Promise<{ wire: string; result: unknown }>(resolve => pending.set(id, resolve));
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return response;
    };
    await server.connect(new ContextDeliveryStdioTransport(stdin, stdout));
    try {
      await request(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "context-delivery-fixture", version: "0.0.0" } });
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
      const responses = [];
      for (const id of [2, 3]) responses.push(await request(id, "tools/call", {
        name: "hub_get_context_frame", arguments: { ...scope, noExternalMemory: true, maxFrameTokens: 12_000, include: ["memories", "facts"] }
      }));
      await vi.waitFor(async () => expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toHaveLength(2));
      const traces = await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
      expect(traces).toHaveLength(2);
      for (let index = 0; index < responses.length; index++) {
        const response = responses[index]!;
        expect(response.result).not.toHaveProperty("isError", true);
        const parsed = JSON.parse(textContent(response.result));
        expect(parsed.frame.version).toBe("context-frame.v1");
        const trace = traces[index]!;
        if (trace.payload.kind !== "context.output") throw new Error("Expected output trace");
        const serialized = JSON.stringify(response.result);
        // This substring is the exact object bytes emitted by the SDK's serializeMessage,
        // inside its separate JSON-RPC wrapper and newline. No host projection is observed.
        expect(response.wire).toContain(`"result":${serialized}`);
        expect(trace.payload.delivery?.payload.sha256).toBe(createHash("sha256").update(serialized).digest("hex"));
        expect(trace.payload.delivery?.payload.utf8Bytes).toBe(Buffer.byteLength(serialized));
        expect(trace.payload.delivery?.emitted.count).toBeGreaterThan(0);
        expect(trace.payload.delivery?.coverage.outerTransport).toBe("UNKNOWN");
      }
      expect(traces[0]?.payload.kind === "context.output" && traces[0].payload.delivery?.observationId)
        .not.toBe(traces[1]?.payload.kind === "context.output" && traces[1].payload.delivery?.observationId);
    } finally {
      await server.close();
      stdin.destroy();
      stdout.destroy();
    }
  }, 30_000);

  it("does not confirm a produced result when an asynchronous stdout write fails", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const stdout = new Writable({
      highWaterMark: 1_048_576,
      write(_chunk, _encoding, done) { setImmediate(() => done(new Error("fixture stdout write failed"))); }
    });
    const { transport } = await connectWriter(stdout);
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const result = await executeToolEntry("hub_get_context_frame", {
      description: "output writer failure", inputSchema: {}, options: {},
      handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } } })
    }, scope);
    // The handler result exists, but neither dropped results nor failed writes are emissions.
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    await expect(transport.send({ result, jsonrpc: "2.0", id: "failed-write" })).rejects.toThrow("fixture stdout write failed");
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("does not confirm a result when SDK serialization fails before stdout", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { transport, chunks } = await connectWriter();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const result = await executeToolEntry("hub_get_context_frame", {
      description: "invalid result serialization", inputSchema: {}, options: {},
      handler: async () => ({ ...jsonResponse({ frame: { retrieval: { items: [], citations: [] } } }), _meta: { invalidFixtureValue: 1n } })
    }, scope);
    await expect(transport.send({ result, jsonrpc: "2.0", id: "failed-serialization" })).rejects.toThrow();
    expect(chunks).toEqual([]);
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it.each([false, true])("does not confirm an incomplete write after close, including a late callback error: %s", async lateError => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    let completeWrite!: (error?: Error | null) => void;
    const stdout = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) { completeWrite = done; } });
    const { transport } = await connectWriter(stdout);
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const result = await executeToolEntry("hub_get_context_frame", {
      description: "closed pending output", inputSchema: {}, options: {}, handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } } })
    }, scope);
    const sent = transport.send({ result, jsonrpc: "2.0", id: "closed-write" });
    const rejected = expect(sent).rejects.toThrow("closed before write completion");
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    await transport.close();
    await rejected;
    completeWrite(lateError ? new Error("fixture callback failed after transport close") : undefined);
    // No test error listener masks the transport's responsibility for a submitted write.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("quarantines duplicate in-flight request ids without swapping source observations", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { withMcpContextDeliveryRequest } = await import("../src/context-delivery-stdio.js");
    const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { transport, chunks, stdin } = await connectWriter();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const produce = (label: string) => withMcpContextDeliveryRequest(transport, "duplicate-id", () => executeToolEntry("hub_get_context_frame", {
      description: "ambiguous output correlation", inputSchema: {}, options: {}, handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } }, label })
    }, scope));
    const first = await produce("first");
    const second = await produce("second");
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "duplicate-id" } })}\n`);
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const result of [first, second]) await transport.send({ result: CallToolResultSchema.parse(result), jsonrpc: "2.0", id: "duplicate-id" });
    const reused = await produce("reused while prior id was ambiguous");
    await transport.send({ result: CallToolResultSchema.parse(reused), jsonrpc: "2.0", id: "duplicate-id" });
    expect(chunks).toHaveLength(3);
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("bounds request correlation ids and reservations without changing written responses", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { withMcpContextDeliveryRequest } = await import("../src/context-delivery-stdio.js");
    const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { transport, chunks } = await connectWriter();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const produce = () => executeToolEntry("hub_get_context_frame", {
      description: "bounded output correlation", inputSchema: {}, options: {}, handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } } })
    }, scope);
    const longId = "x".repeat(129);
    const oversizedId = await withMcpContextDeliveryRequest(transport, longId, produce);
    await transport.send({ result: CallToolResultSchema.parse(oversizedId), jsonrpc: "2.0", id: longId });
    // Even lifetime quarantine for duplicated, never-written ids remains bounded.
    for (let id = 0; id < 128; id++) {
      await withMcpContextDeliveryRequest(transport, id, async () => jsonResponse({ prepared: true }));
      await withMcpContextDeliveryRequest(transport, id, async () => jsonResponse({ duplicate: true }));
    }
    const overflow = await withMcpContextDeliveryRequest(transport, "overflow", produce);
    await transport.send({ result: CallToolResultSchema.parse(overflow), jsonrpc: "2.0", id: "overflow" });
    expect(chunks).toHaveLength(2);
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("keeps outbound server request ids separate from inbound tool response correlation", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore } = await import("../src/server-context.js");
    const { withMcpContextDeliveryRequest } = await import("../src/context-delivery-stdio.js");
    const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { attachContextDeliverySource, contextDeliverySourceFromFrame } = await import("@serai/core");
    const { transport, chunks } = await connectWriter();
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const item = { sourceKind: "memories", sourceId: "duplex_memory", citationId: "duplex_citation", content: "Scoped duplex source body" };
    const frame = { retrieval: { items: [item], citations: [{ id: item.citationId, sourceKind: item.sourceKind, sourceId: item.sourceId }] } };
    const source = contextDeliverySourceFromFrame({ items: [item], contextSnapshotId: "duplex_snapshot", contract: { scope } }, frame);
    const result = await withMcpContextDeliveryRequest(transport, "duplex-id", () => executeToolEntry("hub_get_context_frame", {
      description: "independent RPC id namespaces", inputSchema: {}, options: {},
      handler: async () => attachContextDeliverySource(jsonResponse({ frame }), source)
    }, scope));
    await transport.send({ jsonrpc: "2.0", id: "duplex-id", method: "ping" });
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    const cloned = CallToolResultSchema.parse(result);
    expect(cloned).not.toBe(result);
    await transport.send({ jsonrpc: "2.0", id: "duplex-id", result: cloned });
    await vi.waitFor(async () => expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toHaveLength(1));
    const [trace] = await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    if (trace?.payload.kind !== "context.output") throw new Error("Expected output trace");
    expect(trace.payload.command).toBe("hub_get_context_frame");
    expect(trace.payload.delivery?.emitted.entries.map(entry => entry.sourceId)).toEqual([item.sourceId]);
    expect(trace.payload.delivery?.payload.sha256).toBe(createHash("sha256").update(JSON.stringify(cloned)).digest("hex"));
    expect(chunks.map(chunk => JSON.parse(chunk))).toEqual([
      { jsonrpc: "2.0", id: "duplex-id", method: "ping" },
      { jsonrpc: "2.0", id: "duplex-id", result: cloned }
    ]);
  });

  it("quarantines a real SDK ping that reuses a tool id while its write is unfinished", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore, server } = await import("../src/server-context.js");
    const { CallToolRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { withMcpContextDeliveryRequest } = await import("../src/context-delivery-stdio.js");
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    server.server.registerCapabilities({ tools: { listChanged: true } });
    server.server.setRequestHandler(CallToolRequestSchema, async (_request, extra) => withMcpContextDeliveryRequest(server.server.transport, extra.requestId,
      () => executeToolEntry("hub_get_context_frame", {
        description: "mixed RPC id collision", inputSchema: {}, options: {},
        handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } } })
      }, scope), extra.signal));
    let completeToolWrite!: () => void;
    const chunks: string[] = [];
    const stdout = new Writable({ write(chunk, _encoding, done) {
      const wire = chunk.toString("utf8");
      chunks.push(wire);
      const message = JSON.parse(wire);
      if (message.id === 2 && message.result?.content) completeToolWrite = done;
      else done();
    } });
    const { stdin } = await connectWriter(stdout);
    const send = (value: unknown) => stdin.write(`${JSON.stringify(value)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "delivery-duplicate-fixture", version: "0.0.0" } } });
    await vi.waitFor(() => expect(chunks.some(chunk => JSON.parse(chunk).id === 1)).toBe(true));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hub_get_context_frame", arguments: scope } });
    await vi.waitFor(() => expect(completeToolWrite).toBeTypeOf("function"));
    send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await new Promise<void>(resolve => setImmediate(resolve));
    completeToolWrite();
    await vi.waitFor(() => expect(chunks.filter(chunk => JSON.parse(chunk).id === 2)).toHaveLength(2));
    expect(chunks.filter(chunk => JSON.parse(chunk).id === 2).map(chunk => JSON.parse(chunk).result)).toEqual([
      expect.objectContaining({ content: expect.any(Array) }), {}
    ]);
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("does not confirm a prepared result that the SDK drops after request cancellation", async () => {
    const { executeToolEntry, jsonResponse, getRuntimeStore, server } = await import("../src/server-context.js");
    const { CallToolRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const { withMcpContextDeliveryRequest } = await import("../src/context-delivery-stdio.js");
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    let releaseResult!: () => void;
    let markPrepared!: () => void;
    let markCancelled!: () => void;
    const released = new Promise<void>(resolve => { releaseResult = resolve; });
    const prepared = new Promise<void>(resolve => { markPrepared = resolve; });
    const cancelled = new Promise<void>(resolve => { markCancelled = resolve; });
    server.server.registerCapabilities({ tools: { listChanged: true } });
    server.server.setRequestHandler(CallToolRequestSchema, async (_request, extra) => withMcpContextDeliveryRequest(server.server.transport, extra.requestId, async () => {
      const result = await executeToolEntry("hub_get_context_frame", {
        description: "cancelled after context production", inputSchema: {}, options: {},
        handler: async () => jsonResponse({ frame: { retrieval: { items: [], citations: [] } } })
      }, scope);
      extra.signal.addEventListener("abort", markCancelled, { once: true });
      markPrepared();
      await released;
      return result;
    }, extra.signal));
    const { stdin, chunks } = await connectWriter();
    const send = (value: unknown) => stdin.write(`${JSON.stringify(value)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "delivery-cancel-fixture", version: "0.0.0" } } });
    await vi.waitFor(() => expect(chunks.some(chunk => JSON.parse(chunk).id === 1)).toBe(true));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hub_get_context_frame", arguments: scope } });
    await prepared;
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "fixture cancellation" } });
    await cancelled;
    releaseResult();
    send({ jsonrpc: "2.0", id: 3, method: "ping" });
    await vi.waitFor(() => expect(chunks.some(chunk => JSON.parse(chunk).id === 3)).toBe(true));
    expect(chunks.some(chunk => JSON.parse(chunk).id === 2)).toBe(false);
    expect(await getRuntimeStore().listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" })).toEqual([]);
  }, 30_000);

  it.each(["search", "list"] as const)("traces exact native memory %s output and preserves degraded hydration on the read projection", async operation => {
    const { executeToolEntry, jsonResponse, getRuntimeStore, getRuntimeStoreExtras } = await import("../src/server-context.js");
    const runtimeStoreExtras = getRuntimeStoreExtras();
    const runtimeStore = getRuntimeStore();
    const { readNativeMemories } = await import("../src/native-memory-read.js");
    runtimeStoreExtras.lastHydrationDegrade = { facets: ["memory"] };
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" };
    const toolName = `hub_${operation}_memories`;
    const result = await executeToolEntry(toolName, {
      description: "native memory read", inputSchema: {}, options: {},
      handler: async (_input, context) => {
        if (!context) throw new Error("read handler context is required");
        expect(context.store).not.toBe(runtimeStore);
        const payload = readNativeMemories(context.store, scope, operation, { query: "fixture" });
        expect(payload.degraded).toMatchObject({ store: "hub", facets: ["memory"], reason: "refresh_degraded" });
        return jsonResponse(payload);
      }
    }, scope);
    const measured = measureContextOutput(textContent(result));
    const traces = await runtimeStore.listBenchTraces({ workspaceId: scope.workspaceId, decisionKind: "context.output" });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.payload).toMatchObject({ command: toolName, outputKind: "memory", outputHash: measured.outputHash, outputBytes: measured.outputBytes });
  });

  it("extracts the top-level result slice when JSON-RPC frames contain whitespace around the result key and delimiters", async () => {
    const { serializedResult } = await import("../src/context-delivery-stdio.js");
    expect(
      serializedResult('{\n  "jsonrpc": "2.0",\n  "id": "result",\n  "result" : {\n    "content": [{"type": "text", "text": "hello"}]\n  } ,\n  "meta": 1\n}')
    ).toBe('{\n    "content": [{"type": "text", "text": "hello"}]\n  }');
    expect(
      serializedResult('{"jsonrpc":"2.0","result"\t:\n  {"ok":true}\n}')
    ).toBe('{"ok":true}');
    expect(serializedResult('{"jsonrpc":"2.0","result":   }')).toBeUndefined();
  });
});
