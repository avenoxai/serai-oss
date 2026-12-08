import { createHash } from "node:crypto";
import { once } from "node:events";
import { request, type ServerResponse } from "node:http";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTunnelMcpHandler, startTunnelMcpServer } from "../src/http.js";

const config = {
  staticToken: ["sk", "FAKE_TEST_TOKEN_HTTP_CAPTURE_xxxxxxxx"].join("-"),
  staticWorkspaceId: "ws_demo", staticActorId: "agent_codex", required: true
};
const input = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", maxFrameTokens: 12_000, include: ["memories", "facts"] };

afterEach(() => vi.unstubAllEnvs());

describe("HTTP context delivery at the actual response writer", () => {
  it("redacts secret-shaped authored bodies before returning a named resource", async () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills[0]!;
    const secret = ["sk", "FAKE_TEST_TOKEN_HTTP_RESOURCE_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    skill.draftContent = `${skill.draftContent ?? ""}\ncredential=${secret}`;
    const handle = createTunnelMcpHandler({ store: new InMemoryHubStore(dataset), config });
    const response = await handle({
      headers: { authorization: `Bearer ${config.staticToken}` },
      body: { tool: "hub_read_context_resource", input: {
        workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
        uri: `serai://context/previous-observation/skill/${skill.id}`, maxTokens: 16_384
      } }
    });
    expect(response.status).toBe(200);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain("[REDACTED:high-entropy]");
  });

  it("does not treat a handler return as an emitted response", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const store = new InMemoryHubStore(createDemoDataset());
    const handle = createTunnelMcpHandler({ store, config });
    const response = await handle({ headers: { authorization: `Bearer ${config.staticToken}` }, body: { tool: "hub_get_context_frame", input } });
    expect(response.status).toBe(200);
    expect(await store.listBenchTraces({ workspaceId: input.workspaceId, decisionKind: "context.output" })).toEqual([]);
  });

  it("does not confirm a response after a real client disconnects during context compilation", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    let begin!: () => void;
    let release!: () => void;
    const began = new Promise<void>(resolve => { begin = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    class DelayedContextStore extends InMemoryHubStore {
      async getContextFromSnapshotAsync(contextInput: Parameters<InMemoryHubStore["getContext"]>[0]) {
        begin();
        await resume;
        return super.getContext(contextInput);
      }
    }
    const store = new DelayedContextStore(createDemoDataset());
    const server = startTunnelMcpServer({ store, config, port: 0, host: "127.0.0.1" });
    let observeResponse!: (response: ServerResponse) => void;
    const responseReady = new Promise<ServerResponse>(resolve => { observeResponse = resolve; });
    server.once("request", (_request, response) => observeResponse(response));
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture TCP address");
    const client = request(`http://127.0.0.1:${address.port}`, {
      method: "POST", headers: { authorization: `Bearer ${config.staticToken}`, "content-type": "application/json" }
    });
    client.on("error", () => undefined);
    client.end(JSON.stringify({ tool: "hub_get_context_frame", input }));
    try {
      await began;
      const response = await responseReady;
      const closed = once(response, "close");
      client.destroy();
      await closed;
      expect(response.writableFinished).toBe(false);
      release();
      await vi.waitFor(() => expect(store.snapshot().receipts.some(receipt => receipt.toolName === "hub_get_context_frame")).toBe(true));
      // Drain the settled handler/writer microtasks after the context build finishes.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await store.listBenchTraces({ workspaceId: input.workspaceId, decisionKind: "context.output" })).toEqual([]);
    } finally {
      release();
      client.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("does not confirm a socket destroyed before response finish", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const store = new InMemoryHubStore(createDemoDataset());
    const server = startTunnelMcpServer({ store, config, port: 0, host: "127.0.0.1" });
    let responseClosed!: () => void;
    const closed = new Promise<void>(resolve => { responseClosed = resolve; });
    let destroyedBeforeFinish = false;
    server.once("request", (_request, response) => {
      response.once("prefinish", () => {
        destroyedBeforeFinish = true;
        response.destroy();
      });
      response.once("close", responseClosed);
    });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture TCP address");
    const client = request(`http://127.0.0.1:${address.port}`, {
      method: "POST", headers: { authorization: `Bearer ${config.staticToken}`, "content-type": "application/json" }
    });
    client.on("error", () => undefined);
    client.on("response", response => { response.on("error", () => undefined); response.resume(); });
    client.end(JSON.stringify({ tool: "hub_get_context_frame", input }));
    try {
      await closed;
      expect(destroyedBeforeFinish).toBe(true);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(await store.listBenchTraces({ workspaceId: input.workspaceId, decisionKind: "context.output" })).toEqual([]);
    } finally {
      client.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it("closes a failed writer after headers without attempting a second response", async () => {
    vi.stubEnv("SERAI_BENCH_TRACE", "1");
    const store = new InMemoryHubStore(createDemoDataset());
    const server = startTunnelMcpServer({ store, config, port: 0, host: "127.0.0.1" });
    let responseClosed!: (calls: { headers: number; ends: number }) => void;
    const closed = new Promise<{ headers: number; ends: number }>(resolve => { responseClosed = resolve; });
    server.once("request", (_request, response) => {
      const headers = vi.spyOn(response, "writeHead");
      const end = vi.spyOn(response, "end").mockImplementation(() => { throw new Error("fixture writer failed after headers"); });
      response.once("close", () => responseClosed({ headers: headers.mock.calls.length, ends: end.mock.calls.length }));
    });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture TCP address");
    const client = request(`http://127.0.0.1:${address.port}`, {
      method: "POST", headers: { authorization: `Bearer ${config.staticToken}`, "content-type": "application/json" }
    });
    client.on("error", () => undefined);
    client.end(JSON.stringify({ tool: "hub_get_context_frame", input }));
    try {
      expect(await closed).toEqual({ headers: 1, ends: 1 });
      expect(await store.listBenchTraces({ workspaceId: input.workspaceId, decisionKind: "context.output" })).toEqual([]);
    } finally {
      client.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it.each([true, false])("captures exactly one terminal body per real response when enabled=%s", async enabled => {
    vi.stubEnv("SERAI_BENCH_TRACE", enabled ? "1" : "0");
    const store = new InMemoryHubStore(createDemoDataset());
    const server = startTunnelMcpServer({ store, config, port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture TCP address");
    try {
      const bodies: string[] = [];
      for (let invocation = 0; invocation < 2; invocation++) {
        const response = await fetch(`http://127.0.0.1:${address.port}`, {
          method: "POST", headers: { authorization: `Bearer ${config.staticToken}`, "content-type": "application/json" },
          body: JSON.stringify({ tool: "hub_get_context_frame", input })
        });
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(JSON.parse(body).ok).toBe(true);
        bodies.push(body);
      }
      if (enabled) await vi.waitFor(async () => {
        expect(await store.listBenchTraces({ workspaceId: input.workspaceId, decisionKind: "context.output" })).toHaveLength(2);
      });
      const traces = await store.listBenchTraces({ workspaceId: input.workspaceId, decisionKind: "context.output" });
      if (!enabled) { expect(traces).toEqual([]); return; }
      expect(traces).toHaveLength(2);
      for (const trace of traces) {
        if (trace.payload.kind !== "context.output") throw new Error("Expected output trace");
        const capture = trace.payload.delivery;
        expect(capture?.transport).toBe("http.body");
        expect(capture?.coverage.sourceObserved).toBe(true);
        expect(capture?.coverage.remoteReceipt).toBe("UNKNOWN");
        const actual = bodies.find(body => createHash("sha256").update(body).digest("hex") === capture?.payload.sha256);
        expect(actual).toBeDefined();
        expect(capture?.payload.utf8Bytes).toBe(Buffer.byteLength(actual!));
        const frame = JSON.parse(actual!).result.frame;
        const expectedBodies = (frame.retrieval?.items ?? []).filter((item: { content?: string }) => Boolean(item.content)).length
          + (frame.included?.memories ?? []).filter((item: { content?: string }) => Boolean(item.content)).length
          + (frame.included?.facts ?? []).filter((item: { value?: string }) => Boolean(item.value)).length;
        expect(expectedBodies).toBeGreaterThan(0);
        expect(capture?.emitted.count).toBe(expectedBodies);
      }
      const ids = traces.map(trace => trace.payload.kind === "context.output" ? trace.payload.delivery?.observationId : undefined);
      expect(new Set(ids).size).toBe(2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
