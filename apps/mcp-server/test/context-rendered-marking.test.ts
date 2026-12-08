import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore, type ContextExposureRecord, type HubStore } from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";

// SPSOL-0926 follow-up to #114: a retrieval exposure is marked `rendered` only when the frame the
// caller actually RECEIVED carries the item. The compact card (requested, or the over-budget
// fallback) carries no retrieval items, so marking from the pre-fallback structured frame claimed
// items reached the agent that never did, skewing retrieval learning and the drop counters.

const STATIC_CONFIG: TunnelOAuthConfig = {
  staticToken: "tunnel-test-token",
  staticWorkspaceId: "ws_demo",
  staticActorId: "agent_codex",
  required: true
};
const AUTH = `Bearer ${STATIC_CONFIG.staticToken}`;
// A demo-corpus task that retrieves items, so the exposure rows exist to be (not) marked.
const TASK = "release checklist deploy approval";
const TINY_CAP = 50;
const ROOMY_CAP = 999_999;

type Frame = { version: string; retrieval?: { items: Array<{ sourceKind: string; sourceId: string }> } };

function exposureIds(store: HubStore): Set<string> {
  return new Set(store.snapshot().contextExposures.map((row) => row.id));
}

function exposuresSince(store: HubStore, before: Set<string>): ContextExposureRecord[] {
  return store.snapshot().contextExposures.filter((row) => !before.has(row.id));
}

function uniqueRetrievalRefs(frame: Frame): string[] {
  return [...new Set((frame.retrieval?.items ?? []).map((item) => JSON.stringify([item.sourceKind, item.sourceId])))].sort();
}

function renderedRefs(rows: readonly ContextExposureRecord[]): string[] {
  return rows.filter((row) => row.rendered).map((row) => JSON.stringify([row.itemRef.sourceKind, row.itemRef.sourceId])).sort();
}

describe("HTTP transport marks retrieval exposures rendered only from the returned frame", () => {
  async function callTunnel(store: InMemoryHubStore, tool: string, input: Record<string, unknown>): Promise<Frame> {
    const handler = createTunnelMcpHandler({ store, config: STATIC_CONFIG });
    const response = await handler({ headers: { authorization: AUTH }, body: { tool, input } });
    expect(response.status).toBe(200);
    return (response.body as { result: { frame: Frame } }).result.frame;
  }

  // The defect needs a structured frame that KEPT its retrieval items and was still swapped for the
  // compact card: an explicit compact request, or a session-start cap just under the untrimmed body
  // (the builder trims other sections first, keeps the retrieval items, and the frame still misses
  // the cap). A tiny cap is only a pin: the builder trims retrieval away before the fallback there.
  async function slightlyTightCap(): Promise<number> {
    const roomy = await callTunnel(new InMemoryHubStore(createDemoDataset()), "hub_session_start", {
      projectId: "proj_serai", task: TASK, noExternalMemory: true, maxFrameTokens: ROOMY_CAP
    }) as Frame & { diagnostics: { budget: { bodyTokens: number } } };
    return Math.floor(roomy.diagnostics.budget.bodyTokens * 0.9);
  }

  it.each([
    ["hub_session_start just over its cap", "hub_session_start", "slightly-tight"],
    ["hub_session_start far over its cap (pin)", "hub_session_start", { maxFrameTokens: TINY_CAP }],
    ["hub_get_context_frame far over its cap (pin)", "hub_get_context_frame", { maxFrameTokens: TINY_CAP }],
    ["hub_get_context_frame with compact requested", "hub_get_context_frame", { compact: true }]
  ] as const)("%s returns the compact card and marks nothing rendered", async (_label, tool, extraSpec) => {
    const extra = extraSpec === "slightly-tight" ? { maxFrameTokens: await slightlyTightCap() } : extraSpec;
    const store = new InMemoryHubStore(createDemoDataset());
    const before = exposureIds(store);

    const frame = await callTunnel(store, tool, { projectId: "proj_serai", task: TASK, noExternalMemory: true, ...extra });

    expect(frame.version).toBe("context-frame.compact.v1");
    const rows = exposuresSince(store, before);
    expect(rows.length).toBeGreaterThan(0);
    expect(renderedRefs(rows)).toEqual([]);
  });

  it.each([
    ["hub_session_start", "hub_session_start"],
    ["hub_get_context_frame", "hub_get_context_frame"]
  ])("%s with room for the structured frame still marks exactly its retrieval items rendered", async (_label, tool) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = exposureIds(store);

    const frame = await callTunnel(store, tool, { projectId: "proj_serai", task: TASK, noExternalMemory: true, maxFrameTokens: ROOMY_CAP });

    expect(frame.version).toBe("context-frame.v1");
    const expected = uniqueRetrievalRefs(frame);
    expect(expected.length).toBeGreaterThan(0);
    expect(renderedRefs(exposuresSince(store, before))).toEqual(expected);
  });
});

// The stdio tools run against the process-global demo runtime store. Each call below gets a fresh
// module graph (vi.resetModules), so a fresh demo store and registry: in a shared store every call
// adds receipts that shift retrieval and the frame size, which made a size-sensitive case flaky.
const ENV_KEYS = [
  "SERAI_RUNTIME_MODE",
  "SERAI_AUTH_MODE",
  "SERAI_STORE_PATH",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SUPABASE_JWT_SECRET"
] as const;
const previousEnv = new Map<string, string | undefined>();

describe("stdio context tools mark retrieval exposures rendered only from the returned frame", () => {
  beforeAll(() => {
    for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_AUTH_MODE = "local";
    for (const key of ENV_KEYS.slice(2)) process.env[key] = "";
  });

  afterAll(() => {
    vi.resetModules();
    for (const key of ENV_KEYS) {
      const value = previousEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function callStdio(tool: string, input: Record<string, unknown>): Promise<{ frame: Frame; store: HubStore; before: Set<string> }> {
    vi.resetModules();
    const { getRuntimeStore, toolLoader } = await import("../src/server-context.js");
    const { registerContextTools } = await import("../src/tools/context.js");
    registerContextTools();
    const store = getRuntimeStore();
    const before = exposureIds(store);
    const entry = toolLoader.getEntry(tool);
    expect(entry, `${tool} should be registered`).toBeDefined();
    const response = await entry!.handler({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: TASK,
      noExternalMemory: true,
      ...input
    });
    const parsed = JSON.parse(response.content[0]?.text ?? "{}") as { frame: Frame };
    return { frame: parsed.frame, store, before };
  }

  it.each([
    ["hub_session_start just over its cap", "hub_session_start", "slightly-tight"],
    ["hub_session_start far over its cap (pin)", "hub_session_start", { maxFrameTokens: TINY_CAP }],
    ["hub_get_context_frame far over its cap (pin)", "hub_get_context_frame", { maxFrameTokens: TINY_CAP }],
    ["hub_get_context_frame with compact requested", "hub_get_context_frame", { compact: true }]
  ] as const)("%s returns the compact card and marks nothing rendered", async (_label, tool, extraSpec) => {
    let extra: Record<string, unknown>;
    if (extraSpec === "slightly-tight") {
      const roomy = (await callStdio("hub_session_start", { maxFrameTokens: ROOMY_CAP })).frame as Frame & {
        diagnostics: { budget: { bodyTokens: number } };
      };
      extra = { maxFrameTokens: Math.floor(roomy.diagnostics.budget.bodyTokens * 0.9) };
    } else {
      extra = extraSpec;
    }
    const { frame, store, before } = await callStdio(tool, extra);

    expect(frame.version).toBe("context-frame.compact.v1");
    const rows = exposuresSince(store, before);
    expect(rows.length).toBeGreaterThan(0);
    expect(renderedRefs(rows)).toEqual([]);
  });

  it.each([
    ["hub_session_start", "hub_session_start"],
    ["hub_get_context_frame", "hub_get_context_frame"]
  ])("%s with room for the structured frame still marks exactly its retrieval items rendered", async (_label, tool) => {
    const { frame, store, before } = await callStdio(tool, { maxFrameTokens: ROOMY_CAP });

    expect(frame.version).toBe("context-frame.v1");
    const expected = uniqueRetrievalRefs(frame);
    expect(expected.length).toBeGreaterThan(0);
    expect(renderedRefs(exposuresSince(store, before))).toEqual(expected);
  });
});
