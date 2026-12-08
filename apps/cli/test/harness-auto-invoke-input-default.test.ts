import { describe, expect, it } from "vitest";
import { sha256 } from "@serai/core/hook";
import { governedRewriteForToolCall } from "../../../packages/core/src/harness-enforcement.js";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { buildAutoInvokeRequest, deriveAutoInvokeIdempotencyKey, type AutoInvokeContext } from "../src/harness-auto-invoke.js";

import { createDemoDataset } from "../../../packages/core/src/fixtures.js";
import { createReceipt } from "../../../packages/core/src/receipt.js";
import { InMemoryHubStore } from "../../../packages/core/src/store.js";
import { replayIdempotentFinalReceipt } from "../../../packages/core/src/tool-router/idempotency.js";
import type { ToolInvocationEnrichment, ToolInspectionTrace } from "../../../packages/core/src/types.js";

const context: AutoInvokeContext = {
  eventName: "PreToolUse", workspaceId: "ws_demo", actorId: "agent_codex",
  surface: "codex", sessionId: "input-default-session", toolUseId: "input-default-call", env: {}
};
const canonicalTool = "example.no_arguments";

// Follow the real JSON parser and exact catalog rewrite; stop before any executor runs.
function requestForPayload(payload: Record<string, unknown>, ctx = context) {
  const parsed = parseHarnessHookPayload(JSON.stringify({ tool_name: "mcp__example__no_arguments", ...payload }));
  const rewrite = governedRewriteForToolCall(parsed.toolName!, parsed.toolInput, canonicalTool);
  if (rewrite.tool !== "hub_invoke_tool") throw new Error("Expected the catalog invoke-tool route.");
  expect(rewrite.confidence).toBe("exact");
  return buildAutoInvokeRequest(ctx, rewrite);
}
function expectedKey(input: unknown, ctx = context) {
  const call = ctx.toolUseId ? `:call:${sha256(ctx.toolUseId)}` : "";
  return `autoinvoke:${ctx.sessionId || "sessionless"}${call}:${canonicalTool}:${sha256(input)}`;
}
function transmittedInput(request: ReturnType<typeof buildAutoInvokeRequest>) {
  return request.args[request.args.indexOf("--input") + 1];
}

describe("auto-invoke request input defaults", () => {
  it.each([
    ["omitted", {}],
    ["undefined before JSON encoding", { tool_input: undefined }],
    ["snake-case null", { tool_input: null }],
    ["explicit empty object", { tool_input: {} }]
  ])("hashes the transmitted empty object for %s arguments", (_label, payload) => {
    const request = requestForPayload(payload);
    expect(transmittedInput(request)).toBe("{}");
    expect(request.idempotencyKey).toBe(expectedKey({}));
    expect(request.args[request.args.indexOf("--idempotencyKey") + 1]).toBe(request.idempotencyKey);
    expect(request.retryCommand).toContain(request.idempotencyKey);
  });

  it("preserves the historical explicit-null key although the wire input defaults to an empty object", () => {
    const legacyNullKey = "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b";
    const parsedRequest = requestForPayload({ toolInput: null });
    const directRewrite = governedRewriteForToolCall("mcp__example__no_arguments", null, canonicalTool);
    if (directRewrite.tool !== "hub_invoke_tool") throw new Error("Expected invoke-tool.");
    const directRequest = buildAutoInvokeRequest(context, directRewrite);
    for (const request of [parsedRequest, directRequest]) {
      expect(transmittedInput(request)).toBe("{}");
      expect(request.idempotencyKey).toBe(legacyNullKey);
      expect(request.retryCommand).toContain(legacyNullKey);
    }
    expect(parsedRequest.idempotencyKey).not.toBe(requestForPayload({ tool_input: {} }).idempotencyKey);
  });

  it.each([false, 0, "", "a value", [], { b: 2, a: 1 }])(
    "preserves nonnull serialized input and its existing canonical hash for %j", (toolInput) => {
      const request = requestForPayload({ tool_input: toolInput });
      expect(transmittedInput(request)).toBe(JSON.stringify(toolInput));
      expect(request.idempotencyKey).toBe(expectedKey(toolInput));
    }
  );

  it("retains session and tool-use identity separation with default arguments", () => {
    const original = requestForPayload({});
    const anotherCall = requestForPayload({}, { ...context, toolUseId: "another-call" });
    const anotherSession = requestForPayload({}, { ...context, sessionId: "another-session" });
    const sessionless = requestForPayload({}, { ...context, sessionId: undefined, toolUseId: undefined });
    expect(new Set([original, anotherCall, anotherSession, sessionless].map((request) => request.idempotencyKey)).size).toBe(4);
    expect(sessionless.idempotencyKey).toBe(expectedKey({}, { ...context, sessionId: undefined, toolUseId: undefined }));
    expect(requestForPayload({ tool_input: { value: 1 } }).idempotencyKey).not.toBe(original.idempotencyKey);
  });

  it("preserves the full host-command request hash and bytes", () => {
    const input = { version: 0 as const, command: "git", argv: ["status", "--short"] };
    const request = buildAutoInvokeRequest(context, {
      tool: "hub_invoke_host_command", route: "git-v1", confidence: "exact", input
    });
    expect(transmittedInput(request)).toBe(JSON.stringify(input));
    expect(request.idempotencyKey).toBe(`autoinvoke:${context.sessionId}:call:${sha256(context.toolUseId)}:hub_invoke_host_command:${sha256(input)}`);
  });
});

// Literal keys captured from the previous implementation; these persist on receipts.
const legacyVectors = [
  {
    "input": null,
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"
  },
  {
    "input": {},
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
  },
  {
    "input": false,
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:fcbcf165908dd18a9e49f7ff27810176db8e9f63b4352213741664245224f8aa"
  },
  {
    "input": 0,
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:5feceb66ffc86f38d952786c6d696c79c2dbc239dd4e91b46729d73a27fb57e9"
  },
  {
    "input": "",
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:12ae32cb1ec02d01eda3581b127c1fee3b0dc53572ed6baf239721a03d82e126"
  },
  {
    "input": [],
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"
  },
  {
    "input": {
      "b": 2,
      "a": 1
    },
    "key": "autoinvoke:input-default-session:call:e3699088a25342ffc7d2a5064f28a28c74f14b230cbdde3f905557a43d8d7b0f:example.no_arguments:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777"
  }
];

describe("auto-invoke persisted key compatibility", () => {
  it.each(legacyVectors)("retains the literal legacy key for $input", ({ input, key }) => {
    expect(deriveAutoInvokeIdempotencyKey(context.sessionId, canonicalTool, input, context.toolUseId)).toBe(key);
    expect(requestForPayload({ toolInput: input }).idempotencyKey).toBe(key);
  });

  it("replays an existing explicit-null receipt with the unchanged request key", () => {
    const dataset = createDemoDataset();
    const tool = { ...dataset.tools[0]!, name: canonicalTool };
    const legacyKey = legacyVectors[0]!.key;
    const receipt = createReceipt({
      workspaceId: context.workspaceId, actorId: context.actorId, sessionId: context.sessionId,
      toolName: "hub_invoke_tool", riskLevel: "write", status: "executed", input: {},
      idempotencyKey: legacyKey, metadata: { targetToolName: tool.name, targetInputHash: sha256({}) }
    });
    dataset.receipts = [receipt];
    const store = new InMemoryHubStore(dataset);
    const request = requestForPayload({ toolInput: null });
    const params = {
      dataset: store.snapshot(), tool, inputHash: sha256({}),
      enrichment: { status: "ready" } as ToolInvocationEnrichment,
      inspection: { id: "inspection_null_retry" } as ToolInspectionTrace,
      invocation: { ...context, store, toolName: tool.name, toolInput: {}, idempotencyKey: request.idempotencyKey }
    };
    const replay = replayIdempotentFinalReceipt(params);
    expect(request.idempotencyKey).toBe(legacyKey);
    expect(replay?.decision).toBe("executed");
    expect(replay?.receipt.id).toBe(receipt.id);
    // Same wire bytes do not grant an alias between old null and {} keys.
    expect(replayIdempotentFinalReceipt({ ...params, invocation: {
      ...params.invocation, idempotencyKey: legacyVectors[1]!.key
    } })).toBeUndefined();
  });
});
