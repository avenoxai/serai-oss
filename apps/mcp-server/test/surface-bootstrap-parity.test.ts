import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  countTokens,
  createDemoDataset,
  InMemoryHubStore,
  type ComposioAdapter,
  type ToolCatalogEntry
} from "@serai/core";
import { afterAll, describe, expect, it } from "vitest";
import {
  createTunnelMcpHandler,
  invokeGovernedTransportTool,
  MANAGED_AGENT_SURFACE,
  tunnelToolExposure
} from "../src/http.js";
import { HUB_TOOL_DOMAIN_MAP } from "../src/tool-domains.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";
import {
  availableTransportCapability,
  createTransportCapabilitySet,
  unavailableTransportCapability
} from "../src/tool-loader.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(packageRoot, "../..");
const cliEntry = resolve(workspaceRoot, "apps/cli/src/index.ts");
const cliTsconfig = resolve(workspaceRoot, "apps/cli/tsconfig.source.json");
const tsxLoader = pathToFileURL(resolve(packageRoot, "node_modules/tsx/dist/loader.mjs")).href;
const mcpRepoRoot = mkdtempSync(join(tmpdir(), "serai-surface-parity-repo-"));
mkdirSync(join(mcpRepoRoot, ".git"));
mkdirSync(join(mcpRepoRoot, ".serai"));
writeFileSync(join(mcpRepoRoot, ".serai", "config.json"), `${JSON.stringify({
  workspace: "ws_demo",
  project: "proj_serai",
  schemaVersion: 1
}, null, 2)}\n`);

afterAll(() => {
  rmSync(mcpRepoRoot, { recursive: true, force: true });
});

const STATIC_CONFIG: TunnelOAuthConfig = {
  staticToken: "surface-parity-token",
  staticWorkspaceId: "ws_demo",
  staticActorId: "agent_codex",
  required: true
};
const AUTH = `Bearer ${STATIC_CONFIG.staticToken}`;
const COMMON = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  task: "surface parity bootstrap",
  sessionIntent: "surface parity test",
  include: ["tools"],
  maxFrameTokens: 999999
} as const;
const HTTP_COMMON = {
  workspaceId: COMMON.workspaceId,
  projectId: COMMON.projectId,
  actorId: COMMON.actorId,
  task: COMMON.task,
  sessionIntent: COMMON.sessionIntent,
  include: COMMON.include,
  maxFrameTokens: COMMON.maxFrameTokens
} as const;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

async function runHub(args: string[], env?: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const home = mkdtempSync(join(tmpdir(), "serai-surface-parity-home-"));
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, cliEntry, ...args], {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        TSX_TSCONFIG_PATH: cliTsconfig,
        SERAI_AUTH_MODE: "local",
        SERAI_HUB_TOKEN: "",
        SERAI_HUB_TOKEN_SECRET: "",
        SUPABASE_JWT_SECRET: "",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!settled) {
        settled = true;
        rmSync(home, { recursive: true, force: true });
        reject(new Error(`hub command timed out: ${args.join(" ")}`));
      }
    }, 25_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(home, { recursive: true, force: true });
      resolveResult({ stdout, stderr, code });
    });
  });
}

function parseJson<T>(text: string): T {
  return JSON.parse(text) as T;
}

function parseMcpText<T>(result: { content?: Array<{ text?: string }> }): T {
  return parseJson<T>(result.content?.[0]?.text ?? "{}");
}

async function withMcpClient<T>(fn: (client: { callTool(input: unknown): Promise<unknown>; close(): Promise<void> }) => Promise<T>): Promise<T> {
  const previousEnv = {
    SERAI_MCP_NO_AUTOSTART: process.env.SERAI_MCP_NO_AUTOSTART,
    SERAI_AUTH_MODE: process.env.SERAI_AUTH_MODE,
    SERAI_HUB_TOKEN: process.env.SERAI_HUB_TOKEN,
    SERAI_HUB_TOKEN_SECRET: process.env.SERAI_HUB_TOKEN_SECRET,
    SUPABASE_JWT_SECRET: process.env.SUPABASE_JWT_SECRET,
    SERAI_RUNTIME_MODE: process.env.SERAI_RUNTIME_MODE,
    SERAI_CONTEXT_CACHE_PATH: process.env.SERAI_CONTEXT_CACHE_PATH,
    SERAI_REPO_ROOT: process.env.SERAI_REPO_ROOT,
    SUPABASE_URL: process.env.SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
  };
  process.env.SERAI_MCP_NO_AUTOSTART = "1";
  process.env.SERAI_AUTH_MODE = "local";
  process.env.SERAI_HUB_TOKEN = "";
  process.env.SERAI_HUB_TOKEN_SECRET = "";
  process.env.SUPABASE_JWT_SECRET = "";
  process.env.SERAI_RUNTIME_MODE = "demo";
  process.env.SERAI_CONTEXT_CACHE_PATH = "off";
  process.env.SERAI_REPO_ROOT = mcpRepoRoot;
  process.env.SUPABASE_URL = "";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "";
  let client: { callTool(input: unknown): Promise<unknown>; close(): Promise<void> } | undefined;
  let server: { connect(transport: unknown): Promise<void>; close(): Promise<void> } | undefined;
  try {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const mod = await import("../src/index.js") as { server: { connect(transport: unknown): Promise<void>; close(): Promise<void> } };
    server = mod.server;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "surface-parity-client", version: "0.0.0" }) as { callTool(input: unknown): Promise<unknown>; close(): Promise<void> };
    await (client as unknown as { connect(transport: unknown): Promise<void> }).connect(clientTransport);
    return await fn(client);
  } finally {
    if (client) await client.close();
    if (server) await server.close();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function cliSessionStart() {
  const result = await runHub([
    "session-start",
    "--json",
    "--workspace", COMMON.workspaceId,
    "--project", COMMON.projectId,
    "--actor", COMMON.actorId,
    "--surface", COMMON.surface,
    "--task", COMMON.task,
    "--intent", COMMON.sessionIntent,
    "--session", "session_surface_cli",
    "--include", "tools",
    "--maxFrameTokens", String(COMMON.maxFrameTokens),
    "--noExternalMemory"
  ]);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  return parseJson<Record<string, any>>(result.stdout);
}

async function cliContextFrame() {
  const result = await runHub([
    "context-frame",
    "--json",
    "--workspace", COMMON.workspaceId,
    "--project", COMMON.projectId,
    "--actor", COMMON.actorId,
    "--surface", COMMON.surface,
    "--task", COMMON.task,
    "--intent", COMMON.sessionIntent,
    "--lifecycle", "session-start",
    "--include", "tools",
    "--maxFrameTokens", String(COMMON.maxFrameTokens),
    "--noExternalMemory"
  ]);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  return parseJson<Record<string, any>>(result.stdout);
}

async function cliCompactContextFrame() {
  const result = await runHub([
    "context-frame",
    "--json",
    "--workspace", COMMON.workspaceId,
    "--project", COMMON.projectId,
    "--actor", COMMON.actorId,
    "--surface", COMMON.surface,
    "--task", COMMON.task,
    "--intent", COMMON.sessionIntent,
    "--lifecycle", "session-start",
    "--include", "tools",
    "--maxFrameTokens", String(COMMON.maxFrameTokens),
    "--purpose", "gate",
    "--compact",
    "--noExternalMemory"
  ]);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  return parseJson<Record<string, any>>(result.stdout);
}

async function mcpSessionStart() {
  return await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "hub_session_start",
      arguments: {
        ...COMMON,
        sessionId: "session_surface_mcp",
        noExternalMemory: true
      }
    });
    return parseMcpText<Record<string, any>>(result as { content?: Array<{ text?: string }> });
  });
}

// L4b: below the structured frame's own floor, so BOTH transports must degrade
// `recommendedToolSets` to the names-only floor and report the identical trim diagnostic.
// Before the fix the tunnel attached the full, unbudgeted list and no diagnostic at all.
const TIGHT_MAX_FRAME_TOKENS = 700;

async function mcpSessionStartTightlyCapped() {
  return await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "hub_session_start",
      arguments: {
        ...COMMON,
        maxFrameTokens: TIGHT_MAX_FRAME_TOKENS,
        sessionId: "session_surface_mcp_capped",
        noExternalMemory: true
      }
    });
    return parseMcpText<Record<string, any>>(result as { content?: Array<{ text?: string }> });
  });
}

async function httpSessionStartTightlyCapped() {
  const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
  const response = await handler({
    headers: { authorization: AUTH },
    body: {
      method: "tools/call",
      params: {
        name: "hub_session_start",
        arguments: {
          ...HTTP_COMMON,
          maxFrameTokens: TIGHT_MAX_FRAME_TOKENS,
          sessionId: "session_surface_http_capped"
        }
      }
    }
  });
  expect(response.status).toBe(200);
  return (response.body as { result: Record<string, any> }).result;
}

async function mcpContextFrame() {
  return await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "hub_get_context_frame",
      arguments: {
        ...COMMON,
        lifecycle: "session-start",
        noExternalMemory: true
      }
    });
    return parseMcpText<{ frame: Record<string, any>; receipt: Record<string, any> }>(result as { content?: Array<{ text?: string }> });
  });
}

async function mcpCompactContextFrame() {
  return await withMcpClient(async (client) => {
    const result = await client.callTool({
      name: "hub_get_context_frame",
      arguments: {
        ...COMMON,
        framePurpose: "gate",
        compact: true,
        noExternalMemory: true
      }
    });
    return parseMcpText<{ frame: Record<string, any>; receipt: Record<string, any> }>(result as { content?: Array<{ text?: string }> });
  });
}

async function httpSessionStart() {
  const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
  const response = await handler({
    headers: { authorization: AUTH },
    body: {
      method: "tools/call",
      params: {
        name: "hub_session_start",
        arguments: {
          ...HTTP_COMMON,
          sessionId: "session_surface_http"
        }
      }
    }
  });
  expect(response.status).toBe(200);
  return (response.body as { result: Record<string, any> }).result;
}

async function httpContextFrame() {
  const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
  const response = await handler({
    headers: { authorization: AUTH },
    body: {
      tool: "hub_get_context_frame",
      input: {
        ...HTTP_COMMON
      }
    }
  });
  expect(response.status).toBe(200);
  return (response.body as { result: { frame: Record<string, any>; receipt: Record<string, any> } }).result;
}

async function httpCompactContextFrame() {
  const handler = createTunnelMcpHandler({ store: new InMemoryHubStore(createDemoDataset()), config: STATIC_CONFIG });
  const response = await handler({
    headers: { authorization: AUTH },
    body: {
      tool: "hub_get_context_frame",
      input: {
        ...HTTP_COMMON,
        framePurpose: "gate",
        compact: true
      }
    }
  });
  expect(response.status).toBe(200);
  return (response.body as { result: { frame: Record<string, any>; receipt: Record<string, any> } }).result;
}

function normalizeSession(payload: Record<string, any>) {
  return {
    sessionId: payload.session?.id,
    sessionSource: payload.session?.source,
    actorId: payload.identity?.actor?.id,
    actorRole: payload.identity?.actorAccess?.role,
    contractActorId: payload.identity?.contract?.actorId,
    frameVersion: payload.frame?.version,
    workspaceId: payload.frame?.scope?.workspaceId,
    projectId: payload.frame?.scope?.projectId,
    frameActorId: payload.frame?.scope?.actorId,
    surface: payload.frame?.scope?.surface,
    lifecycle: payload.frame?.scope?.lifecycle,
    intentActive: payload.frame?.intent?.active,
    intentText: payload.frame?.intent?.text,
    includedTools: Array.isArray(payload.frame?.included?.tools),
    decision: payload.sessionStart?.decision,
    suggestedContextTool: payload.sessionStart?.suggestedContextCall?.tool,
    recommendedToolSets: Array.isArray(payload.recommendedToolSets),
    receiptTool: payload.receipt?.toolName
  };
}

function normalizeFrame(frame: Record<string, any>) {
  return {
    frameVersion: frame.version,
    workspaceId: frame.scope?.workspaceId,
    projectId: frame.scope?.projectId,
    frameActorId: frame.scope?.actorId,
    surface: frame.scope?.surface,
    lifecycle: frame.scope?.lifecycle,
    intentActive: frame.intent?.active,
    intentText: frame.intent?.text,
    includedTools: Array.isArray(frame.included?.tools)
  };
}

function normalizeCompactFrame(frame: Record<string, any>) {
  return {
    frameVersion: frame.version,
    purpose: frame.purpose,
    hasContextSnapshotId: typeof frame.contextSnapshotId === "string",
    hasContractHash: typeof frame.contractHash === "string",
    hasStateHash: typeof frame.stateHash === "string",
    carriesContractHash: frame.text?.includes(`contract=${frame.contractHash}`),
    carriesStateHash: frame.text?.includes(`state=${frame.stateHash}`),
    carriesGovernanceRule: frame.text?.includes("hub invoke-tool"),
    maxTokens: frame.diagnostics?.budget?.maxTokens,
    bodyTokens: frame.diagnostics?.budget?.bodyTokens,
    overBudget: frame.diagnostics?.budget?.overBudget
  };
}

function governedCapabilityStore() {
  const dataset = createDemoDataset();
  const tool: ToolCatalogEntry = {
    id: "tool_surface_capability_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "SURFACE_CAPABILITY_READ",
    name: "surface.capability_read",
    namespace: "surface",
    description: "Read fixture for governed invocation capability-set parity.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { probe: "string?" }
  };
  dataset.tools.push(tool);
  return new InMemoryHubStore(dataset);
}

describe("surface bootstrap parity", () => {
  it("pins governed invocation semantics to the configured capability set, not the transport dispatcher", async () => {
    const adapter: ComposioAdapter = {
      executeTool: async (input) => ({
        successful: true,
        data: { ok: true, toolSlug: input.toolSlug, arguments: input.arguments }
      })
    };
    const sharedCapabilities = createTransportCapabilitySet({
      transport: "stdio",
      composioAdapter: availableTransportCapability(adapter),
      credentialResolver: availableTransportCapability(async () => "test-only-credential")
    });
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: MANAGED_AGENT_SURFACE
    } as const;
    const args = {
      toolName: "surface.capability_read",
      toolInput: { probe: "same configured set" },
      enrichment: { mode: "off" }
    };

    const first = await invokeGovernedTransportTool({
      store: governedCapabilityStore(),
      scope,
      args,
      capabilities: sharedCapabilities
    });
    const second = await invokeGovernedTransportTool({
      store: governedCapabilityStore(),
      scope,
      args,
      capabilities: sharedCapabilities
    });
    const semanticResult = (result: any) => ({
      decision: result.decision,
      output: result.output,
      receiptStatus: result.receipt?.status,
      executorBackend: result.receipt?.metadata?.executorBackend,
      executorOutcome: result.receipt?.metadata?.executorOutcome
    });
    expect(semanticResult(first)).toEqual(semanticResult(second));
    expect(first.decision).toBe("executed");

    const connectorAbsent = await invokeGovernedTransportTool({
      store: governedCapabilityStore(),
      scope,
      args,
      capabilities: createTransportCapabilitySet({
        transport: "http-tunnel",
        composioAdapter: unavailableTransportCapability(
          "This comparison root intentionally has no connector authorization."
        ),
        credentialResolver: availableTransportCapability(async () => "test-only-credential")
      })
    });
    expect(connectorAbsent.decision).toBe("failed");
    expect(connectorAbsent.output?.reason).toContain("http-tunnel has no Composio adapter");
    expect(connectorAbsent.receipt?.status).toBe("failed");
  });

  it("normalizes session-start parity across CLI, MCP stdio, and HTTP tunnel", async () => {
    const cli = normalizeSession(await cliSessionStart());
    const mcp = normalizeSession(await mcpSessionStart());
    const http = normalizeSession(await httpSessionStart());

    const shared = {
      actorId: "agent_codex",
      actorRole: "owner",
      contractActorId: "agent_codex",
      frameVersion: "context-frame.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      frameActorId: "agent_codex",
      lifecycle: "session-start",
      intentActive: true,
      intentText: COMMON.sessionIntent,
      includedTools: true,
      decision: "allow",
      suggestedContextTool: "hub_get_context_frame"
    };
    expect(cli).toMatchObject({ ...shared, surface: "codex" });
    expect(mcp).toMatchObject({ ...shared, surface: "codex" });
    expect(http).toMatchObject({ ...shared, surface: MANAGED_AGENT_SURFACE });

    expect(cli).toMatchObject({ sessionId: "session_surface_cli", sessionSource: "flag" });
    expect(mcp).toMatchObject({ sessionId: "session_surface_mcp", sessionSource: "flag" });
    expect(http).toMatchObject({ sessionId: "session_surface_http", sessionSource: "flag" });

    expect(cli.recommendedToolSets).toBe(false);
    expect(cli.receiptTool).toBeUndefined();
    expect(mcp).toMatchObject({ recommendedToolSets: true, receiptTool: "hub_session_start" });
    expect(http).toMatchObject({ recommendedToolSets: true, receiptTool: "hub_session_start" });
  });

  it("normalizes the session-start recommendedToolSets wire budget across MCP stdio and HTTP tunnel", async () => {
    const mcp = await mcpSessionStartTightlyCapped();
    const http = await httpSessionStartTightlyCapped();

    const trimOf = (payload: Record<string, any>) =>
      payload.frame?.diagnostics?.budget?.trimmedRecommendedToolSets as Record<string, any> | undefined;

    for (const [label, payload] of [["mcp", mcp], ["http", http]] as const) {
      const trim = trimOf(payload);
      expect(trim, `${label} must record the recommendedToolSets trim`).toBeDefined();
      // The floor is names-only across EVERY domain, never a single surviving entry.
      expect(trim!.mode, label).toBe("names-only");
      expect(trim!.after, label).toBe(payload.recommendedToolSets.length);
      expect(trim!.before, label).toBe(payload.recommendedToolSets.length);
      expect(
        (payload.recommendedToolSets as Array<{ toolNames: string[] }>).every((set) => set.toolNames.length === 0),
        label
      ).toBe(true);
    }

    // Each transport recommends what IT can call: stdio its loadable domains, the tunnel only
    // its direct handler-map tools (tunnel-tool-discovery.test.ts). The names-only floor keeps
    // every domain, so the tunnel's list is exactly its callable tools' domains. The trim
    // semantics and compact-frame fallback are shared; each wire cost is checked against its
    // own JSON below.
    const httpCallableDomains = new Set(tunnelToolExposure(false).callableTools
      .map((name) => HUB_TOOL_DOMAIN_MAP[name] ?? "invocations"));
    expect(new Set((http.recommendedToolSets as Array<{ domain: string }>).map((set) => set.domain)))
      .toEqual(httpCallableDomains);
    expect(http.frameFallback?.reason).toBe(mcp.frameFallback?.reason);
    expect(http.frameFallback?.requestedMaxFrameTokens).toBe(TIGHT_MAX_FRAME_TOKENS);
    // Size-dependent fields (counts, token costs and whether the smaller list still overflows
    // the cap) are verified per transport; the trim mode and reason must match.
    const comparable = ({
      frameWireTokens: _frame, combinedWireTokens: _combined, before: _before, after: _after,
      tokens: _tokens, tokensBefore: _tokensBefore, atFloor: _atFloor, ...rest
    }: Record<string, any>) => rest;
    expect(comparable(trimOf(http)!)).toEqual(comparable(trimOf(mcp)!));
    for (const payload of [mcp, http]) {
      const trim = trimOf(payload)!;
      expect(trim.tokens).toBe(countTokens(JSON.stringify(payload.recommendedToolSets), "mixed"));
      expect(trim.atFloor === true).toBe(trim.combinedWireTokens > TIGHT_MAX_FRAME_TOKENS);
    }
    for (const payload of [mcp, http]) {
      const trim = trimOf(payload)!;
      expect(trim.frameWireTokens).toBe(countTokens(JSON.stringify(payload.frame), "mixed"));
      expect(trim.combinedWireTokens).toBe(trim.frameWireTokens + countTokens(JSON.stringify(payload.recommendedToolSets), "mixed"));
      expect(payload.frame.diagnostics.wireTokens).toBe(countTokens(JSON.stringify(payload), "mixed"));
    }
  });

  it("does not persist skill offers when a diagnostics fallback hides the frame hints", async () => {
    const task = "close out with skill forge";
    const httpStore = new InMemoryHubStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store: httpStore, config: STATIC_CONFIG });
    const httpCall = async (sessionId: string, maxFrameTokens: number) => {
      const response = await handler({
        headers: { authorization: AUTH },
        body: { method: "tools/call", params: { name: "hub_session_start", arguments: {
          ...HTTP_COMMON, task, sessionId, maxFrameTokens, noExternalMemory: true
        } } }
      });
      expect(response.status).toBe(200);
      return (response.body as { result: Record<string, any> }).result;
    };
    const baseline = await httpCall("session_http_hint_baseline", 999_999);
    expect(baseline.frame.untrustedEvidence.length).toBeGreaterThan(0);
    const cap = baseline.frame.diagnostics.bodyTokens + 100;
    const http = await httpCall("session_http_hint_fallback", cap);
    expect(http.frame.version).toBe("context-frame.compact.v1");
    expect(http.frameFallback?.reason).toBe("diagnostics-envelope-exceeds-maxFrameTokens");

    const mcp = await withMcpClient(async (client) => {
      const result = await client.callTool({ name: "hub_session_start", arguments: {
        ...COMMON, task, sessionId: "session_mcp_hint_fallback", maxFrameTokens: cap, noExternalMemory: true
      } });
      return parseMcpText<Record<string, any>>(result as { content?: Array<{ text?: string }> });
    });
    expect(mcp.frame.version).toBe("context-frame.compact.v1");
    const { getRuntimeStore } = await import("../src/server-context.js");
    for (const [store, sessionId] of [
      [httpStore, "session_http_hint_fallback"],
      [getRuntimeStore(), "session_mcp_hint_fallback"]
    ] as const) {
      const snapshot = store.snapshot();
      const event = snapshot.hookEvents.find((row) => row.sessionId === sessionId && row.eventName === "SessionStart");
      expect(event, sessionId).toBeDefined();
      expect(event?.metadata?.skillHintDelivery).toMatchObject({
        deliveredSkillIds: [],
        channels: { "context-frame": { deliveredSkillIds: [], dropReason: "budget" } }
      });
      expect(snapshot.skillAttributionEvents.filter((row) => row.sessionId === sessionId && row.eventKind === "offer"))
        .toEqual([]);
    }
  });

  it("normalizes context-frame parity across CLI, MCP stdio, and HTTP tunnel", async () => {
    const cli = normalizeFrame(await cliContextFrame());
    const mcpPayload = await mcpContextFrame();
    const httpPayload = await httpContextFrame();
    const mcp = normalizeFrame(mcpPayload.frame);
    const http = normalizeFrame(httpPayload.frame);

    const shared = {
      frameVersion: "context-frame.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      frameActorId: "agent_codex",
      lifecycle: "session-start",
      intentActive: true,
      intentText: COMMON.sessionIntent,
      includedTools: true
    };
    expect(cli).toMatchObject({ ...shared, surface: "codex" });
    expect(mcp).toMatchObject({ ...shared, surface: "codex" });
    expect(http).toMatchObject({ ...shared, surface: MANAGED_AGENT_SURFACE });
    expect(mcpPayload.receipt?.toolName).toBe("hub_get_context_frame");
    expect(httpPayload.receipt?.toolName).toBe("hub_get_context_frame");
  });

  it("normalizes compact context budget semantics across CLI, MCP stdio, and HTTP tunnel", async () => {
    const cli = normalizeCompactFrame(await cliCompactContextFrame());
    const mcpPayload = await mcpCompactContextFrame();
    const httpPayload = await httpCompactContextFrame();
    const mcp = normalizeCompactFrame(mcpPayload.frame);
    const http = normalizeCompactFrame(httpPayload.frame);

    const shared = {
      frameVersion: "context-frame.compact.v1",
      purpose: "gate",
      hasContextSnapshotId: true,
      hasContractHash: true,
      hasStateHash: true,
      carriesContractHash: true,
      carriesStateHash: true,
      carriesGovernanceRule: true,
      maxTokens: 300,
      overBudget: false
    };
    expect(cli).toMatchObject(shared);
    expect(mcp).toMatchObject(shared);
    expect(http).toMatchObject(shared);
    expect(cli.bodyTokens).toBeLessThanOrEqual(cli.maxTokens);
    expect(mcp.bodyTokens).toBeLessThanOrEqual(mcp.maxTokens);
    expect(http.bodyTokens).toBeLessThanOrEqual(http.maxTokens);
    expect(mcpPayload.receipt?.toolName).toBe("hub_get_context_frame");
    expect(httpPayload.receipt?.toolName).toBe("hub_get_context_frame");
  });
});
