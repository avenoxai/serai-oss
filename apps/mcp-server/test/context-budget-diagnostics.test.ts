import { countTokens, createHubToken } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildMcpFailureEnvelope, isMcpScopeMismatchError } from "../src/errors.js";

const SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

async function registeredContextTool() {
  const context = await import("../src/server-context.js");
  const { registerContextTools } = await import("../src/tools/context.js");
  registerContextTools();
  const entry = context.toolLoader.getEntry("hub_get_context_frame");
  if (!entry) throw new Error("hub_get_context_frame is not registered");
  const hubToken = createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId: SCOPE.workspaceId,
    actorId: SCOPE.actorId,
    expiresInSeconds: 900
  }).token;
  return { context, entry, hubToken };
}

describe("MCP context budget diagnostics", () => {
  it("reports rejected fields for a direct context-frame schema failure", async () => {
    const { context } = await registeredContextTool();
    const response = await context.dispatchActiveToolCall("hub_get_context_frame", {
      surface: "codex",
      maxFrameTokens: -1
    });
    const payload = parseToolResponse<{ rejectedFields: Array<{ field: string; message: string }> }>(response);
    expect(payload.rejectedFields).toEqual(expect.arrayContaining([expect.objectContaining({ field: "maxFrameTokens" })]));
    // Request-schema failures egress only the templated, path-safe field errors, never zod's text.
    const rejected = payload.rejectedFields.find((field) => field.field === "maxFrameTokens")!;
    // #163 names the published bound and the numeric value received; still templated, never zod's text.
    expect(rejected.message).toBe('Field "maxFrameTokens" is outside the accepted bounds for hub_get_context_frame: expected greater than 0, received -1.');
    expect(response.content[0]!.text).not.toMatch(/Number must be greater/i);
  });

  // f85085d6 review: authentication failures keep their classified codes. The handler lets them
  // reach the MCP error boundary (mcpToolError builds buildMcpFailureEnvelope from the thrown
  // error) instead of relabelling them context_compile_failed with "narrow include[]" advice.
  describe("authentication failures", () => {
    it.each([
      [
        "an unverifiable hub token",
        (_hubToken: string) => ({ surface: SCOPE.surface, hubToken: "invalid" }),
        /^Hub token must be a compact JWT\.$/,
        "HUB_TOKEN_UNVERIFIABLE",
        false
      ],
      [
        "a token bound to another workspace",
        (hubToken: string) => ({ surface: SCOPE.surface, hubToken, workspaceId: "ws_other" }),
        /^Hub token workspace mismatch: token is bound to ws_demo\.$/,
        "TOKEN_SCOPE_MISMATCH",
        true
      ]
    ] as const)("surfaces %s with its classified code", async (_case, request, message, code, scopeMismatch) => {
      const { entry, hubToken } = await registeredContextTool();
      const rejection = await entry.handler(request(hubToken) as never).then(
        (response: unknown) => ({ resolved: response }),
        (error: unknown) => ({ rejected: error })
      );
      expect(rejection, "an auth failure must not resolve as a compile-failure payload").not.toHaveProperty("resolved");
      const error = (rejection as { rejected: unknown }).rejected;
      expect((error as Error).message).toMatch(message);
      const envelope = buildMcpFailureEnvelope(error);
      expect(envelope.code).toBe(code);
      expect(envelope.code).not.toBe("CONTEXT_COMPILE_FAILED");
      expect(isMcpScopeMismatchError(error)).toBe(scopeMismatch);
    });
  });

  // f85085d6 review: the request already passed the tool schema at dispatch, so a ZodError thrown
  // inside the handler describes hub-internal data. Its raw zod text and paths stay server-side.
  it("never egresses a raw in-handler zod message or internal path", async () => {
    const { context, entry, hubToken } = await registeredContextTool();
    const internalPath = "/Users/fixture/internal-root/rows.jsonl";
    const zodMessage = `Expected string, received number at ${internalPath}`;
    const internalError = new z.ZodError([{
      code: z.ZodIssueCode.invalid_type,
      expected: "string",
      received: "number",
      path: [internalPath, 0, "payload"],
      message: zodMessage
    }]);
    const runtimeStore = context.getRuntimeStore();
    const failingStore = new Proxy(runtimeStore, {
      get(target, property) {
        if (property === "snapshot") {
          return () => {
            throw internalError;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const logged: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      logged.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const response = await entry.handler(
        { hubToken, projectId: SCOPE.projectId, surface: SCOPE.surface, noExternalMemory: true },
        {
          dataset: runtimeStore.snapshot(),
          store: failingStore,
          scopedInput: {}
        }
      );
      const payload = parseToolResponse<{
        error: string;
        code: string;
        message: string;
        diagnosticRef: string;
      }>(response);

      expect(response.isError).toBe(true);
      expect(payload).toMatchObject({
        error: "context_compile_failed",
        code: "CONTEXT_COMPILE_FAILED",
        diagnosticRef: expect.any(String)
      });
      expect(payload).not.toHaveProperty("rejectedFields");
      const wire = JSON.stringify(response);
      expect(wire).not.toContain("internal-root");
      expect(wire).not.toContain("/Users/fixture");
      expect(wire).not.toContain("Expected string, received number");
      // The raw cause still reaches the server log the diagnosticRef points at.
      expect(logged.join("")).toContain(payload.diagnosticRef);
      expect(logged.join("")).toContain("internal-root");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("returns a compact frame when a requested cap is below the structured floor", async () => {
    const { entry, hubToken } = await registeredContextTool();
    const response = await entry.handler({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      include: ["memories"],
      maxFrameTokens: 1,
      noExternalMemory: true
    });
    const payload = parseToolResponse<{ frame: { version: string; text: string; contextSnapshotId: string; bodyTokens: number; hydrationHints?: string[]; continuation: { content: string; freshness: string; recovery: { tool: string; uriTemplate: string; cli: string } }; diagnostics: { budget: { maxTokens: number; bodyTokens: number; overBudget: boolean; reason?: string; neededTokens?: number; minFrameTokens?: number; droppedRequested?: Array<{ rel: string }> } } } }>(response);
    expect(payload.frame.version).toBe("context-frame.compact.v1");
    expect(payload.frame.diagnostics.budget).toMatchObject({
      maxTokens: 1,
      overBudget: true,
      reason: "structured-frame-floor-exceeds-maxFrameTokens",
      droppedRequested: [{ rel: "memories" }]
    });
    expect(payload.frame.diagnostics.budget.neededTokens).toBeGreaterThan(0);
    expect(payload.frame.diagnostics.budget.minFrameTokens).toBeGreaterThan(1);
    expect(payload.frame.text).toContain("access role=");
    expect(payload.frame.hydrationHints).toContain('explicit include "memories" dropped: budget');
    // Recovery metadata is part of the irreducible frame floor. Check the actual
    // token accounting and scoped recovery contract instead of a pre-recovery byte ceiling.
    expect(payload.frame.bodyTokens).toBe(countTokens(payload.frame.text, "mixed"));
    expect(payload.frame.diagnostics.budget.bodyTokens).toBe(payload.frame.bodyTokens);
    expect(payload.frame.continuation).toEqual({
      content: "omitted",
      freshness: "requires-current-read",
      recovery: {
        tool: "hub_read_context_resource",
        uriTemplate: `serai://context/${payload.frame.contextSnapshotId}/{rel}`,
        cli: `hub context-frame --contextSnapshotId ${payload.frame.contextSnapshotId} --include <section>`
      }
    });
    expect(payload.frame.text).toContain("read current scoped state");
    expect(payload.frame).not.toHaveProperty("memories");
  });

  it("accepts a large requested collection cap and reports each effective budget independently", async () => {
    const { entry, hubToken } = await registeredContextTool();
    const parsedInput = z.object(entry.inputSchema as z.ZodRawShape).parse({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      budget: {
        tier: "custom",
        maxTokens: 6_000,
        maxItems: 30,
        budgetMode: "content"
      },
      collectionLimits: { skillForgeClusters: 2_000 },
      framePurpose: "reanchor",
      include: ["facts", "goals", "skills", "memories"],
      noExternalMemory: true
    });

    const response = await entry.handler(parsedInput);
    const payload = parseToolResponse<{
      frame: {
        diagnostics: {
          budget: {
            scope: string;
            effective: { maxFrameTokens: number };
          };
          requestDiagnostics: {
            retrieval: {
              requested: { maxTokens: number; maxItems: number; budgetMode: string };
              effective: { maxTokens: number; maxItems: number; budgetMode: string };
              returned: { items: number; tokens: number };
              truncated: boolean;
            };
            frame: {
              requested: { framePurpose: string };
              effective: { maxFrameTokens: number };
              returned: { bodyTokens: number };
              truncated: boolean;
            };
            collectionLimits: {
              skillForgeClusters: {
                requested: number;
                effective: number;
                returned: number;
                total: number;
                truncated: boolean;
              };
            };
          };
        };
      };
      requestDiagnostics: unknown;
      receipt: { status: string };
    }>(response);

    expect(payload.frame.diagnostics.requestDiagnostics.retrieval).toMatchObject({
      requested: { maxTokens: 6_000, maxItems: 30, budgetMode: "content" },
      effective: { maxTokens: 6_000, maxItems: 30, budgetMode: "content" },
      returned: { items: expect.any(Number), tokens: expect.any(Number) },
      truncated: expect.any(Boolean)
    });
    expect(payload.frame.diagnostics.requestDiagnostics.frame).toMatchObject({
      requested: { framePurpose: "reanchor" },
      effective: { maxFrameTokens: 1_000 },
      returned: { bodyTokens: expect.any(Number) },
      truncated: true
    });
    expect(payload.frame.diagnostics.budget).toMatchObject({
      scope: "frame",
      effective: { maxFrameTokens: 1_000 }
    });
    expect(payload.frame.diagnostics.requestDiagnostics.collectionLimits.skillForgeClusters).toMatchObject({
      requested: 2_000,
      effective: 50,
      returned: expect.any(Number),
      total: expect.any(Number),
      truncated: expect.any(Boolean)
    });
    expect(payload.requestDiagnostics).toEqual(payload.frame.diagnostics.requestDiagnostics);
    expect(payload.receipt.status).toBe("executed");
  });

  it("rejects malformed custom controls with exact schema field paths", async () => {
    const { entry } = await registeredContextTool();
    const schema = z.object(entry.inputSchema as z.ZodRawShape);
    const invalid = schema.safeParse({
      budget: { tier: "custom", maxTokens: 0 },
      maxFrameTokens: -1,
      collectionLimits: { skillForgeClusters: 0 }
    });

    expect(invalid.success).toBe(false);
    if (invalid.success) throw new Error("expected invalid custom controls");
    expect(invalid.error.issues.map((issue) => issue.path)).toEqual(expect.arrayContaining([
      ["budget", "maxTokens"],
      ["maxFrameTokens"],
      ["collectionLimits", "skillForgeClusters"]
    ]));
  });

  it("returns an actionable field error and failed receipt for an unknown collection", async () => {
    const { entry, hubToken } = await registeredContextTool();
    const response = await entry.handler({
      hubToken,
      projectId: SCOPE.projectId,
      surface: SCOPE.surface,
      collectionLimits: { imaginaryCorpus: 10 },
      noExternalMemory: true
    });
    const payload = parseToolResponse<{
      error: string;
      diagnosticRef: string;
      receiptId: string;
      receipt: { status: string };
      rejectedFields: Array<{ field: string; code: string; message: string }>;
    }>(response);

    expect(response.isError).toBe(true);
    expect(payload).toMatchObject({
      error: "invalid_context_request",
      diagnosticRef: expect.any(String),
      receiptId: expect.any(String),
      receipt: { status: "failed" },
      rejectedFields: [{
        field: "collectionLimits.imaginaryCorpus",
        code: "unsupported_collection",
        message: expect.stringContaining("skillForgeClusters")
      }]
    });
  });

  it("returns a structured diagnostic and failed receipt when broad context compilation throws", async () => {
    const { entry, hubToken } = await registeredContextTool();
    const response = await entry.handler({
      hubToken,
      projectId: "proj_missing",
      surface: SCOPE.surface,
      framePurpose: "reanchor",
      include: ["documents", "memories"],
      noExternalMemory: true
    });
    const payload = parseToolResponse<{
      error: string;
      message: string;
      diagnosticRef: string;
      receiptId: string;
      receipt: {
        status: string;
        projectId?: string;
        actorId?: string;
        metadata: { errorCode: string; requestedProjectId?: string; requestedActorId?: string };
      };
    }>(response);

    expect(response.isError).toBe(true);
    expect(payload).toMatchObject({
      error: "context_compile_failed",
      diagnosticRef: expect.any(String),
      receiptId: expect.any(String),
      receipt: {
        status: "failed",
        metadata: { errorCode: "context_compile_failed" }
      }
    });
    expect(payload.message).toContain("targeted context tools");
    expect(payload.message).not.toContain("proj_missing");

    // This path is reached BECAUSE scope resolution failed, so the receipt must never be
    // stamped with the unresolved project: `tool_call_receipts.project_id` is a real FK on
    // the Supabase backend, and an insert that dies at flush leaves a never-landed receipt
    // that already advanced the in-memory hash/sequence chain.
    expect(payload.receipt.projectId, "an unresolved project must not become an FK value").toBeUndefined();
    expect(payload.receipt.metadata.requestedProjectId).toBe("proj_missing");
    // The actor DID resolve, so it is stamped normally and not echoed into metadata.
    expect(payload.receipt.actorId).toBe(SCOPE.actorId);
    expect(payload.receipt.metadata.requestedActorId).toBeUndefined();
  });

  it("writes no receipt at all when the actor itself does not resolve", async () => {
    const { context, entry, hubToken } = await registeredContextTool();
    // agent_identities is a NOT NULL FK: a receipt for an unregistered actor provably
    // cannot land, so enqueuing one would corrupt the hash chain for every later receipt.
    // The structured diagnostic must still come back — just without a receipt.
    const store = context.getRuntimeStore();
    const realSnapshot = store.snapshot();
    const snapshotSpy = vi
      .spyOn(store, "snapshot")
      .mockReturnValue({ ...realSnapshot, actors: [] });
    const appendSpy = vi.spyOn(store, "appendReceipt");

    try {
      const response = await entry.handler({
        hubToken,
        projectId: "proj_missing",
        surface: SCOPE.surface,
        framePurpose: "reanchor",
        include: ["documents", "memories"],
        noExternalMemory: true
      });
      const payload = parseToolResponse<{
        error: string;
        diagnosticRef: string;
        receiptId?: string;
      }>(response);

      expect(response.isError).toBe(true);
      expect(payload.error).toBe("context_compile_failed");
      expect(payload.diagnosticRef, "the diagnostic stays usable without a receipt").toEqual(expect.any(String));
      expect(payload).not.toHaveProperty("receiptId");
      expect(payload).not.toHaveProperty("receipt");
      expect(appendSpy, "no receipt may be enqueued for an unresolvable actor").not.toHaveBeenCalled();
    } finally {
      snapshotSpy.mockRestore();
      appendSpy.mockRestore();
    }
  });
});
