// W-36-20 (gptpro-0916 issue 36, Pro §7) — the runtime store is constructed on FIRST USE, not at
// module import.
//
// The safety half of the item matters more than the speed half: deferring CONSTRUCTION must not
// defer any AUTHORIZATION past the point where data is exposed. So this file pins both sides —
// (a) importing the module and publishing the first manifest constructs no store at all, and
// (b) an unauthorized caller is still refused before a handler ever sees a dataset, the
// pre-connect hub-token bootstrap still runs before the transport connects, and a data-bearing
// call builds exactly one store however many callers race for it.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoDataset, createEmptyDataset, createHubToken, InMemoryHubStore, SqliteHubStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeferredToolEntry } from "../src/tool-loader.js";

const SECRET = "test-deferred-runtime-store-secret-not-real";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";

const indexSource = readFileSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), "utf8");

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "deferred-store boundary probe", inputSchema: {}, handler, options: {} };
}

/** A workspace-global token with NO actor claim — the shape the access gate must refuse. */
function actorlessToken(): string {
  return createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId: WORKSPACE_ID,
    scopeMode: "workspace-global",
    expiresInSeconds: 900
  }).token;
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
  vi.stubEnv("SERAI_HOST_COMMAND_ENABLED", "");
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  vi.stubEnv("SERAI_STORE_PATH", "");
  vi.stubEnv("SERAI_STORE_MODE", "");
  vi.stubEnv("SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  vi.stubEnv("SUPABASE_JWT_SECRET", "");
  vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "");
  vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
  vi.stubEnv("SERAI_REPO_ROOT", "");
  vi.stubEnv("SERAI_MCP_SURFACE", "claude-desktop");
  delete process.env.SERAI_MCP_ADVERTISE_FULL_CATALOG;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("deferred runtime-store construction (W-36-20)", () => {
  it("honors the stamped filesystem root's SQLite authority before ambient hosted credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-mcp-authority-"));
    mkdirSync(join(root, ".git")); mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ workspace: "fixture", project: "fixture", localStore: { mode: "sqlite" } }));
    const path = join(root, "hub.sqlite"); new SqliteHubStore(createEmptyDataset(), path).close();
    vi.stubEnv("SERAI_RUNTIME_MODE", ""); vi.stubEnv("SERAI_REPO_ROOT", root); vi.stubEnv("SERAI_MCP_SURFACE", "codex");
    vi.stubEnv("SERAI_STORE_PATH", path); vi.stubEnv("SUPABASE_URL", "https://fixture.invalid"); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"));
    const previousCwd = process.cwd();
    let store: SqliteHubStore | undefined;
    try {
      process.chdir(tmpdir());
      const context = await import("../src/server-context.js");
      expect(context.mcpRuntimeStoreRepositoryRoot()).toBe(root);
      expect(context.mcpRuntimeStoreRepositoryRoot({ SERAI_MCP_SURFACE: "claude-desktop", SERAI_REPO_ROOT: root })).toBeUndefined();
      store = context.getRuntimeStore() as SqliteHubStore;
      expect(store.capabilities.backendKind).toBe("sqlite");
    } finally { process.chdir(previousCwd); store?.close(); rmSync(root, { recursive: true, force: true }); }
  });
  it("keeps import and tools/list deferred with host commands enabled, then constructs once", async () => {
    vi.stubEnv("SERAI_HOST_COMMAND_ENABLED", "1");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const mod = await import("../src/index.js");
    const context = await import("../src/server-context.js");
    expect(context.runtimeStoreConstructionCount()).toBe(0);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mod.server.connect(serverTransport);
    const client = new Client({ name: "enabled-host-deferred-store", version: "0.0.0" });
    try {
      await client.connect(clientTransport);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      expect(context.runtimeStoreConstructionCount()).toBe(0);
      const token = createHubToken({ secret: SECRET, userId: "user_avenox",
        workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
        expiresInSeconds: 900 }).token;
      const handler = vi.fn(async () => context.jsonResponse({ ok: true }));
      await Promise.all(Array.from({ length: 3 }, () => context.executeToolEntry(
        "hub_list_goals", entry(handler),
        { surface: "claude-desktop", hubToken: token, projectId: PROJECT_ID }
      )));
      expect(handler).toHaveBeenCalledTimes(3);
      expect(context.runtimeStoreConstructionCount()).toBe(1);
    } finally {
      await client.close();
      await mod.server.close();
    }
  });

  it("constructs no store when server-context.js is merely imported", async () => {
    const context = await import("../src/server-context.js");
    expect(context.runtimeStoreConstructionCount()).toBe(0);

    // The seed decision, by contrast, is still bound at import time — that timing is load-bearing
    // for hosts that import this module before SERAI_RUNTIME_MODE is set.
    expect(context.runtimeSeed).toBeDefined();
  });

  it("constructs no store when the entrypoint is imported with SERAI_MCP_NO_AUTOSTART=1", async () => {
    await import("../src/index.js");
    const context = await import("../src/server-context.js");
    expect(context.runtimeStoreConstructionCount()).toBe(0);
  });

  it("publishes the first tools/list manifest without constructing a store", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const mod = (await import("../src/index.js")) as {
      server: { connect(transport: unknown): Promise<void>; close(): Promise<void> };
    };
    const context = await import("../src/server-context.js");

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mod.server.connect(serverTransport);
    const client = new Client({ name: "deferred-store", version: "0.0.0" });
    try {
      await client.connect(clientTransport);
      const listed = await client.listTools();
      // The manifest is schema-only: it is derived from the registered tool set, never from
      // workspace data, so nothing about publishing it may touch the store.
      expect(listed.tools.length).toBeGreaterThan(0);
      expect(context.runtimeStoreConstructionCount()).toBe(0);
    } finally {
      await client.close();
      await mod.server.close();
    }
  });

  it("constructs exactly one store on the first data-bearing call, even under concurrency", async () => {
    const context = await import("../src/server-context.js");
    expect(context.runtimeStoreConstructionCount()).toBe(0);

    const token = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      expiresInSeconds: 900
    }).token;

    const handler = vi.fn(async () => context.jsonResponse({ ok: true }));

    await Promise.all(Array.from({ length: 6 }, () => context.executeToolEntry(
      "hub_list_goals",
      entry(handler),
      { surface: "claude-desktop", hubToken: token, projectId: PROJECT_ID }
    )));

    expect(handler).toHaveBeenCalledTimes(6);
    expect(context.runtimeStoreConstructionCount()).toBe(1);
    // Memoized: repeated accessor calls hand back the same instance, never a second store.
    expect(context.getRuntimeStore()).toBe(context.getRuntimeStore());
    expect(context.getRuntimeStoreExtras()).toBe(context.getRuntimeStore());
    expect(context.runtimeStoreConstructionCount()).toBe(1);
  });

  it("refuses an unauthorized caller before any handler data read, and still builds one store", async () => {
    const context = await import("../src/server-context.js");
    const handler = vi.fn(async () => context.jsonResponse({ goals: [{ id: "must_not_render" }] }));
    const receiptsBefore = context.getRuntimeStore().snapshot().receipts.length;
    expect(context.runtimeStoreConstructionCount()).toBe(1);

    await expect(context.executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: actorlessToken()
    })).rejects.toThrow("An authenticated actor is required for scoped MCP tools.");

    // The refusal is the authorization gate, not a handler-side check: the handler never ran and
    // no audit row was appended, so no workspace data was read on the caller's behalf.
    expect(handler).not.toHaveBeenCalled();
    expect(context.getRuntimeStore().snapshot().receipts).toHaveLength(receiptsBefore);
    expect(context.runtimeStoreConstructionCount()).toBe(1);
  });

  it("refuses an unauthorized caller on a cold store, constructing it only for the identity read", async () => {
    const context = await import("../src/server-context.js");
    const handler = vi.fn(async () => context.jsonResponse({ goals: [{ id: "must_not_render" }] }));
    // Cold: nothing has touched the store yet, so the authorization read is what builds it.
    expect(context.runtimeStoreConstructionCount()).toBe(0);

    await expect(context.executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: actorlessToken()
    })).rejects.toThrow("An authenticated actor is required for scoped MCP tools.");

    expect(handler).not.toHaveBeenCalled();
    expect(context.runtimeStoreConstructionCount()).toBe(1);
    const dataset = context.getRuntimeStore().snapshot();
    expect(dataset.receipts).toHaveLength(createDemoDataset().receipts.length);
  });
});

describe("authorization stays ahead of manifest publication (W-36-20)", () => {
  it("resolves the pre-connect hub-token bootstrap before the transport connects", () => {
    // Deferring store construction must not let the agent-enrollment bootstrap — the step that
    // fixes this process's authorized workspace/actor — slide past the point where the first
    // manifest becomes reachable. Pin the order in the entrypoint itself.
    const bootstrapAt = indexSource.indexOf("await ensureMcpHubTokenFromAgentConfig({ store });");
    const connectAt = indexSource.indexOf("await server.connect(transport);");
    expect(bootstrapAt).toBeGreaterThan(-1);
    expect(connectAt).toBeGreaterThan(-1);
    expect(bootstrapAt).toBeLessThan(connectAt);
  });

  it("builds the store for the bootstrap inside the autostart guard, not at module scope", () => {
    // A module-scope construction would re-introduce exactly what W-36-20 removed.
    expect(indexSource).not.toMatch(/^const runtimeStore = /m);
    expect(indexSource).toContain("get store() { return getRuntimeStore(); }");
  });
});

describe("deferred store failure lifecycle", () => {
  it("retains a constructed store when freshness policy setup throws and does not retry setup", async () => {
    const { deferredRuntimeStore } = await import("../src/server-context.js");
    let setupCalls = 0;
    const store = Object.assign(new InMemoryHubStore(createDemoDataset()), {
      setFreshnessPolicy() { setupCalls += 1; throw new Error("fixture policy failure"); }
    });
    let constructions = 0;
    const access = deferredRuntimeStore(() => { constructions += 1; return store; });
    expect(() => access.get()).toThrow(/^fixture policy failure$/);
    expect(access.constructionCount()).toBe(1);
    expect(access.get()).toBe(store);
    expect(access.get()).toBe(store);
    expect(constructions).toBe(1);
    expect(setupCalls).toBe(1);
  });

  it("retries construction after a factory failure without counting a nonexistent store", async () => {
    const { deferredRuntimeStore } = await import("../src/server-context.js");
    const store = new InMemoryHubStore(createDemoDataset());
    let attempts = 0;
    const access = deferredRuntimeStore(() => {
      if (++attempts === 1) throw new Error("fixture construction failure");
      return store;
    });
    expect(() => access.get()).toThrow(/^fixture construction failure$/);
    expect(access.constructionCount()).toBe(0);
    expect(access.get()).toBe(store);
    expect(access.get()).toBe(store);
    expect(attempts).toBe(2);
    expect(access.constructionCount()).toBe(1);
  });
});
