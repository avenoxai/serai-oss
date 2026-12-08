import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerMcpConnectionAdapter,
  type McpConnectionAdapter
} from "../src/extensions/mcp-connections.js";
import {
  buildToolInvocationEnrichment,
  clearEnrichmentFacetCache,
  type ToolEnrichmentProviderContext
} from "../src/enrichment.js";
import {
  parseToolEnrichmentRequest,
  ToolEnrichmentRequestValidationError
} from "../src/enrichment-request-validation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { ToolEnrichmentRequest } from "../src/types.js";
import { versionedResourceKinds } from "../src/versioning.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
});

describe("tool enrichment request runtime validation", () => {
  it.each([
    ["invalid mode", { mode: "turbo" }, "mode"],
    ["numeric string", { softLatencyMs: "10" }, "softLatencyMs"],
    ["boolean string", { executePrewarm: "true" }, "executePrewarm"],
    ["NaN", { hardLatencyMs: Number.NaN }, "hardLatencyMs"],
    ["Infinity", { paidPrewarmBudget: Number.POSITIVE_INFINITY }, "paidPrewarmBudget"],
    ["negative number", { softLatencyMs: -1 }, "softLatencyMs"],
    ["fractional token count", { contextTokenBudget: 1.5 }, "contextTokenBudget"],
    ["fractional prewarm count", { maxPrewarmTools: 1.5 }, "maxPrewarmTools"],
    ["fractional paid-prewarm count", { paidPrewarmBudget: 1.5 }, "paidPrewarmBudget"],
    ["invalid checkpoint kind", { checkpointResourceKinds: ["not-a-kind"] }, "checkpointResourceKinds[0]"],
    ["array", [], ""],
    ["null", null, ""],
    ["string", "deep", ""],
    ["true sentinel", true, ""],
    ["unknown key", { mode: "lean", surprise: true }, "surprise"]
  ])("rejects malformed %s requests with a stable field error", (_case, request, field) => {
    expect(() => parseToolEnrichmentRequest(request)).toThrow(ToolEnrichmentRequestValidationError);
    expect(() => parseToolEnrichmentRequest(request)).toThrow(
      field ? new RegExp(`enrichment\\.${field.replace(/[\[\]]/g, "\\$&")}.*not accepted`, "i") : /enrichment is not accepted/i
    );
  });

  it.each(["off", "lean", "standard", "deep"] as const)("preserves valid %s mode", (mode) => {
    expect(parseToolEnrichmentRequest({ mode })).toEqual({ mode });
  });

  it("rejects an inherited known flag instead of treating prototype pollution as input", () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "executePrewarm");
    Object.defineProperty(Object.prototype, "executePrewarm", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: true
    });

    try {
      expect(() => parseToolEnrichmentRequest({}))
        .toThrow(/enrichment\.executePrewarm.*not accepted/i);
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "executePrewarm", previous);
      } else {
        delete (Object.prototype as Record<string, unknown>).executePrewarm;
      }
    }
  });

  it("rejects an inherited unknown enumerable field", () => {
    const field = "__seraiEnrichmentSurprise__";
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, field);
    Object.defineProperty(Object.prototype, field, {
      configurable: true,
      enumerable: true,
      writable: true,
      value: true
    });

    try {
      expect(() => parseToolEnrichmentRequest({}))
        .toThrow(new RegExp(`enrichment\\.${field}.*not accepted`, "i"));
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, field, previous);
      } else {
        delete (Object.prototype as Record<string, unknown>)[field];
      }
    }
  });

  it("rejects an own accessor without invoking its getter", () => {
    let getterCalls = 0;
    const request = {};
    Object.defineProperty(request, "executePrewarm", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        return true;
      }
    });

    expect(() => parseToolEnrichmentRequest(request))
      .toThrow(/enrichment\.executePrewarm.*not accepted/i);
    expect(getterCalls).toBe(0);
  });

  it("rejects an accessor-backed checkpoint kind without invoking its getter", () => {
    let getterCalls = 0;
    const checkpointResourceKinds: string[] = [];
    Object.defineProperty(checkpointResourceKinds, "0", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        return versionedResourceKinds[0];
      }
    });
    checkpointResourceKinds.length = 1;

    expect(() => parseToolEnrichmentRequest({ checkpointResourceKinds }))
      .toThrow(/enrichment\.checkpointResourceKinds\[0\].*not accepted/i);
    expect(getterCalls).toBe(0);
  });

  it("rejects sparse checkpoint arrays and extra own array fields", () => {
    expect(() => parseToolEnrichmentRequest({ checkpointResourceKinds: new Array(1) }))
      .toThrow(/enrichment\.checkpointResourceKinds\[0\].*not accepted/i);

    const checkpointResourceKinds = Object.assign([versionedResourceKinds[0]], { surprise: true });
    expect(() => parseToolEnrichmentRequest({ checkpointResourceKinds }))
      .toThrow(/enrichment\.checkpointResourceKinds\.surprise.*not accepted/i);
  });

  it("preserves valid fields from a null-prototype JSON object", () => {
    const request = Object.assign(Object.create(null) as Record<string, unknown>, {
      mode: "lean",
      maxPrewarmTools: 0,
      executePrewarm: false
    });

    expect(parseToolEnrichmentRequest(request)).toEqual({
      mode: "lean",
      maxPrewarmTools: 0,
      executePrewarm: false
    });
  });

  it("normalizes a safe null-prototype request without inheriting polluted Object.prototype fields", () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "mode");
    Object.defineProperty(Object.prototype, "mode", {
      configurable: true,
      enumerable: false,
      writable: true,
      value: "deep"
    });

    try {
      const parsed = parseToolEnrichmentRequest(Object.create(null));

      expect(parsed).not.toBe(false);
      expect(parsed).not.toBeUndefined();
      expect(Object.getPrototypeOf(parsed as object)).toBeNull();
      expect(Object.prototype.hasOwnProperty.call(parsed, "mode")).toBe(false);
      expect((parsed as ToolEnrichmentRequest).mode).toBeUndefined();
      expect(JSON.stringify(parsed)).toBe("{}");
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "mode", previous);
      } else {
        delete (Object.prototype as Record<string, unknown>).mode;
      }
    }
  });

  it("keeps the exported OFF default getter-free under prototype pollution", async () => {
    clearEnrichmentFacetCache();
    const dataset = createDemoDataset();
    const request = Object.create(null) as ToolEnrichmentRequest;
    const providerContexts: ToolEnrichmentProviderContext[] = [];
    const provider = vi.fn((context: (typeof providerContexts)[number]) => {
      providerContexts.push(context);
      return { status: "ready" as const, reason: "captured normalized request" };
    });
    let getterCalls = 0;
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "mode");
    Object.defineProperty(Object.prototype, "mode", {
      configurable: true,
      enumerable: false,
      get() {
        getterCalls += 1;
        return "deep";
      }
    });

    let enrichment: Awaited<ReturnType<typeof buildToolInvocationEnrichment>> | undefined;
    try {
      enrichment = await buildToolInvocationEnrichment({
        dataset,
        ...scope,
        toolName: "hub.get_context",
        toolInput: {},
        toolInputHash: sha256({}),
        request,
        providers: {
          skill: provider,
          context: provider,
          prewarm: provider,
          checkpoint: provider,
          pattern: provider,
          approver: provider,
          tone: provider,
          provenance: provider
        }
      });
    } finally {
      if (previous) {
        Object.defineProperty(Object.prototype, "mode", previous);
      } else {
        delete (Object.prototype as Record<string, unknown>).mode;
      }
    }

    expect(getterCalls).toBe(0);
    expect(enrichment?.mode).toBe("off");
    expect(enrichment?.budget).toEqual({
      mode: "off",
      softLatencyMs: 0,
      hardLatencyMs: 0,
      contextTokenBudget: 0,
      maxPrewarmTools: 0,
      paidPrewarmBudget: 0,
      allowPaidPrewarm: false
    });
    expect(provider).not.toHaveBeenCalled();
    expect(providerContexts).toEqual([]);
  });

  it("keeps ordinary valid request values and JSON serialization compatible", () => {
    const request: ToolEnrichmentRequest = {
      mode: "standard",
      contextTokenBudget: 900,
      allowPaidPrewarm: false,
      checkpointResourceKinds: [versionedResourceKinds[0]!]
    };
    const parsed = parseToolEnrichmentRequest(request);

    expect(parsed).toEqual(request);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(request));
  });

  it("preserves explicit zero values, booleans, the trusted false sentinel, and every canonical checkpoint kind", () => {
    const request = {
      mode: "off" as const,
      softLatencyMs: 0,
      hardLatencyMs: 0,
      contextTokenBudget: 0,
      maxPrewarmTools: 0,
      allowPaidPrewarm: false,
      paidPrewarmBudget: 0,
      forceRefresh: false,
      destructiveChain: false,
      checkpointResourceKinds: [...versionedResourceKinds],
      executePrewarm: false
    };

    expect(versionedResourceKinds).toHaveLength(35);
    expect(parseToolEnrichmentRequest(request)).toEqual(request);
    expect(parseToolEnrichmentRequest({ checkpointResourceKinds: [] }))
      .toEqual({ checkpointResourceKinds: [] });
    expect(parseToolEnrichmentRequest(false)).toBe(false);
  });

  it("forbids the false sentinel when a public boundary opts out", () => {
    expect(() => parseToolEnrichmentRequest(false, { allowFalse: false }))
      .toThrow(/enrichment:false.*not accepted/i);
  });

  it("rejects unknown fields before enrichment providers, receipts, or target execution", async () => {
    clearEnrichmentFacetCache();
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const provider = vi.fn(() => ({ status: "ready" as const, reason: "should not run" }));

    await expect(invokeToolThroughHub({
      store,
      ...scope,
      toolName: "hub.get_context",
      toolInput: { task: "invalid enrichment must stop first" },
      enrichment: {
        mode: "standard",
        forceRefresh: true,
        unexpected: true
      } as ToolEnrichmentRequest,
      enrichmentProviders: { skill: provider }
    })).rejects.toThrow(/enrichment\.unexpected.*not accepted/i);

    expect(provider).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("validates the exported enrichment builder before invoking a provider", async () => {
    const dataset = createDemoDataset();
    const provider = vi.fn(() => ({ status: "ready" as const, reason: "should not run" }));

    await expect(buildToolInvocationEnrichment({
      dataset,
      ...scope,
      toolName: "hub.get_context",
      toolInput: {},
      toolInputHash: sha256({}),
      request: { mode: "standard", mysteryBudget: 1 } as ToolEnrichmentRequest,
      providers: { skill: provider }
    })).rejects.toThrow(/enrichment\.mysteryBudget.*not accepted/i);

    expect(provider).not.toHaveBeenCalled();
  });

  it("rejects a malformed fresh passthrough envelope before schema discovery, provider execution, or receipts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const listTools = vi.fn(async () => ({
      tools: [{ name: "fresh.read", inputSchema: { type: "object", properties: {} } }]
    }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool } satisfies McpConnectionAdapter);

    await expect(invokeToolThroughHub({
      store,
      ...scope,
      connectionRef: "mcp_local_tools",
      providerToolName: "fresh.read",
      toolInput: {},
      enrichment: { mode: "off", typo: true } as ToolEnrichmentRequest
    })).rejects.toThrow(/enrichment\.typo.*not accepted/i);

    expect(listTools).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("rejects an accessor-backed flag before schema discovery, providers, receipts, or target execution", async () => {
    clearEnrichmentFacetCache();
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    const provider = vi.fn(() => ({ status: "ready" as const, reason: "should not run" }));
    const listTools = vi.fn(async () => ({
      tools: [{ name: "fresh.read", inputSchema: { type: "object", properties: {} } }]
    }));
    const callTool = vi.fn(async () => ({ ok: true }));
    registerMcpConnectionAdapter({ listTools, callTool } satisfies McpConnectionAdapter);

    let getterCalls = 0;
    const enrichment = { mode: "standard" } as Record<string, unknown>;
    Object.defineProperty(enrichment, "executePrewarm", {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1;
        return true;
      }
    });

    await expect(invokeToolThroughHub({
      store,
      ...scope,
      connectionRef: "mcp_local_tools",
      providerToolName: "fresh.read",
      toolInput: {},
      enrichment: enrichment as ToolEnrichmentRequest,
      enrichmentProviders: { skill: provider }
    })).rejects.toThrow(/enrichment\.executePrewarm.*not accepted/i);

    expect(getterCalls).toBe(0);
    expect(provider).not.toHaveBeenCalled();
    expect(listTools).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });
});
