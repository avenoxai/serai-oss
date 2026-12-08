import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRecommendedToolSets, countTokens, createDemoDataset, resolveContextReadRequirements } from "@serai/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyRecommendedToolSetsWireBudget } from "../src/session-start-wire-budget.js";
import { BOOTSTRAP_TOOLS, HUB_TOOL_DOMAIN_MAP } from "../src/tool-domains.js";

// L4 (sptriage-0906): `hub_session_start` attached `recommendedToolSets` to the wire payload
// AFTER the frame had been budgeted against `maxFrameTokens`, so a caller asking for a small
// bootstrap still received the full domain projection while `diagnostics.budget` reported a
// response that was in fact over the requested cap.
//
// L4b (review follow-up) pins the two things the first fix got wrong:
//   1. The FLOOR is names-only across ALL domains — blank `toolNames`, every domain still named
//      — not "keep whichever domain sorts first". Dropping whole entries is a second stage that
//      only runs when names-only still does not fit, and never on the frame-floor path.
//   2. The budget runs on the FINAL wire list. The stdio dispatcher appends a `proxies` entry
//      after the handler returns, so budgeting inside the handler measured a list nobody
//      received; the dispatcher-path cases below exercise that with a real proxy configured.

interface RecommendedToolSet {
  domain: string;
  toolNames: string[];
}

interface RecommendedToolSetsTrim {
  before: number;
  after: number;
  tokens: number;
  tokensBefore: number;
  mode: "names-only" | "names-only+dropped";
  reason: string;
  atFloor?: true;
  frameWireTokens?: number;
  combinedWireTokens?: number;
}

interface SessionStartPayload {
  // Index signature so the fixture satisfies the helper's `Record<string, unknown>` bound while
  // the named fields keep their types through the generic.
  [key: string]: unknown;
  frame: {
    padding?: string;
    diagnostics: {
      bodyTokens?: number;
      wireTokens?: number;
      budget?: {
        maxTokens?: number;
        bodyTokens?: number;
        overBudget?: boolean;
        requested?: { maxFrameTokens?: number };
        trimmedRecommendedToolSets?: RecommendedToolSetsTrim;
      };
    };
  };
  frameFallback?: { reason: string; requestedMaxFrameTokens?: number };
  recommendedToolSets: RecommendedToolSet[];
  sessionStart?: unknown;
  runtime?: unknown;
  receipt?: unknown;
}

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;

function listTokens(sets: RecommendedToolSet[]): number {
  return countTokens(JSON.stringify(sets), "mixed");
}

function frameTokens(payload: SessionStartPayload): number {
  return countTokens(JSON.stringify(payload.frame), "mixed");
}

// Real projection over a FRESH demo dataset — the shape and size the budgeter actually faces.
const fullSets: RecommendedToolSet[] = buildRecommendedToolSets(
  createDemoDataset(),
  SCOPE,
  HUB_TOOL_DOMAIN_MAP,
  { exclude: [...BOOTSTRAP_TOOLS, "hub_get_context"] }
);
const fullTokens = listTokens(fullSets);
const namesOnlyTokens = listTokens(fullSets.map((set) => ({ domain: set.domain, toolNames: [] })));

const FRAME_BODY_TOKENS = 1_000;

function payloadFor(options: {
  sets?: RecommendedToolSet[];
  maxFrameTokens?: number;
  overBudget?: boolean;
  frameFallback?: boolean;
  frameWireTokens?: number;
  framePadding?: string;
}): SessionStartPayload {
  const { maxFrameTokens } = options;
  return {
    frame: {
      ...(options.framePadding ? { padding: options.framePadding } : {}),
      diagnostics: {
        bodyTokens: FRAME_BODY_TOKENS,
        ...(options.frameWireTokens === undefined ? {} : { wireTokens: options.frameWireTokens }),
        budget: {
          maxTokens: maxFrameTokens ?? 999_999,
          bodyTokens: FRAME_BODY_TOKENS,
          overBudget: options.overBudget ?? false,
          requested: maxFrameTokens === undefined ? {} : { maxFrameTokens }
        }
      }
    },
    ...(options.frameFallback
      ? {
          frameFallback: {
            reason: "structured-frame-floor-exceeds-maxFrameTokens",
            requestedMaxFrameTokens: maxFrameTokens
          }
        }
      : {}),
    recommendedToolSets: options.sets ?? fullSets,
    sessionStart: { decision: "allow" },
    runtime: { build: "test-build" },
    receipt: { id: "rcp_test" }
  };
}

describe("applyRecommendedToolSetsWireBudget", () => {
  it("is a no-op when the caller requested no maxFrameTokens", () => {
    const payload = payloadFor({});
    const budgeted = applyRecommendedToolSetsWireBudget(payload);
    // Identity, not just equality: an uncapped bootstrap must be byte-identical to before.
    expect(budgeted).toBe(payload);
    expect(budgeted.recommendedToolSets.every((set) => set.toolNames.length > 0)).toBe(true);
    expect(budgeted.frame.diagnostics.budget?.trimmedRecommendedToolSets).toBeUndefined();
  });

  it("is a no-op under a cap the full list already fits", () => {
    const payload = payloadFor({ maxFrameTokens: frameTokens(payloadFor({})) + fullTokens + 50 });
    const budgeted = applyRecommendedToolSetsWireBudget(payload);
    expect(budgeted.recommendedToolSets).toEqual(payload.recommendedToolSets);
    expect(budgeted.frame.diagnostics.budget?.trimmedRecommendedToolSets).toBeUndefined();
    expect(budgeted.frame.diagnostics.wireTokens).toBe(countTokens(JSON.stringify(budgeted), "mixed"));
  });

  it("degrades to names-only across EVERY domain before dropping anything", () => {
    // Headroom fits names-only but not the full list → stage 1 only.
    const cap = frameTokens(payloadFor({})) + namesOnlyTokens + 80;
    const budgeted = applyRecommendedToolSetsWireBudget(payloadFor({ maxFrameTokens: cap }));
    const trim = budgeted.frame.diagnostics.budget!.trimmedRecommendedToolSets!;

    // The regression the review caught: no domain may disappear at this stage.
    expect(budgeted.recommendedToolSets.map((set) => set.domain)).toEqual(
      fullSets.map((set) => set.domain)
    );
    expect(budgeted.recommendedToolSets.every((set) => set.toolNames.length === 0)).toBe(true);
    expect(trim.mode).toBe("names-only");
    expect(trim.reason).toBe("combined-over-maxFrameTokens");
    expect(trim.before).toBe(fullSets.length);
    expect(trim.after).toBe(fullSets.length);
    expect(trim.tokensBefore).toBe(fullTokens);
    expect(trim.tokens).toBe(listTokens(budgeted.recommendedToolSets));
    expect(trim.atFloor).toBeUndefined();
    // The honest end state: delivered frame + delivered list fit the cap.
    expect(trim.frameWireTokens! + trim.tokens).toBeLessThanOrEqual(cap);
  });

  it("charges the frame diagnostics envelope before allocating tool-set headroom", () => {
    const frameWireTokens = frameTokens(payloadFor({})) + fullTokens + 2_000;
    const cap = frameTokens(payloadFor({})) + Math.floor((fullTokens + namesOnlyTokens) / 2);
    const budgeted = applyRecommendedToolSetsWireBudget(payloadFor({
      maxFrameTokens: cap,
      frameWireTokens
    }));
    const trim = budgeted.frame.diagnostics.budget?.trimmedRecommendedToolSets;
    expect(trim).toBeDefined();
    expect(trim?.frameWireTokens).toBe(countTokens(JSON.stringify(budgeted.frame), "mixed"));
    expect(trim?.combinedWireTokens).toBe(trim!.frameWireTokens! + listTokens(budgeted.recommendedToolSets));
    expect(trim?.combinedWireTokens).toBeLessThanOrEqual(cap);
    expect(trim?.atFloor).toBeUndefined();
    expect(budgeted.frame.diagnostics.wireTokens).toBe(countTokens(JSON.stringify(budgeted), "mixed"));
  });

  it("drops entries from the tail only when names-only still does not fit", () => {
    // Headroom deliberately between "one entry" and the full names-only list → stage 2.
    const cap = frameTokens(payloadFor({})) + Math.floor(namesOnlyTokens / 2);
    const budgeted = applyRecommendedToolSetsWireBudget(payloadFor({ maxFrameTokens: cap }));
    const trim = budgeted.frame.diagnostics.budget!.trimmedRecommendedToolSets!;

    expect(trim.mode).toBe("names-only+dropped");
    expect(budgeted.recommendedToolSets.length).toBeLessThan(fullSets.length);
    expect(budgeted.recommendedToolSets.length).toBeGreaterThanOrEqual(1);
    expect(budgeted.recommendedToolSets.every((set) => set.toolNames.length === 0)).toBe(true);
    // Alphabetical tail drop → the delivered list is a prefix of the projection.
    expect(budgeted.recommendedToolSets.map((set) => set.domain)).toEqual(
      fullSets.slice(0, budgeted.recommendedToolSets.length).map((set) => set.domain)
    );
    expect(trim.after).toBe(budgeted.recommendedToolSets.length);
    expect(trim.tokens).toBe(listTokens(budgeted.recommendedToolSets));
    expect(trim.frameWireTokens! + trim.tokens).toBeLessThanOrEqual(cap);
  });

  it("never empties the list, and says so with atFloor when even one entry overflows", () => {
    const budgeted = applyRecommendedToolSetsWireBudget(
      payloadFor({ maxFrameTokens: frameTokens(payloadFor({})) + 20 })
    );
    const trim = budgeted.frame.diagnostics.budget!.trimmedRecommendedToolSets!;
    expect(budgeted.recommendedToolSets).toHaveLength(1);
    expect(trim.atFloor).toBe(true);
    expect(trim.after).toBe(1);
  });

  it.each([
    ["frameFallback (stdio compact-frame path)", { frameFallback: true, overBudget: true }],
    ["budget.overBudget (http tunnel path, no compact fallback)", { overBudget: true }]
  ])(
    "keeps the names-only FULL domain list when the frame alone blew the cap — %s",
    (_label, shape) => {
      const budgeted = applyRecommendedToolSetsWireBudget(
        payloadFor({ maxFrameTokens: 700, ...shape })
      );
      const trim = budgeted.frame.diagnostics.budget!.trimmedRecommendedToolSets!;

      // The blocking review finding: this path used to deliver ONE domain.
      expect(budgeted.recommendedToolSets.map((set) => set.domain)).toEqual(
        fullSets.map((set) => set.domain)
      );
      expect(budgeted.recommendedToolSets.every((set) => set.toolNames.length === 0)).toBe(true);
      expect(trim.mode).toBe("names-only");
      expect(trim.reason).toBe("structured-frame-floor-exceeds-maxFrameTokens");
      expect(trim.before).toBe(fullSets.length);
      expect(trim.after).toBe(fullSets.length);
      expect(trim.tokens).toBe(listTokens(budgeted.recommendedToolSets));
    }
  );

  it("leaves the non-frame envelope out of the budget and untouched", () => {
    const payload = payloadFor({ maxFrameTokens: FRAME_BODY_TOKENS + 1 });
    const budgeted = applyRecommendedToolSetsWireBudget(payload);
    expect(budgeted.sessionStart).toBe(payload.sessionStart);
    expect(budgeted.runtime).toBe(payload.runtime);
    expect(budgeted.receipt).toBe(payload.receipt);
    // Additive only: the pre-existing budget fields survive alongside the new one.
    expect(budgeted.frame.diagnostics.budget).toMatchObject({
      maxTokens: FRAME_BODY_TOKENS + 1,
      bodyTokens: FRAME_BODY_TOKENS
    });
  });

  it("returns an empty projection unchanged", () => {
    const payload = payloadFor({ sets: [], maxFrameTokens: 1 });
    expect(applyRecommendedToolSetsWireBudget(payload)).toBe(payload);
  });
});

// ---------------------------------------------------------------------------
// Dispatcher path: `appendProxyRecommendation` adds a `proxies` entry to the list AFTER the
// handler returns, so only a client-driven call sees the list that actually goes on the wire.
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  "SERAI_MCP_NO_AUTOSTART",
  "SERAI_RUNTIME_MODE",
  "SERAI_AUTH_MODE",
  "SERAI_STORE_PATH",
  "SERAI_CONTEXT_CACHE_PATH",
  "SERAI_REPO_ROOT",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SUPABASE_JWT_SECRET"
] as const;

const PROXY_TOOL_ID = "tool_l4b_wire_budget_probe";
const PROXY_CONNECTION_ID = "mcp_l4b_wire_budget_probe";

const repoRoot = mkdtempSync(join(tmpdir(), "serai-l4b-wire-budget-repo-"));

let uncapped: SessionStartPayload;
let generous: SessionStartPayload;
let structured: SessionStartPayload;
let structuredCap: number;
let wirePressure: SessionStartPayload;
let wirePressureCap: number;
let fallback: SessionStartPayload;

describe("hub_session_start dispatcher — the FINAL wire list rides the maxFrameTokens budget", () => {
  const previous = new Map<string, string | undefined>();
  let restoreDataset: (() => void) | undefined;
  let client: { callTool(input: unknown): Promise<unknown>; close(): Promise<void> } | undefined;
  let server: { connect(transport: unknown): Promise<void>; close(): Promise<void> } | undefined;

  beforeAll(async () => {
    for (const key of ENV_KEYS) previous.set(key, process.env[key]);
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(join(repoRoot, ".serai"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".serai", "config.json"),
      `${JSON.stringify({ workspace: SCOPE.workspaceId, project: SCOPE.projectId, schemaVersion: 1 }, null, 2)}\n`
    );
    process.env.SERAI_MCP_NO_AUTOSTART = "1";
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_AUTH_MODE = "local";
    process.env.SERAI_STORE_PATH = "";
    process.env.SERAI_CONTEXT_CACHE_PATH = "off";
    process.env.SERAI_REPO_ROOT = repoRoot;
    process.env.SUPABASE_URL = "";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "";
    process.env.SERAI_HUB_TOKEN = "";
    process.env.SERAI_HUB_TOKEN_SECRET = "";
    process.env.SUPABASE_JWT_SECRET = "";

    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const serverContext = await import("../src/server-context.js");
    const index = await import("../src/index.js") as {
      server: { connect(transport: unknown): Promise<void>; close(): Promise<void> };
    };

    // A generated proxy tool needs a catalog entry with an MCP connection route whose binding
    // resolves to "ready" — the demo fixtures have none, so seed the exact minimum and remove
    // it again in afterAll. (The demo runtime seed IS the shared dataset; the two rows added
    // here are keyed by dedicated ids and spliced back out below, so nothing leaks.)
    const dataset = serverContext.getRuntimeStore().snapshot() as unknown as {
      tools: Array<Record<string, unknown>>;
      mcpConnections: Array<Record<string, unknown>>;
    };
    const template = dataset.tools.find((tool) => tool.name === "github.push_branch");
    if (!template) throw new Error("expected the demo catalog to carry github.push_branch");
    dataset.mcpConnections.push({
      id: PROXY_CONNECTION_ID,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      name: "l4b-wire-budget-probe",
      transport: "stdio",
      enabled: true,
      status: "active"
    });
    dataset.tools.push({
      ...template,
      id: PROXY_TOOL_ID,
      name: "l4bwirebudget.echo",
      namespace: "l4bwirebudget",
      connectionId: PROXY_CONNECTION_ID,
      providerToolSlug: "L4B_ECHO",
      status: "active",
      inputSchema: { type: "object", properties: { q: { type: "string" } } }
    });
    restoreDataset = () => {
      // Guarded: splice(-1, 1) would delete an unrelated last entry if the seed was already gone.
      const toolIndex = dataset.tools.findIndex((tool) => tool.id === PROXY_TOOL_ID);
      if (toolIndex >= 0) dataset.tools.splice(toolIndex, 1);
      const connectionIndex = dataset.mcpConnections.findIndex((connection) => connection.id === PROXY_CONNECTION_ID);
      if (connectionIndex >= 0) dataset.mcpConnections.splice(connectionIndex, 1);
    };

    server = index.server;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "l4b-wire-budget-client", version: "0.0.0" }) as typeof client;
    await (client as unknown as { connect(transport: unknown): Promise<void> }).connect(clientTransport);

    const call = async (label: string, maxFrameTokens?: number): Promise<SessionStartPayload> => {
      const result = await client!.callTool({
        name: "hub_session_start",
        arguments: {
          ...SCOPE,
          surface: "codex",
          sessionId: `session_l4b_${label}`,
          // Skip the mem0 network leg: the wire budget is independent of retrieval.
          noExternalMemory: true,
          ...(maxFrameTokens === undefined ? {} : { maxFrameTokens })
        }
      }) as { content: Array<{ text: string }> };
      return JSON.parse(result.content[0]!.text) as SessionStartPayload;
    };

    uncapped = await call("uncapped");
    generous = await call("generous", 999_999);
    const fullListTokens = listTokens(generous.recommendedToolSets);
    const namesListTokens = listTokens(generous.recommendedToolSets.map((set) => ({ domain: set.domain, toolNames: [] })));
    structuredCap = frameTokens(generous) + Math.floor((fullListTokens + namesListTokens) / 2);
    structured = await call("structured", structuredCap);
    wirePressureCap = generous.frame.diagnostics.bodyTokens! + 100;
    wirePressure = await call("wire-pressure", wirePressureCap);
    fallback = await call("fallback", 700);
  }, 300_000);

  afterAll(async () => {
    if (client) await client.close();
    if (server) await server.close();
    restoreDataset?.();
    rmSync(repoRoot, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("puts the dispatcher-appended proxies entry on the wire at all", () => {
    // Guard for the fixture itself: without a configured proxy the rest of this block would
    // silently stop testing the post-append seam.
    expect(generous.recommendedToolSets.map((set) => set.domain)).toContain("proxies");
    expect(generous.recommendedToolSets.find((set) => set.domain === "proxies")!.toolNames)
      .toContain("hub_l4bwirebudget_echo");
    expect(generous.frame.diagnostics.budget?.trimmedRecommendedToolSets).toBeUndefined();
  });

  it("leaves the uncapped bootstrap alone", () => {
    expect(uncapped.recommendedToolSets.map((set) => set.domain)).toEqual(
      generous.recommendedToolSets.map((set) => set.domain)
    );
    expect(uncapped.recommendedToolSets.every((set) => set.toolNames.length > 0)).toBe(true);
    expect(uncapped.frame.diagnostics.budget?.trimmedRecommendedToolSets).toBeUndefined();
  });

  it.each([
    ["structured frame", () => structured, "combined-over-maxFrameTokens"],
    ["frame-floor fallback", () => fallback, "structured-frame-floor-exceeds-maxFrameTokens"]
  ])(
    "budgets the post-append list and reports counts that match the wire — %s",
    (_label, read, reason) => {
      const payload = read();
      const wire = payload.recommendedToolSets;
      const trim = payload.frame.diagnostics.budget?.trimmedRecommendedToolSets;
      expect(trim, "the trim must be recorded under frame.diagnostics.budget").toBeDefined();
      expect(trim!.reason).toBe(reason);
      expect(trim!.mode).toBe("names-only");

      // Finding 1: every domain survives the floor, including the ones an alphabetical tail
      // drop would have taken (tools, workflows, worklog...).
      expect(wire.map((set) => set.domain)).toEqual(
        generous.recommendedToolSets.map((set) => set.domain)
      );
      expect(wire.every((set) => set.toolNames.length === 0)).toBe(true);

      // Finding 2: the accounting describes the list AFTER the proxy append, not the handler's
      // intermediate list. Both would be wrong by exactly the `proxies` entry if the budget
      // still ran inside the handler.
      expect(wire.map((set) => set.domain)).toContain("proxies");
      expect(trim!.after).toBe(wire.length);
      expect(trim!.before).toBe(generous.recommendedToolSets.length);
      expect(trim!.tokens).toBe(listTokens(wire));
      expect(trim!.tokensBefore).toBe(listTokens(generous.recommendedToolSets));
    }
  );

  it("keeps the delivered frame plus the delivered list inside the requested cap", () => {
    const trim = structured.frame.diagnostics.budget!.trimmedRecommendedToolSets!;
    expect(structured.frameFallback, "this case must exercise the structured-frame path").toBeUndefined();
    expect(trim.reason).toBe("combined-over-maxFrameTokens");
    expect(trim.atFloor).toBeUndefined();
    expect(trim.frameWireTokens).toBe(frameTokens(structured));
    expect(structured.frame.diagnostics.wireTokens).toBe(countTokens(JSON.stringify(structured), "mixed"));
    expect(trim.frameWireTokens! + trim.tokens).toBeLessThanOrEqual(structuredCap);
  });

  it("compacts an under-body-cap frame when its diagnostics make the wire exceed the cap", () => {
    expect(generous.frame.diagnostics.wireTokens!).toBeGreaterThan(wirePressureCap);
    expect(wirePressure.frameFallback).toBeDefined();
    expect(wirePressure.frameFallback?.reason).toBe("diagnostics-envelope-exceeds-maxFrameTokens");
    expect(countTokens(JSON.stringify(wirePressure.frame), "mixed") + listTokens(wirePressure.recommendedToolSets))
      .toBeLessThanOrEqual(wirePressureCap);
  });

  it("bounds the declared bootstrap refresh inside the session-start handler", async () => {
    const { getRuntimeStoreExtras } = await import("../src/server-context.js");
    const extras = getRuntimeStoreExtras();
    const original = extras.refresh;
    const refresh = vi.fn(async () => undefined);
    extras.refresh = refresh;
    try {
      await client!.callTool({
        name: "hub_session_start",
        arguments: { ...SCOPE, surface: "codex", sessionId: "session_mcp_full_refresh_probe" }
      });
      const calls = refresh.mock.calls as unknown as Array<[unknown, { sections?: string[]; requiredSections?: string[]; forceFresh?: boolean; hydrationBudgetMs?: number; signal?: AbortSignal }]>;
      const plan = resolveContextReadRequirements({ mode: "bootstrap" });
      const contextReads = calls.filter(([, options]) => options?.sections?.includes("documents"));
      expect(contextReads).toHaveLength(1);
      const contextRead = contextReads[0]?.[1];
      expect(contextRead).toMatchObject({
        sections: plan.sections, requiredSections: plan.requiredSections,
        hydrationBudgetMs: 4_000, forceFresh: true
      });
      expect(contextRead?.signal).toBeInstanceOf(AbortSignal);
      expect(contextRead?.sections).not.toContain("retrieval");
    } finally {
      extras.refresh = original;
    }
  });

  it("bounds the real session-start handler and cancels its context read", async () => {
    const { getRuntimeStore, getRuntimeStoreExtras } = await import("../src/server-context.js");
    const extras = getRuntimeStoreExtras();
    const original = extras.getContextFromSnapshotAsync;
    let observedSignal: AbortSignal | undefined;
    let finish: (() => void) | undefined;
    let lateReadSettled: (() => void) | undefined;
    const lateRead = new Promise<void>((resolve) => { lateReadSettled = resolve; });
    extras.getContextFromSnapshotAsync = async (input) => {
      observedSignal = input.signal;
      await new Promise<void>((resolve) => { finish = resolve; });
      try {
        // The demo store has no snapshot reader. Resume its real context read after timeout;
        // the handler must not append a late session-start receipt.
        return original ? await original(input) : getRuntimeStore().getContext(input);
      } finally {
        lateReadSettled?.();
      }
    };
    vi.useFakeTimers();
    try {
      const pending = client!.callTool({
        name: "hub_session_start",
        arguments: { ...SCOPE, surface: "codex", sessionId: "session_mcp_deadline_probe" }
      }) as Promise<{ content: Array<{ text: string }> }>;
      await vi.advanceTimersByTimeAsync(8_000);
      const result = JSON.parse((await pending).content[0]!.text) as Record<string, unknown>;
      expect(result).toMatchObject({ error: "session_start_deadline_exceeded", degraded: true, phase: "context_build" });
      expect(observedSignal?.aborted).toBe(true);
      const receiptsAfterTimeout = getRuntimeStore().snapshot().receipts.length;
      finish?.();
      await lateRead;
      expect(getRuntimeStore().snapshot().receipts).toHaveLength(receiptsAfterTimeout);
    } finally {
      vi.useRealTimers();
      extras.getContextFromSnapshotAsync = original;
    }
  });
});
