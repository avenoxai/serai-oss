import { afterEach, describe, expect, it, vi } from "vitest";
import {
  contextCollectionNames,
  createDemoDataset,
  InMemoryHubStore,
  resolveContextCollectionLimits,
  type ContextBundle,
  type ContextBundleInput
} from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

// L9 regression: the stdio schemas require positive safe integers for context limits
// (tools/context.ts) and cap maxEvents at .max(1000) (tools/war-room.ts). The HTTP tunnel
// re-implements validation, so these tests keep both transports' accepted inputs aligned.

const STATIC_CONFIG: TunnelOAuthConfig = {
  staticToken: "tunnel-l9-token",
  staticWorkspaceId: "ws_demo",
  staticActorId: "agent_codex",
  required: true
};
const AUTH = `Bearer ${STATIC_CONFIG.staticToken}`;

// The retired hub_get_context bundle is served only when the deployment opts in, as on stdio.
// These bounds cover it too, so the handlers here opt in; the refusal without the opt-in is
// pinned in its own describe below.
const LEGACY_BUNDLE = { enableLegacyContextBundle: true } as const;

// Captures the exact ContextBundleInput the store receives so we can assert the tunnel
// preserved valid limit/collectionLimits BEFORE they reach core. No getContextAsync override, so
// the H1 dispatch falls back to this synchronous getContext.
class RecordingContextStore extends InMemoryHubStore {
  lastContextInput?: ContextBundleInput;

  getContext(input: ContextBundleInput): ContextBundle {
    this.lastContextInput = input;
    return super.getContext(input);
  }
}

class SnapshotCountingStore extends InMemoryHubStore {
  snapshotCalls = 0;

  override snapshot(): ReturnType<InMemoryHubStore["snapshot"]> {
    this.snapshotCalls += 1;
    return super.snapshot();
  }
}

describe("createTunnelMcpHandler L9 — input bounds parity with the stdio schema", () => {
  it.each(["hub_get_context_frame", "hub_session_start"])(
    "%s carries external-memory privacy controls through the real context compile path",
    async (tool) => {
      const store = new RecordingContextStore(createDemoDataset());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
      const response = await handler({
        headers: { authorization: AUTH },
        body: {
          tool,
          input: {
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            task: "privacy control regression",
            noExternalMemory: true,
            memoryMode: "hybrid"
          }
        }
      });

      expect(response.status).toBe(200);
      expect(store.lastContextInput).toMatchObject({
        externalMemory: false,
        memoryMode: "hybrid"
      });
    }
  );

  it.each([
    ["unknown memory mode", { memoryMode: "private" }],
    ["non-boolean external-memory switch", { noExternalMemory: "true" }]
  ])("rejects a malformed %s instead of silently enabling external memory", async (_label, privacyInput) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          ...privacyInput
        }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(store.lastContextInput).toBeUndefined();
  });

  it("passes a valid budget object through the tunnel's real context compile path", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const budget = { tier: "custom" as const, maxTokens: 800, maxItems: 12, perSourceSoftCap: 0.5, budgetMode: "content" as const };
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", budget }
      }
    });

    expect(response.status).toBe(200);
    expect(store.lastContextInput?.budget).toEqual(budget);
  });

  it.each([
    ["unknown tier string", "unlimited"],
    ["array", []],
    ["null", null],
    ["zero maxTokens", { maxTokens: 0 }],
    ["fractional maxItems", { maxItems: 1.5 }],
    ["unsafe maxTokens", { maxTokens: Number.MAX_SAFE_INTEGER + 1 }],
    ["non-finite maxItems", { maxItems: Number.POSITIVE_INFINITY }],
    ["per-source ratio above one", { perSourceSoftCap: 1.01 }],
    ["zero per-source ratio", { perSourceSoftCap: 0 }],
    ["unknown budget mode", { budgetMode: "bytes" }],
    ["unknown object tier", { tier: "unlimited" }]
  ])("rejects a %s budget before the real context compile path", async (_label, budget) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", budget }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(store.lastContextInput).toBeUndefined();
  });

  // The tunnel validates by hand what stdio validates with zod (tools/context.ts): a privacy
  // input stdio would refuse must be refused here, never coerced or dropped, on every context tool.
  it.each(
    ["hub_get_context", "hub_get_context_frame", "hub_session_start"].flatMap((tool) => ([
      [tool, "memoryMode", "", "memoryMode must be one of: mem0, wiki, hybrid."],
      [tool, "memoryMode", "MEM0", "memoryMode must be one of: mem0, wiki, hybrid."],
      [tool, "memoryMode", null, "memoryMode must be one of: mem0, wiki, hybrid."],
      [tool, "memoryMode", ["wiki"], "memoryMode must be one of: mem0, wiki, hybrid."],
      [tool, "noExternalMemory", "false", "noExternalMemory must be a boolean."],
      [tool, "noExternalMemory", 1, "noExternalMemory must be a boolean."],
      [tool, "noExternalMemory", null, "noExternalMemory must be a boolean."]
    ] as const))
  )("%s refuses %s=%j before compiling and names the field", async (tool, field, value, message) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", [field]: value } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT", message, retryable: false });
    expect(store.lastContextInput).toBeUndefined();
  });

  it.each([
    ["wiki", { mem0: false, wiki: true }],
    ["hybrid", { mem0: true, wiki: true }],
    [undefined, { mem0: true, wiki: false }]
  ] as const)("memoryMode %s reaches the compiled bundle's provider capabilities over the tunnel", async (mode, capabilities) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", ...(mode ? { memoryMode: mode } : {}) }
      }
    });

    expect(response.status).toBe(200);
    const bundle = (response.body as { result: ContextBundle }).result;
    expect(bundle.memoryProvider).toMatchObject({ mode: mode ?? "mem0", capabilities });
    // A wiki-only caller must not be told to offload memories to the external provider.
    if (mode === "wiki") expect(bundle.memoryProvider.offloadRequired).toBe(false);
  });

  it.each(
    ["hub_get_context", "hub_get_context_frame", "hub_session_start"].flatMap((tool) => ([
      [tool, { noExternalMemory: true }],
      [tool, { noExternalMemory: true, memoryMode: "wiki" }],
      [tool, {}]
    ] as const))
  )("%s with %j makes no outbound request while compiling over the tunnel", async (tool, privacyInput) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("outbound request attempted during a tunnel context compile");
    });
    try {
      const response = await handler({
        headers: { authorization: AUTH },
        body: {
          tool,
          input: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", task: "privacy parity", ...privacyInput }
        }
      });

      expect(response.status).toBe(200);
      expect(outbound).not.toHaveBeenCalled();
      expect(JSON.stringify(response.body)).not.toContain("outbound request attempted");
    } finally {
      outbound.mockRestore();
    }
  });

  it("passes valid context limits through the frame's real compile path", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          limit: 9999,
          collectionLimits: { documents: 5000, tools: 2 }
        }
      }
    });

    expect(response.status).toBe(200);
    expect(store.lastContextInput?.limit).toBe(9999);
    expect(store.lastContextInput?.collectionLimits?.documents).toBe(5000);
    expect(store.lastContextInput?.collectionLimits?.tools).toBe(2);
  });

  it("passes hub_get_context limit and collectionLimits through its real compile path", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          limit: 4000,
          collectionLimits: { receipts: 9999 }
        }
      }
    });

    expect(response.status).toBe(200);
    expect(store.lastContextInput?.limit).toBe(4000);
    expect(store.lastContextInput?.collectionLimits?.receipts).toBe(9999);
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["infinite", Number.POSITIVE_INFINITY],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["numeric string", "5"],
    ["null", null]
  ])("rejects a %s frame limit before context compilation", async (_label, limit) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context_frame",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", limit }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(store.lastContextInput).toBeUndefined();
  });

  it.each([
    ["zero", 0],
    ["fractional", 1.5],
    ["infinite", Number.POSITIVE_INFINITY],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["numeric string", "5"],
    ["null", null]
  ])("rejects a %s collection limit before context compilation", async (_label, documents) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context",
        input: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          collectionLimits: { documents }
        }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(store.lastContextInput).toBeUndefined();
  });

  it("an over-cap request reaches core unclamped and core still applies its own cap", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_get_context",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", limit: 9999, collectionLimits: { receipts: 5000, tools: 2 } }
      }
    });

    expect(response.status).toBe(200);
    // Passing the request through is not an unbounded read: the compile path resolves these
    // limits itself, exactly as it does for a stdio caller.
    const effective = resolveContextCollectionLimits(store.lastContextInput!);
    expect(effective.receipts).toBe(50);
    expect(effective.documents).toBe(50);
    expect(effective.tools).toBe(2);
    expect(Math.max(...Object.values(effective))).toBe(50);
  });

  it.each([
    ["hub_get_context", { limit: 0 }, /limit must be a positive safe integer/],
    ["hub_get_context", { collectionLimits: { documents: -3 } }, /collectionLimits\.documents must be a positive safe integer/],
    ["hub_get_context_frame", { collectionLimits: { documents: 2.5 } }, /collectionLimits\.documents must be a positive safe integer/],
    ["hub_get_context", { collectionLimits: [5] }, /collectionLimits must be an object of positive safe integers/],
    ["hub_get_context_frame", { collectionLimits: "documents=5" }, /collectionLimits must be an object of positive safe integers/],
    ["hub_get_context", { collectionLimits: null }, /collectionLimits must be an object of positive safe integers/]
  ] as const)("%s names the rejected field for a caller that relied on the old coercion: %j", async (tool, limits, message) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { workspaceId: "ws_demo", projectId: "proj_serai", ...limits } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(String((response.body as { error?: unknown }).error)).toMatch(message);
    expect(store.lastContextInput).toBeUndefined();
  });

  it.each(["hub_get_context", "hub_get_context_frame"] as const)(
    "%s rejects a limit for a collection the hub does not compile, as stdio does",
    async (tool) => {
      const store = new RecordingContextStore(createDemoDataset());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
      const response = await handler({
        headers: { authorization: AUTH },
        body: {
          tool,
          input: { workspaceId: "ws_demo", projectId: "proj_serai", collectionLimits: { documents: 3, secrets: 5 } }
        }
      });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
      const error = String((response.body as { error?: unknown }).error);
      expect(error).toMatch(/^Unsupported context collection: secrets\. Use one of: /);
      expect(error).toContain(contextCollectionNames.join(", "));
      expect(store.lastContextInput).toBeUndefined();
    }
  );

  it.each([
    ["a path-shaped name", "/Users/someone/.ssh"],
    ["a markup name", "<script>alert(1)</script>"],
    ["an over-long name", "x".repeat(300)]
  ])("never echoes %s from collectionLimits back to the caller", async (_label, name) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    for (const value of [3, 0]) {
      const response = await handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", collectionLimits: { [name]: value } } }
      });
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
      expect(JSON.stringify(response.body)).not.toContain(name);
    }
    expect(store.lastContextInput).toBeUndefined();
  });

  it("accepts a limit for every collection the hub compiles", async () => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const collectionLimits = Object.fromEntries(contextCollectionNames.map((name) => [name, 3]));
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context", input: { workspaceId: "ws_demo", projectId: "proj_serai", collectionLimits } }
    });

    expect(response.status).toBe(200);
    expect(store.lastContextInput?.collectionLimits).toEqual(collectionLimits);
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["fractional", 700.5],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["numeric string", "700"],
    ["null", null]
  ])("rejects a %s maxFrameTokens with the stdio answer", async (_label, maxFrameTokens) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_get_context_frame", input: { workspaceId: "ws_demo", projectId: "proj_serai", maxFrameTokens } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect(String((response.body as { error?: unknown }).error)).toMatch(/maxFrameTokens must be a positive safe integer/);
  });

  it("accepts the war-room maxEvents upper boundary", async () => {
    const store = new SnapshotCountingStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", maxEvents: 1000 }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as { result: { window: { maxEvents: number } } }).result;
    expect(result.window.maxEvents).toBe(1000);
  });

  it("accepts the war-room maxEvents lower boundary", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", maxEvents: 1 }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as { result: { window: { maxEvents: number }; events: unknown[] } }).result;
    expect(result.window.maxEvents).toBe(1);
    expect(result.events.length).toBeLessThanOrEqual(1);
  });

  it("keeps the default window when maxEvents is omitted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool: "hub_war_room_snapshot", input: { workspaceId: "ws_demo", projectId: "proj_serai" } }
    });

    expect(response.status).toBe(200);
    expect((response.body as { result: { window: { maxEvents: number } } }).result.window.maxEvents).toBe(250);
  });

  it("accepts the war-room cursor lower boundary through the stored event stream", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.emitWarRoomEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      eventType: "workflow_state_changed",
      surface: "codex",
      actorId: "agent_codex",
      title: "cursor boundary fixture"
    });
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", sinceSequence: 0 }
      }
    });

    expect(response.status).toBe(200);
    const result = (response.body as { result: { events: Array<{ sequence: number }> } }).result;
    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events.every((event) => event.sequence > 0)).toBe(true);
  });

  it.each([
    ["a negative", -1],
    ["a fractional", 1.5],
    ["a NaN", Number.NaN],
    ["an infinite", Number.POSITIVE_INFINITY],
    ["a numeric-string", "0"],
    ["a null", null]
  ])("rejects %s war-room cursor instead of returning a full snapshot", async (_label, sinceSequence) => {
    const store = new SnapshotCountingStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const before = store.snapshotCalls;
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", sinceSequence }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    // The whole public answer: the field and its rule, never the rejected value or a stack.
    expect((response.body as { error?: unknown }).error).toBe("sinceSequence must be a nonnegative integer.");
    expect(response.body).not.toHaveProperty("result");
    // Actor binding still runs; rejecting the cursor skips the dispatch snapshot read.
    expect(store.snapshotCalls - before).toBe(1);
  });

  it("answers a forward cursor with only the events after it, like the stdio tool", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    for (const title of ["cursor fixture one", "cursor fixture two"]) {
      store.emitWarRoomEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        eventType: "workflow_state_changed",
        surface: "codex",
        actorId: "agent_codex",
        title
      });
    }
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const call = async (input: Record<string, unknown>) => {
      const response = await handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_war_room_snapshot", input: { workspaceId: "ws_demo", projectId: "proj_serai", ...input } }
      });
      expect(response.status).toBe(200);
      return (response.body as { result: { events: Array<{ sequence: number }> } }).result.events;
    };

    const all = await call({});
    expect(all.length).toBeGreaterThanOrEqual(2);
    const cursor = all[all.length - 2]!.sequence;
    const after = await call({ sinceSequence: cursor });
    expect(after.map((event) => event.sequence)).toEqual(
      all.map((event) => event.sequence).filter((sequence) => sequence > cursor)
    );
    expect(after.length).toBeGreaterThan(0);
    expect(after.length).toBeLessThan(all.length);
  });

  it.each([
    ["a negative", -1],
    ["a zero", 0],
    ["a fractional", 1.5],
    ["a NaN", Number.NaN],
    ["an above-stdio-maximum", 1001],
    // What the tunnel used to clamp to 1000: still never an unbounded read, now the stdio answer.
    ["a far-above-maximum", 999999],
    ["an infinite", Number.POSITIVE_INFINITY],
    ["a numeric-string", "5"],
    ["a null", null]
  ])("rejects %s war-room maxEvents before the snapshot read", async (_label, maxEvents) => {
    const store = new SnapshotCountingStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const before = store.snapshotCalls;
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_war_room_snapshot",
        input: { workspaceId: "ws_demo", projectId: "proj_serai", maxEvents }
      }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
    expect((response.body as { error?: unknown }).error).toBe("maxEvents must be a positive integer at most 1000.");
    // Actor binding still runs; rejecting the limit skips the dispatch snapshot
    // that would otherwise feed buildWarRoomSnapshot.
    expect(store.snapshotCalls - before).toBe(1);
  });
});

// Stdio registers the retired hub_get_context bundle only behind
// SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1 (index.ts, tools/context.ts). The tunnel has its own
// dispatch, so the same opt-in has to be enforced here or the retirement holds on one transport only.
describe("createTunnelMcpHandler — the retired context bundle follows the stdio opt-in", () => {
  const LEGACY_ENV = "SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE";
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const REFUSAL = "Unknown or unsupported tunnel tool: hub_get_context";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function call(
    options: { enableLegacyContextBundle?: boolean },
    body: unknown
  ): Promise<{ status: number; body: Record<string, unknown>; store: RecordingContextStore; receiptsBefore: number }> {
    const store = new RecordingContextStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...options });
    const response = await handler({ headers: { authorization: AUTH }, body });
    return { status: response.status, body: response.body as Record<string, unknown>, store, receiptsBefore };
  }

  it("refuses hub_get_context with the unknown-tool answer when the deployment has not opted in", async () => {
    vi.stubEnv(LEGACY_ENV, "");
    const refused = await call({}, { tool: "hub_get_context", input: { ...SCOPE, task: "legacy bundle" } });
    const unknown = await call({}, { tool: "hub_not_a_tool", input: { ...SCOPE, task: "legacy bundle" } });

    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe(REFUSAL);
    expect(refused.body).not.toHaveProperty("result");
    expect(refused.store.lastContextInput).toBeUndefined();
    expect(refused.store.snapshot().receipts).toHaveLength(refused.receiptsBefore);
    // Indistinguishable from a name the tunnel never served, apart from the echoed name.
    expect(unknown.status).toBe(refused.status);
    expect(JSON.parse(JSON.stringify(unknown.body).replaceAll("hub_not_a_tool", "hub_get_context"))).toEqual(refused.body);
  });

  it.each([[undefined], [""], ["0"], ["true"], ["TRUE"], ["yes"], [" 1"], ["1 "], ["01"]])(
    "keeps the bundle off for the environment value %j, which does not register it on stdio either",
    async (value) => {
      vi.stubEnv(LEGACY_ENV, value as string);
      const response = await call({}, { tool: "hub_get_context", input: SCOPE });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(REFUSAL);
      expect(response.store.lastContextInput).toBeUndefined();
    }
  );

  it("serves the bundle when the deployment sets the opt-in to 1", async () => {
    vi.stubEnv(LEGACY_ENV, "1");
    const response = await call({}, { tool: "hub_get_context", input: { ...SCOPE, limit: 3 } });

    expect(response.status).toBe(200);
    expect(response.store.lastContextInput).toMatchObject({ projectId: "proj_serai", limit: 3 });
  });

  it("reads the opt-in when the handler is created, so a later environment change does not open a running tunnel", async () => {
    vi.stubEnv(LEGACY_ENV, "");
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    vi.stubEnv(LEGACY_ENV, "1");
    const response = await handler({ headers: { authorization: AUTH }, body: { tool: "hub_get_context", input: SCOPE } });

    expect(response.status).toBe(400);
    expect((response.body as { error: string }).error).toBe(REFUSAL);
    expect(store.lastContextInput).toBeUndefined();
  });

  it.each([
    ["an explicit true over an unset environment", true, "", 200],
    ["an explicit false over an opted-in environment", false, "1", 400]
  ] as Array<[string, boolean, string, number]>)("lets the embedding process decide with %s", async (_label, option, env, status) => {
    vi.stubEnv(LEGACY_ENV, env);
    const response = await call({ enableLegacyContextBundle: option }, { tool: "hub_get_context", input: SCOPE });

    expect(response.status).toBe(status);
    expect(response.store.lastContextInput === undefined).toBe(status === 400);
  });

  it.each([
    ["an option-shaped argument", { tool: "hub_get_context", input: { ...SCOPE, enableLegacyContextBundle: true } }],
    ["an environment-shaped argument", { tool: "hub_get_context", input: { ...SCOPE, SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE: "1" } }],
    ["a top-level body field", { tool: "hub_get_context", input: SCOPE, enableLegacyContextBundle: true }],
    ["the JSON-RPC shape", { method: "tools/call", params: { name: "hub_get_context", arguments: SCOPE, enableLegacyContextBundle: true } }]
  ] as Array<[string, unknown]>)("cannot be switched on from a request by %s", async (_label, body) => {
    vi.stubEnv(LEGACY_ENV, "");
    const response = await call({}, body);

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(REFUSAL);
    expect(response.store.lastContextInput).toBeUndefined();
  });

  it.each([
    ["hub_get_context "],
    ["HUB_GET_CONTEXT"],
    ["hub.get_context"],
    ["hub_get_context\u0000"]
  ])("does not serve the bundle under the near-miss name %j", async (name) => {
    vi.stubEnv(LEGACY_ENV, "");
    const response = await call({}, { tool: name, input: SCOPE });

    expect(response.status).toBe(400);
    expect(response.body).not.toHaveProperty("result");
    expect(response.store.lastContextInput).toBeUndefined();
  });

  it.each([
    ["a malformed limit", { limit: 0 }],
    ["a malformed goalId", { goalId: 5 }],
    ["an unknown lifecycle", { lifecycle: "always" }]
  ])("answers %s with the same refusal, so the retired tool validates nothing while off", async (_label, input) => {
    vi.stubEnv(LEGACY_ENV, "");
    const response = await call({}, { tool: "hub_get_context", input: { ...SCOPE, ...input } });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe(REFUSAL);
  });

  it.each(["hub_get_context_frame", "hub_session_start"])("leaves %s available without the opt-in", async (tool) => {
    vi.stubEnv(LEGACY_ENV, "");
    const response = await call({}, { tool, input: { ...SCOPE, task: "frame stays available" } });

    expect(response.status).toBe(200);
    expect(response.store.lastContextInput).toMatchObject({ projectId: "proj_serai" });
  });
});

describe("createTunnelMcpHandler — goalId and sessionIntent are typed caller errors", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  it.each(
    ["hub_get_context", "hub_get_context_frame", "hub_session_start"].flatMap((tool) =>
      (["goalId", "sessionIntent"] as const).flatMap((field) =>
        ([5, 0, true, false, ["goal_1"], { id: "goal_1" }] as unknown[]).map((value) => [tool, field, value] as const)
      )
    )
  )("%s answers %s=%j with 400 INVALID_TOOL_INPUT and names the field", async (tool, field, value) => {
    const store = new RecordingContextStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { ...SCOPE, [field]: value } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT", retryable: false });
    expect((response.body as { error: string }).error).toBe(`${field} must be a string or null.`);
    expect(response.body).not.toHaveProperty("diagnosticRef");
    expect(store.lastContextInput).toBeUndefined();
  });

  it.each(["hub_get_context", "hub_get_context_frame"])("%s still accepts an explicit null and an omitted goalId", async (tool) => {
    for (const input of [{ goalId: null, sessionIntent: null }, {}]) {
      const store = new RecordingContextStore(createDemoDataset());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG, ...LEGACY_BUNDLE });
      const response = await handler({ headers: { authorization: AUTH }, body: { tool, input: { ...SCOPE, ...input } } });

      expect(response.status).toBe(200);
      expect(store.lastContextInput?.goalId).toBe("goalId" in input ? null : undefined);
    }
  });
});

// Stdio declares include, framePurpose and knownFacetHashes as zod schemas (tools/context.ts), so a
// wrong shape is INVALID_TOOL_INPUT there. The tunnel validators must answer with the same code and
// a message naming the field, not the generic failure text.
describe("createTunnelMcpHandler — frame include, purpose and facet hashes are typed caller errors", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const FRAME_TOOLS = ["hub_get_context_frame", "hub_session_start"] as const;
  const INCLUDE_SHAPE = "include must be an array of context-frame section names.";
  const FACETS_SHAPE = "knownFacetHashes must be an object of facet id to hash.";

  async function call(tool: string, input: Record<string, unknown>) {
    const store = new RecordingContextStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({ headers: { authorization: AUTH }, body: { tool, input: { ...SCOPE, ...input } } });
    return { response, store, receiptsBefore };
  }

  const malformed: Array<[string, Record<string, unknown>, string]> = [
    ["include as a bare string", { include: "tools" }, INCLUDE_SHAPE],
    ["include as an object", { include: { tools: true } }, INCLUDE_SHAPE],
    ["include as null", { include: null }, INCLUDE_SHAPE],
    ["include as a number", { include: 5 }, INCLUDE_SHAPE],
    ["an unlisted include section", { include: ["tools", "bogus"] }, "Unsupported context-frame include: bogus."],
    ["a differently-cased include section", { include: ["Tools"] }, "Unsupported context-frame include: Tools."],
    ["a numeric include item", { include: [5] }, "Unsupported context-frame include: (invalid name)."],
    ["a null include item", { include: [null] }, "Unsupported context-frame include: (invalid name)."],
    ["a nested include item", { include: [["tools"]] }, "Unsupported context-frame include: (invalid name)."],
    ["an empty include item", { include: [""] }, "Unsupported context-frame include: (invalid name)."],
    ["an unlisted frame purpose", { framePurpose: "always" }, "Unsupported context-frame purpose: always."],
    ["a differently-cased frame purpose", { framePurpose: "BOOT" }, "Unsupported context-frame purpose: BOOT."],
    ["an empty frame purpose", { framePurpose: "" }, "Unsupported context-frame purpose: (invalid name)."],
    ["a numeric frame purpose", { framePurpose: 5 }, "Unsupported context-frame purpose: (invalid name)."],
    ["a null frame purpose", { framePurpose: null }, "Unsupported context-frame purpose: (invalid name)."],
    ["an array frame purpose", { framePurpose: ["boot"] }, "Unsupported context-frame purpose: (invalid name)."],
    ["knownFacetHashes as a string", { knownFacetHashes: "contract" }, FACETS_SHAPE],
    ["knownFacetHashes as an array", { knownFacetHashes: ["contract"] }, FACETS_SHAPE],
    ["knownFacetHashes as null", { knownFacetHashes: null }, FACETS_SHAPE],
    ["knownFacetHashes as a number", { knownFacetHashes: 5 }, FACETS_SHAPE],
    ["an unlisted facet id", { knownFacetHashes: { bogus: "h" } }, "Unsupported context-frame facet hash id: bogus."],
    ["an inherited-looking facet id", { knownFacetHashes: JSON.parse('{"__proto__":"h"}') }, "Unsupported context-frame facet hash id: __proto__."],
    ["an unlisted facet id after a listed one", { knownFacetHashes: { contract: "h", constructor: "h" } }, "Unsupported context-frame facet hash id: constructor."],
    ["an empty facet hash", { knownFacetHashes: { contract: "" } }, "knownFacetHashes.contract must be a non-empty string."],
    ["a numeric facet hash", { knownFacetHashes: { persona: 5 } }, "knownFacetHashes.persona must be a non-empty string."],
    ["a null facet hash", { knownFacetHashes: { delta: null } }, "knownFacetHashes.delta must be a non-empty string."]
  ];

  it.each(FRAME_TOOLS.flatMap((tool) => malformed.map(([label, input, message]) => [tool, label, input, message] as const)))(
    "%s answers %s with 400 INVALID_TOOL_INPUT before compiling",
    async (tool, _label, input, message) => {
      const { response, store, receiptsBefore } = await call(tool, input);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT", retryable: false });
      expect((response.body as { error: string }).error).toBe(message);
      expect(response.body).not.toHaveProperty("diagnosticRef");
      expect(store.lastContextInput).toBeUndefined();
      expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
    }
  );

  const hostile: Array<[string, string]> = [
    ["a path-shaped value", "/Users/someone/.ssh/id_ed25519"],
    ["a markup value", "<script>alert(1)</script>"],
    ["an over-long value", "x".repeat(300)],
    ["a multi-line value", "boot\nfake log line: ok"],
    ["a value with a control character", "boot\u0000tools"]
  ];

  it.each(FRAME_TOOLS.flatMap((tool) => hostile.map(([label, value]) => [tool, label, value] as const)))(
    "%s never repeats %s back from include, framePurpose or a facet id",
    async (tool, _label, value) => {
      for (const [input, message] of [
        [{ include: [value] }, "Unsupported context-frame include: (invalid name)."],
        [{ framePurpose: value }, "Unsupported context-frame purpose: (invalid name)."],
        [{ knownFacetHashes: { [value]: "h" } }, "Unsupported context-frame facet hash id: (invalid name)."]
      ] as Array<[Record<string, unknown>, string]>) {
        const { response, store } = await call(tool, input);

        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT" });
        expect((response.body as { error: string }).error).toBe(message);
        expect(JSON.stringify(response.body)).not.toContain(JSON.stringify(value).slice(1, -1));
        expect(store.lastContextInput).toBeUndefined();
      }
    }
  );

  it.each(FRAME_TOOLS)("%s still accepts well-formed include, framePurpose and facet hashes", async (tool) => {
    for (const input of [
      { include: [] },
      { include: ["tools", "memories", "contractBody"] },
      { framePurpose: "reanchor" },
      { knownFacetHashes: {} },
      { knownFacetHashes: { contract: "h1", persona: "h2", projectAbout: "h3", toolRouteContract: "h4", delta: "h5" } },
      {}
    ]) {
      const { response, store } = await call(tool, input);

      expect(response.status).toBe(200);
      expect(store.lastContextInput).toMatchObject({ projectId: "proj_serai" });
    }
  });
});

// Stdio declares `metadata` (hub_report_tool_issue) and `paramValues` (hub_plan_recipe_run) as
// objects, so a wrong shape is a caller error there. The tunnel used to drop a non-object value and
// carry on with the field absent, filing the issue without its metadata or planning the run without
// its parameters.
describe("createTunnelMcpHandler — metadata and paramValues are typed caller errors", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  it.each(
    ([
      ["hub_report_tool_issue", "metadata", { toolName: "hub_x", report: "it broke" }],
      ["hub_plan_recipe_run", "paramValues", { slug: "any-recipe" }]
    ] as const).flatMap(([tool, field, base]) =>
      ([["an array", ["a"]], ["a string", "x"], ["a number", 5], ["null", null], ["a boolean", true]] as const)
        .map(([label, value]) => [tool, field, base, label, value] as const)
    )
  )("%s answers %s as %s with 400 INVALID_TOOL_INPUT", async (tool, field, base, _label, value) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { ...SCOPE, ...base, [field]: value } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT", retryable: false });
    expect((response.body as { error: string }).error).toBe(`${field} must be an object.`);
  });

  it("hub_report_tool_issue still files an issue with object metadata or none", async () => {
    for (const extra of [{ metadata: { build: "1" } }, {}]) {
      const store = new InMemoryHubStore(createDemoDataset());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
      const response = await handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_report_tool_issue", input: { ...SCOPE, toolName: "hub_x", report: "it broke", ...extra } }
      });

      expect(response.status).toBe(200);
    }
  });
});

// The refusals above only read the HTTP answer. A typed refusal must also stop before any write,
// and an accepted object has to arrive: the earlier behavior answered 200 for both a dropped and a
// stored field, so a status code alone cannot tell them apart.
describe("createTunnelMcpHandler — a refused metadata or paramValues shape writes nothing", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  function durableCounts(store: InMemoryHubStore) {
    const snapshot = store.snapshot();
    return {
      scratchpadNotes: snapshot.scratchpadNotes.length,
      receipts: snapshot.receipts.length,
      approvals: snapshot.approvals.length,
      recipeRunPlans: snapshot.recipeRunPlans.length,
      runEvents: snapshot.runEvents.length
    };
  }

  it.each([
    ["hub_report_tool_issue", { toolName: "hub_x", report: "it broke", metadata: "build 12" }],
    ["hub_report_tool_issue", { toolName: "hub_x", report: "it broke", metadata: null }],
    ["hub_plan_recipe_run", { slug: "governed-release-review", paramValues: ["main"] }],
    ["hub_plan_recipe_run", { slug: "governed-release-review", paramValues: null }]
  ] as const)("%s leaves notes, receipts, approvals, plans and run events untouched for %j", async (tool, input) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = durableCounts(store);
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { ...SCOPE, ...input } }
    });

    expect(response.status).toBe(400);
    expect(durableCounts(store)).toEqual(before);
  });

  it("hub_report_tool_issue stores the object metadata it accepts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: {
        tool: "hub_report_tool_issue",
        input: { ...SCOPE, toolName: "hub_x", report: "it broke", metadata: { build: "12", attempt: 2 } }
      }
    });

    expect(response.status).toBe(200);
    const answered = (response.body as { result: { issue: { id: string; metadata?: Record<string, unknown> } } }).result.issue;
    expect(answered.metadata).toMatchObject({ build: "12", attempt: 2 });
    const stored = store.snapshot().scratchpadNotes.find((note) => note.id === answered.id);
    expect(stored?.metadata).toMatchObject({ build: "12", attempt: 2 });
  });
});

// Stdio declares `idempotencyKey` as a string. The tunnel read it with a helper that turned any
// non-string into "absent", so a numeric key ran the write without the replay key it was sent with.
describe("createTunnelMcpHandler — idempotencyKey is a typed caller error", () => {
  const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  it.each(
    ([
      ["hub_report_tool_issue", { toolName: "hub_x", report: "it broke" }],
      ["hub_invoke_tool", { toolName: "hub.list_projects" }],
      ["hub_plan_recipe_run", { slug: "governed-release-review" }]
    ] as const).flatMap(([tool, base]) =>
      ([["a number", 7], ["null", null], ["an object", { a: 1 }], ["a boolean", true]] as const)
        .map(([label, value]) => [tool, base, label, value] as const)
    )
  )("%s answers idempotencyKey as %s with 400 INVALID_TOOL_INPUT and writes nothing", async (tool, base, _label, value) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({
      headers: { authorization: AUTH },
      body: { tool, input: { ...SCOPE, ...base, idempotencyKey: value } }
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ ok: false, code: "INVALID_TOOL_INPUT", retryable: false });
    expect((response.body as { error: string }).error).toBe("idempotencyKey must be a string.");
    expect(store.snapshot()).toEqual(before);
  });

  it("hub_report_tool_issue still files an issue with a string idempotencyKey or none", async () => {
    for (const extra of [{ idempotencyKey: "issue-key-1" }, { idempotencyKey: "" }, {}]) {
      const store = new InMemoryHubStore(createDemoDataset());
      const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
      const response = await handler({
        headers: { authorization: AUTH },
        body: { tool: "hub_report_tool_issue", input: { ...SCOPE, toolName: "hub_x", report: "it broke", ...extra } }
      });
      expect(response.status).toBe(200);
    }
  });
});


describe("independent idempotency preservation", () => {
  it.each(["issue-key-1", " issue key "])("preserves actual replay for %s", async (idempotencyKey) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const request = { headers: { authorization: AUTH }, body: { tool: "hub_report_tool_issue", input: {workspaceId:"ws_demo",projectId:"proj_serai",actorId:"agent_codex",toolName:"hub_x", report:"it broke",idempotencyKey} } };
    const first = await handler(request);
    const after = structuredClone(store.snapshot());
    const second = await handler(request);
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    expect(store.snapshot().scratchpadNotes).toEqual(after.scratchpadNotes);
    expect(store.snapshot().receipts).toEqual(after.receipts);
  });
});
