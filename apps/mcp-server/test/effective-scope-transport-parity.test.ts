import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  createHubToken,
  InMemoryHubStore,
  type ContextBundle,
  type ContextBundleInput,
  type HubDataset,
  type RefreshHandle
} from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";
import { resetMcpStdioRepoBindingCache } from "../src/repo-binding.js";
import type { TunnelOAuthConfig } from "../src/oauth.js";
import type { DeferredToolEntry } from "../src/tool-loader.js";

const SECRET = "sec-02-transport-parity-secret";
const CONFIG: TunnelOAuthConfig = { jwtSecret: SECRET, required: true };
const ENV_KEYS = [
  "SERAI_RUNTIME_MODE",
  "SERAI_HUB_TOKEN_SECRET",
  "SERAI_HUB_TOKEN",
  "SERAI_ALLOW_UNAUTHENTICATED_HUB",
  "SERAI_MCP_SURFACE",
  "SERAI_REPO_ROOT",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY"
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_HUB_TOKEN_SECRET = SECRET;
process.env.SERAI_HUB_TOKEN = "";
process.env.SERAI_ALLOW_UNAUTHENTICATED_HUB = "";
process.env.SERAI_MCP_SURFACE = "claude-desktop";
process.env.SERAI_REPO_ROOT = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";

const context = await import("../src/server-context.js");
const { executeToolEntry, jsonResponse, getRuntimeStoreExtras } = context;
const runtimeStoreExtras = getRuntimeStoreExtras();
const originalRefresh = runtimeStoreExtras.refresh;
const originalPrepareRefresh = runtimeStoreExtras.prepareRefresh;
const originalCommitRefresh = runtimeStoreExtras.commitRefresh;
const createdRoots: string[] = [];

function token(input: { userId?: string; scopeMode?: "project" | "workspace-global" } = {}): string {
  return createHubToken({
    secret: SECRET,
    userId: input.userId ?? "user_avenox",
    workspaceId: "ws_demo",
    actorId: "agent_codex",
    enrollmentId: "enroll_codex_demo",
    scopeMode: input.scopeMode,
    expiresInSeconds: 300
  }).token;
}

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "SEC-02 transport parity", inputSchema: {}, handler, options: {} };
}

class RecordingTunnelStore extends InMemoryHubStore {
  refreshCount = 0;
  lastContextInput?: ContextBundleInput;

  async refresh(): Promise<void> {
    this.refreshCount += 1;
  }

  getContext(input: ContextBundleInput): ContextBundle {
    this.lastContextInput = input;
    return super.getContext(input);
  }
}

beforeEach(() => {
  resetMcpStdioRepoBindingCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-09-08T00:00:00Z");
  process.env.SERAI_HUB_TOKEN_SECRET = SECRET;
  process.env.SERAI_HUB_TOKEN = "";
  process.env.SERAI_ALLOW_UNAUTHENTICATED_HUB = "";
  process.env.SERAI_MCP_SURFACE = "claude-desktop";
  process.env.SERAI_REPO_ROOT = "";
  runtimeStoreExtras.refresh = vi.fn(async () => undefined);
  vi.clearAllMocks();
});

afterEach(() => {
  resetMcpStdioRepoBindingCache();
  runtimeStoreExtras.prepareRefresh = originalPrepareRefresh;
  runtimeStoreExtras.commitRefresh = originalCommitRefresh;
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

afterAll(() => {
  runtimeStoreExtras.refresh = originalRefresh;
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("SEC-02 effective scope transport parity", () => {
  it("derives the same durable actor project for omitted HTTP and stdio project input", async () => {
    let stdioProjectId: unknown;
    const stdioHandler = vi.fn(async (input: Record<string, unknown>) => {
      stdioProjectId = input.projectId;
      return jsonResponse({ projectId: input.projectId });
    });
    await executeToolEntry("hub_list_goals", entry(stdioHandler), {
      surface: "codex",
      hubToken: token()
    });

    const tunnelStore = new RecordingTunnelStore(createDemoDataset());
    const tunnelHandler = createTunnelMcpHandler({ store: tunnelStore, config: CONFIG, enableLegacyContextBundle: true });
    const response = await tunnelHandler({
      headers: { authorization: `Bearer ${token()}` },
      body: { tool: "hub_get_context", input: { task: "SEC-02 parity" } }
    });

    expect(response.status).toBe(200);
    expect(stdioProjectId).toBe("proj_serai");
    expect(tunnelStore.lastContextInput?.projectId).toBe("proj_serai");
  });

  it("rejects a durable project mismatch before refresh on both HTTP and stdio", async () => {
    const stdioHandler = vi.fn(async () => jsonResponse({ shouldNotRun: true }));
    const stdioRefresh = vi.mocked(runtimeStoreExtras.refresh!);
    await expect(executeToolEntry("hub_list_goals", entry(stdioHandler), {
      surface: "codex",
      projectId: "proj_avenoxos",
      hubToken: token()
    })).rejects.toThrow(/project mismatch/i);

    const tunnelStore = new RecordingTunnelStore(createDemoDataset());
    const tunnelHandler = createTunnelMcpHandler({ store: tunnelStore, config: CONFIG, enableLegacyContextBundle: true });
    const response = await tunnelHandler({
      headers: { authorization: `Bearer ${token()}` },
      body: { tool: "hub_get_context", input: { task: "SEC-02 parity", projectId: "proj_avenoxos" } }
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/project mismatch/i);
    expect(stdioRefresh).not.toHaveBeenCalled();
    expect(tunnelStore.refreshCount).toBe(0);
    expect(stdioHandler).not.toHaveBeenCalled();
  });

  it("refuses a project binding change observed during HTTP kernel hydration before context is read", async () => {
    class RebindingTunnelStore extends RecordingTunnelStore {
      async refresh(): Promise<void> {
        await super.refresh();
        // Model a newly applied authoritative kernel after the enrollment point read.
        // Use the real in-memory store and resolver; only the refresh boundary changes state.
        this.dataset.actors.find((actor) => actor.id === "agent_codex")!.projectId = "proj_avenoxos";
      }
    }
    const store = new RebindingTunnelStore(createDemoDataset());
    const handler = createTunnelMcpHandler({ store, config: CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: `Bearer ${token()}` },
      body: { tool: "hub_get_context", input: { task: "Observe a changed principal binding" } }
    });

    expect(response.status).toBe(400);
    expect(String((response.body as { error: string }).error)).toMatch(/project.*binding.*changed/i);
    expect(store.refreshCount).toBeGreaterThan(0);
    expect(store.lastContextInput).toBeUndefined();
  });

  it.each(["project-unbound", "global-capability", "disabled-seat"] as const)("refuses refreshed %s loss before HTTP context dispatch", async (change) => {
    const dataset = authorityFixture(change);
    class ChangingTunnelStore extends RecordingTunnelStore {
      async refresh(): Promise<void> {
        await super.refresh();
        applyAuthorityChange(this.dataset, change);
      }
    }
    const store = new ChangingTunnelStore(dataset);
    const handler = createTunnelMcpHandler({ store, config: CONFIG, enableLegacyContextBundle: true });
    const response = await handler({
      headers: { authorization: `Bearer ${token({ userId: "user_ayse", scopeMode: change === "global-capability" ? "workspace-global" : "project" })}` },
      body: { tool: "hub_get_context", input: {
        projectId: "proj_serai", task: "Observe current principal authority",
        projectSource: "repo-binding" // Request text cannot turn HTTP into a filesystem principal.
      } }
    });
    expect(response.status).toBe(400);
    expect(store.refreshCount).toBe(1);
    expect(store.lastContextInput).toBeUndefined();
    if (change === "global-capability") {
      expect((response.body as { error: string }).error).toBe("Hub token actor lacks the reviewed workspace-global capability.");
    }
    if (change === "project-unbound") {
      expect((response.body as { error: string }).error).toBe("Hub token durable project binding changed.");
    }
  });

  it.each((["refresh", "prepared"] as const).flatMap((mode) => (
    [
      ["project", 1], ["project", 2], ["project-unbound", 1], ["project-unbound", 2],
      ["global-capability", 1], ["global-capability", 2], ["disabled-seat", 1], ["disabled-seat", 2]
    ] as const
  ).map(([change, pass]) => ({ mode, change, pass }))))(
    "refuses $change loss applied by stdio $mode pass $pass before calling the real handler",
    async ({ mode, change, pass }) => withAuthorityFixture(change, async (dataset) => {
      let handlerCalls = 0;
      const refreshedSections: string[][] = [];
      installRefreshBoundary(mode, (sections) => {
        refreshedSections.push(sections);
        if (refreshedSections.length === pass) applyAuthorityChange(dataset, change);
      });
      await expect(executeToolEntry("hub_list_goals", entry(async () => {
        handlerCalls += 1;
        return jsonResponse({ shouldNotRun: true });
      }), {
        projectId: "proj_serai",
        projectSource: "repo-binding",
        hubToken: token({ userId: "user_ayse", scopeMode: change === "global-capability" ? "workspace-global" : "project" })
      })).rejects.toThrow(change === "project" || change === "project-unbound" ? /project.*binding changed/i
        : change === "global-capability" ? /lacks the reviewed workspace-global capability/i : /no active (?:access|workspace role)/i);
      expect(refreshedSections).toHaveLength(pass);
      expect(refreshedSections[0]).toEqual(["kernel"]);
      expect(handlerCalls).toBe(0);
    })
  );

  it.each(["refresh", "prepared"] as const)("retains live filesystem project authority after %s removes the actor pin", async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "serai-principal-bound-"));
    createdRoots.push(root);
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({
      schemaVersion: 1, workspace: "ws_demo", project: "proj_serai"
    }));
    process.env.SERAI_REPO_ROOT = root;
    process.env.SERAI_MCP_SURFACE = "codex";
    await withAuthorityFixture("project-unbound", async (dataset) => {
      let handlerScope: Record<string, unknown> | undefined;
      installRefreshBoundary(mode, () => applyAuthorityChange(dataset, "project-unbound"));
      await executeToolEntry("hub_list_goals", entry(async (input) => {
        handlerScope = input;
        return jsonResponse({ projectId: input.projectId });
      }), {
        hubToken: token({ userId: "user_ayse" }),
        projectSource: "request" // Neither direction of the provenance choice comes from input.
      });
      expect(dataset.actors.find((actor) => actor.id === "agent_codex")!.projectId).toBeUndefined();
      expect(handlerScope).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
    });
  });

  it.each(["refresh", "prepared"] as const)("refuses JWT identity setup when %s observes a disabled seat", async (mode) => {
    await withAuthorityFixture("disabled-seat", async (dataset) => {
      let handlerCalls = 0;
      installRefreshBoundary(mode, () => applyAuthorityChange(dataset, "disabled-seat"));
      await expect(executeToolEntry("hub_identify_agent", entry(async () => {
        handlerCalls += 1;
        return jsonResponse({ shouldNotRun: true });
      }), { hubToken: token({ userId: "user_ayse" }) })).rejects.toThrow(/no active (?:access|workspace role)/i);
      expect(handlerCalls).toBe(0);
    });
  });

  it.each(["refresh", "prepared"] as const)("preserves the no-JWT identity setup exemption with %s", async (mode) => {
    process.env.SERAI_ALLOW_UNAUTHENTICATED_HUB = "1";
    await withAuthorityFixture("disabled-seat", async (dataset) => {
      let handlerCalls = 0;
      installRefreshBoundary(mode, () => applyAuthorityChange(dataset, "disabled-seat"));
      await executeToolEntry("hub_identify_agent", entry(async (input) => {
        handlerCalls += 1;
        return jsonResponse({ actorId: input.actorId });
      }), { workspaceId: "ws_demo", actorId: "agent_codex" });
      expect(dataset.members.find((member) => member.userId === "user_ayse")!.status).toBe("disabled");
      expect(handlerCalls).toBe(1);
    });
  });
});

type AuthorityChange = "project" | "project-unbound" | "global-capability" | "disabled-seat";

function authorityFixture(change: AuthorityChange): HubDataset {
  const dataset = createDemoDataset();
  const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
  actor.ownerId = "user_ayse";
  dataset.agentEnrollments.find((item) => item.id === "enroll_codex_demo")!.claimedBy = "user_ayse";
  if (change === "global-capability") actor.capabilities.push("workspace-global");
  return dataset;
}

/** Synthetic authoritative refresh results, applied to the real in-memory store. */
function applyAuthorityChange(dataset: HubDataset, change: AuthorityChange): void {
  const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
  if (change === "project") actor.projectId = "proj_avenoxos";
  if (change === "project-unbound") actor.projectId = undefined;
  if (change === "global-capability") actor.capabilities = actor.capabilities.filter((item) => item !== "workspace-global");
  if (change === "disabled-seat") dataset.members.find((item) => item.userId === "user_ayse")!.status = "disabled";
}

async function withAuthorityFixture(change: AuthorityChange, run: (dataset: HubDataset) => Promise<void>): Promise<void> {
  const dataset = context.getRuntimeStore().snapshot();
  const previous = structuredClone({ actors: dataset.actors, members: dataset.members, agentEnrollments: dataset.agentEnrollments });
  const fixture = authorityFixture(change);
  dataset.actors = fixture.actors;
  dataset.members = fixture.members;
  dataset.agentEnrollments = fixture.agentEnrollments;
  try {
    await run(dataset);
  } finally {
    dataset.actors = previous.actors;
    dataset.members = previous.members;
    dataset.agentEnrollments = previous.agentEnrollments;
  }
}

/** Apply synthetic current kernels through both real transport hydration paths, never a context frame. */
function installRefreshBoundary(mode: "refresh" | "prepared", onApplied: (sections: string[]) => void): void {
  runtimeStoreExtras.refresh = async (_scope, options) => onApplied([...(options?.sections ?? [])]);
  if (mode !== "prepared") return;
  runtimeStoreExtras.prepareRefresh = async (scope = {}, options = {}): Promise<RefreshHandle> => {
    const sections = options.sections ?? [];
    const scopeKey = JSON.stringify(scope);
    const fetchedAt = new Date().toISOString();
    return {
      scopeKey, sections, plannedFacets: sections,
      freshnessPolicyGeneration: 0, freshnessInvalidationGenerations: [], fetchedAt,
      prepared: { scopeKey, sections, fetchedAt, payload: {} }
    };
  };
  runtimeStoreExtras.commitRefresh = (handle) => onApplied([...handle.sections]);
}
