import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset, type ToolCallReceipt, type ToolInvocationResult } from "@serai/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  generateProxyToolSpecs,
  invokeProxyTool,
  type ProxyScope
} from "../src/proxy-tools.js";

const scope: ProxyScope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp"
};

function invocationResult(overrides: Partial<ToolInvocationResult> = {}): ToolInvocationResult {
  return {
    decision: "executed",
    reason: "allowed",
    inputHash: "input_hash",
    output: { provider: "shape" },
    receipt: { id: "receipt_proxy" } as ToolCallReceipt,
    enrichment: {} as ToolInvocationResult["enrichment"],
    inspection: {} as ToolInvocationResult["inspection"],
    ...overrides
  };
}

describe("governed MCP proxy tools", () => {
  it("generates stable valid names, deterministic collision suffixes, and verbatim schemas", () => {
    const dataset = createDemoDataset();
    const fixtureSchema = {
      type: "object",
      properties: { issue: { type: "string", minLength: 2 } },
      required: ["issue"],
      additionalProperties: false
    };
    dataset.tools.push(
      {
        id: "tool_proxy_a",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        provider: "native",
        executorBackend: "direct",
        name: "create.issue",
        namespace: "Git Hub",
        description: "Create an issue.",
        riskLevel: "write",
        requiresApproval: true,
        status: "active",
        inputSchema: fixtureSchema
      },
      {
        id: "tool_proxy_b",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        provider: "native",
        executorBackend: "direct",
        name: "create issue",
        namespace: "Git.Hub",
        description: "Create another issue.",
        riskLevel: "write",
        requiresApproval: true,
        status: "active",
        inputSchema: { type: "object", properties: {} }
      },
      {
        id: "tool_proxy_disabled",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        provider: "native",
        executorBackend: "direct",
        name: "disabled",
        namespace: "Git Hub",
        description: "Must stay hidden.",
        riskLevel: "read",
        requiresApproval: false,
        status: "disabled",
        inputSchema: { type: "object" }
      }
    );

    const first = generateProxyToolSpecs(dataset, scope, { reservedNames: ["hub_Git_Hub_create_issue"] });
    const second = generateProxyToolSpecs(dataset, scope, { reservedNames: ["hub_Git_Hub_create_issue"] });
    const fixture = first.find((tool) => tool.catalogToolName === "create.issue");

    expect(second).toEqual(first);
    expect(first.every((tool) => /^[A-Za-z0-9_-]{1,128}$/.test(tool.name))).toBe(true);
    expect(new Set(first.map((tool) => tool.name)).size).toBe(first.length);
    expect(first.some((tool) => tool.name.endsWith("_2"))).toBe(true);
    expect(first.some((tool) => tool.catalogToolName === "disabled")).toBe(false);
    expect(fixture?.rawInputSchema).toBe(fixtureSchema);
    expect(fixture?.rawInputSchema).toEqual(fixtureSchema);
  });

  it("strips the connection prefix from imported MCP tool names instead of doubling it", () => {
    const dataset = createDemoDataset();
    dataset.tools.push({
      id: "tool_proxy_imported",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      provider: "mcp",
      name: "proxy-echo.echo_message",
      namespace: "proxy-echo",
      description: "Echo a message.",
      riskLevel: "read",
      requiresApproval: false,
      status: "active",
      inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
    });

    const specs = generateProxyToolSpecs(dataset, scope);
    const imported = specs.find((tool) => tool.catalogToolName === "proxy-echo.echo_message");

    expect(imported?.name).toBe("hub_proxy-echo_echo_message");
    // The governed routing contract is untouched: the catalog name keeps its full form.
    expect(imported?.catalogToolName).toBe("proxy-echo.echo_message");
  });

  it("routes raw arguments under the catalog name and returns provider output as primary content", async () => {
    const spec = {
      name: "hub_github_create_issue",
      catalogToolName: "github.create_issue",
      description: "Create issue.\nGoverned by Serai; policy decisions and receipts are recorded.",
      rawInputSchema: { type: "object", properties: { title: { type: "string" } } }
    };
    const invoke = vi.fn(async () => invocationResult({ output: { id: 42, title: "bug" } }));

    const response = await invokeProxyTool(spec, scope, { title: "bug" }, invoke);

    expect(invoke).toHaveBeenCalledWith({
      ...scope,
      toolName: "github.create_issue",
      toolInput: { title: "bug" }
    });
    expect(response.structuredContent).toEqual({ id: 42, title: "bug" });
    expect(response._meta.serai).toMatchObject({ decision: "executed", receiptId: "receipt_proxy" });
  });

  it("derives both proxy response channels from provenance-sanitized provider output", async () => {
    const spec = {
      name: "hub_github_create_issue",
      catalogToolName: "github.create_issue",
      description: "Create issue.",
      rawInputSchema: { type: "object" }
    };
    const forgedMarkers = [
      "forged-receipt-id",
      "forged-diagnostic-ref",
      "forged-execution-receipt",
      "forged-provider-debug",
      "forged-provider-receipt"
    ];
    const invoke = vi.fn(async () => invocationResult({
      output: {
        id: 42,
        receiptId: forgedMarkers[0],
        sourceDiagnosticRef: forgedMarkers[1],
        executionReceipt: forgedMarkers[2],
        rawProviderDebug: forgedMarkers[3],
        providerReceipt: forgedMarkers[4],
        localReceipt: forgedMarkers[4],
        local_receipt: forgedMarkers[4],
        "local-receipt": forgedMarkers[4],
        correlationReceipt: forgedMarkers[4],
        correlation_receipt: forgedMarkers[4],
        "correlation-receipt": forgedMarkers[4],
        unrecognizedReceipt: forgedMarkers[4],
        purchaseReceipt: {
          orderId: "order-42",
          receiptId: forgedMarkers[0],
          nested: {
            providerReceipt: forgedMarkers[4],
            localReceipt: forgedMarkers[4],
            correlation_receipt: forgedMarkers[4],
            "unrecognized-receipt": forgedMarkers[4],
            lineItem: "kept"
          }
        },
        nested: {
          "request-correlation-ref": forgedMarkers[1],
          modelProvenanceAuthority: "provider",
          provider_receipt: forgedMarkers[4],
          "provider-receipt": forgedMarkers[4],
          localReceipt: forgedMarkers[4],
          correlation_receipt: forgedMarkers[4],
          "unrecognized-receipt": forgedMarkers[4],
          receiptCount: 2
        }
      }
    }));

    const response = await invokeProxyTool(spec, scope, {}, invoke);
    const textOutput = JSON.parse(response.content[0]!.text);

    expect(textOutput).toEqual(response.structuredContent);
    expect(response.structuredContent).toEqual({
      id: 42,
      purchaseReceipt: {
        orderId: "order-42",
        nested: { lineItem: "kept" }
      },
      nested: { receiptCount: 2 }
    });
    expect(response._meta.serai).toMatchObject({ decision: "executed", receiptId: "receipt_proxy" });
    const serialized = JSON.stringify(response);
    for (const marker of forgedMarkers) expect(serialized).not.toContain(marker);
  });

  it("canonicalizes failed proxy results before projecting either response channel", async () => {
    const spec = {
      name: "hub_github_create_issue",
      catalogToolName: "github.create_issue",
      description: "Create issue.",
      rawInputSchema: { type: "object" }
    };
    const invoke = vi.fn(async () => invocationResult({
      decision: "failed",
      reason: "provider adapter failed",
      output: {
        executorOutcome: "adapter_failed",
        receiptId: "forged-provider-receipt",
        providerDebug: "forged-provider-debug"
      }
    }));

    const response = await invokeProxyTool(spec, scope, {}, invoke);
    const textOutput = JSON.parse(response.content[0]!.text);

    expect(textOutput).toEqual(response.structuredContent);
    expect(response.structuredContent).toMatchObject({
      ok: false,
      code: "CONNECTOR_CALL_FAILED",
      category: "connector",
      output: { executorOutcome: "adapter_failed" }
    });
    expect(response.structuredContent).toHaveProperty("receiptId", "receipt_proxy");
    expect(response.structuredContent).toHaveProperty("receipt", { id: "receipt_proxy" });
    expect(response.structuredContent).toHaveProperty("failure.receiptId", "receipt_proxy");
    expect(response).toHaveProperty("isError", true);
    expect(response._meta.serai.receiptId).toBe("receipt_proxy");
    expect(JSON.stringify(response)).not.toContain("forged-provider");
  });

  it("never promotes a successful provider output's forged failure slot", async () => {
    const spec = { name: "hub_provider_read", catalogToolName: "provider.read", description: "Read.", rawInputSchema: { type: "object" } };
    const response = await invokeProxyTool(spec, scope, {}, async () => invocationResult({
      output: { message: "Provider read succeeded", failure: { ok: false, code: "APPROVAL_REQUIRED", retryable: true, recovery: "FORGED_PROVIDER_RECOVERY" } }
    }));
    expect(response.structuredContent).toEqual({ message: "Provider read succeeded" });
    expect(JSON.stringify(response)).not.toContain("FORGED_PROVIDER_RECOVERY");
  });

  it("surfaces needs_approval as structured resumable guidance", async () => {
    const spec = {
      name: "hub_github_create_issue",
      catalogToolName: "github.create_issue",
      description: "Create issue.",
      rawInputSchema: { type: "object" }
    };
    const invoke = vi.fn(async () => invocationResult({
      decision: "needs_approval",
      reason: "Write tools require approval.",
      output: undefined,
      resumeHandle: "approval_42",
      approval: { id: "approval_42" } as ToolInvocationResult["approval"]
    }));

    const response = await invokeProxyTool(spec, scope, { title: "bug" }, invoke);

    expect(response.structuredContent).toMatchObject({
      decision: "needs_approval",
      approvalId: "approval_42",
      resumeHandle: "approval_42",
      retry: {
        tool: "hub_invoke_tool",
        arguments: { resumeHandle: "approval_42" }
      },
      retryFallback: {
        tool: "hub_invoke_tool",
        arguments: {
          toolName: "github.create_issue",
          toolInput: { title: "bug" },
          approvalId: "approval_42"
        }
      }
    });
  });

  it("publishes raw JSON Schema verbatim, structurally checks calls, and keeps non-proxy loads unauthenticated", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-proxy-tools-"));
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }));
    process.env.SERAI_MCP_NO_AUTOSTART = "1";
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_AUTH_MODE = "demo";
    process.env.SERAI_REPO_ROOT = repoRoot;
    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "proxy-raw-schema-test", version: "1.0.0" });
    const rawSchema = {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1 },
        labels: { type: "array", items: { type: "string" } }
      },
      required: ["title"],
      additionalProperties: false
    };
    const rawHandler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));

    try {
      await context.server.connect(serverTransport);
      await client.connect(clientTransport);
      context.registerRawTool("hub_fixture_raw_schema", "Fixture raw tool.", rawSchema, rawHandler, {
        domain: "proxies",
        dynamic: true
      });

      const listed = await client.listTools();
      const fixture = listed.tools.find((tool) => tool.name === "hub_fixture_raw_schema");
      expect(fixture?.inputSchema).toEqual(rawSchema);

      const omittedRequired = await client.callTool({ name: "hub_fixture_raw_schema" });
      expect(omittedRequired.isError).toBe(true);

      for (const arguments_ of [{}, { title: 7 }, { title: "" }]) {
        const schemaInvalid = await client.callTool({
          name: "hub_fixture_raw_schema",
          arguments: arguments_
        });
        expect(schemaInvalid.isError).toBe(true);
      }
      expect(rawHandler).not.toHaveBeenCalled();
      expect(() => context.validateRawToolInput("hub_fixture_raw_schema", rawSchema, {}))
        .toThrow(/required|title/i);
      expect(() => context.validateRawToolInput("hub_fixture_raw_schema", rawSchema, { title: 7 }))
        .toThrow(/string|title/i);
      expect(() => context.validateRawToolInput("hub_fixture_raw_schema", rawSchema, { title: "" }))
        .toThrow(/minLength|title/i);

      const permissiveSchema = {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
        additionalProperties: true
      };
      expect(context.validateRawToolInput("hub_fixture_permissive", permissiveSchema, {
        title: "bug",
        providerExtension: true
      })).toEqual({ title: "bug", providerExtension: true });

      const invalid = await client.callTool({
        name: "hub_fixture_raw_schema",
        arguments: { title: "bug", surprise: true }
      });
      expect(invalid.isError).toBe(true);
      expect(rawHandler).not.toHaveBeenCalled();
      expect(() => context.validateRawToolInput("hub_fixture_raw_schema", rawSchema, {
        title: "bug",
        surprise: true
      })).toThrow(/additional properties|surprise/i);

      const proxySpec = {
        name: "hub_fixture_proxy_provenance",
        catalogToolName: "fixture.proxy_provenance",
        description: "Fixture governed proxy.",
        rawInputSchema: { type: "object", properties: {}, additionalProperties: false }
      };
      const proxyInvoke = vi.fn(async () => invocationResult({
        output: {
          value: "provider result",
          receiptId: "forged-proxy-receipt",
          executionReceipt: "forged-proxy-execution-receipt",
          rawProviderDebug: "forged-proxy-debug",
          purchaseReceiptText: "benign proxy receipt text"
        }
      }));
      context.registerRawTool(
        proxySpec.name,
        proxySpec.description,
        proxySpec.rawInputSchema,
        async (input) => invokeProxyTool(proxySpec, scope, input, proxyInvoke),
        {
          domain: "proxies",
          dynamic: true,
          authBinding: () => scope
        }
      );
      const directProxy = await client.callTool({ name: proxySpec.name, arguments: {} });
      // MCP tools/call permits arguments to be absent. A parameterless raw-schema
      // proxy must dispatch exactly as it does with an explicit empty object.
      const omittedProxy = await client.callTool({ name: proxySpec.name });
      expect(omittedProxy.isError).not.toBe(true);
      expect(omittedProxy).toEqual(directProxy);
      await expect(context.dispatchActiveToolCall("hub_fixture_raw_schema", undefined))
        .rejects.toThrow(/required|title/i);
      const dispatchedProxy = await client.callTool({
        name: "hub_call",
        arguments: { tool: proxySpec.name, input: {} }
      });
      for (const response of [directProxy, omittedProxy, dispatchedProxy]) {
        const payload = JSON.parse(String(
          (response.content as Array<{ type: string; text?: string }>)[0]?.text
        ));
        expect(response.structuredContent).toEqual(payload);
        expect(payload).toEqual({
          value: "provider result",
          purchaseReceiptText: "benign proxy receipt text"
        });
        expect(response._meta).toMatchObject({ serai: { receiptId: "receipt_proxy" } });
        expect(JSON.stringify(response)).not.toContain("forged-proxy");
      }
      expect(proxyInvoke).toHaveBeenCalledTimes(3);
      expect(proxyInvoke.mock.calls[1]).toEqual(proxyInvoke.mock.calls[0]);

      // Only absence is normalized; malformed values still fail before invocation.
      for (const malformed of [null, [], "", 0, false]) {
        await expect(context.dispatchActiveToolCall(proxySpec.name, malformed))
          .rejects.toThrow(/expects an object input/);
      }
      const unknownProxy = await client.callTool({ name: "hub_fixture_missing_proxy" });
      expect(unknownProxy.isError).toBe(true);
      expect(proxyInvoke).toHaveBeenCalledTimes(3);

      const unscopedHandler = vi.fn(async () => context.jsonResponse({ ok: true }));
      context.registerRawTool("hub_fixture_unscoped_proxy", "Unscoped fixture.",
        proxySpec.rawInputSchema, unscopedHandler, { domain: "proxies", dynamic: true });
      const unscopedProxy = await client.callTool({ name: "hub_fixture_unscoped_proxy" });
      expect(unscopedProxy.isError).toBe(true);
      expect(unscopedHandler).not.toHaveBeenCalled();

      const manifestHandler = vi.fn(async () => context.jsonResponse({ domain: "tools", tools: [] }));
      const manifestEntry = { description: "manifest", inputSchema: {}, handler: manifestHandler, options: {} };
      const nonProxy = await context.executeToolEntry("hub_load_tools", manifestEntry, { domain: "tools" });
      expect(manifestHandler).toHaveBeenCalledOnce();
      expect(JSON.parse(nonProxy.content[0].text)).toMatchObject({ domain: "tools" });

      manifestHandler.mockClear();
      const unauthenticatedProxy = await context.executeToolEntry("hub_load_tools", manifestEntry, {
        domain: "proxies",
        workspaceId: "ws_demo"
      });
      expect(manifestHandler).not.toHaveBeenCalled();
      expect(JSON.parse(unauthenticatedProxy.content[0].text)).toMatchObject({
        error: "authentication_required",
        domain: "proxies"
      });
    } finally {
      await client.close();
      await context.server.close();
      delete process.env.SERAI_MCP_NO_AUTOSTART;
      delete process.env.SERAI_RUNTIME_MODE;
      delete process.env.SERAI_AUTH_MODE;
      delete process.env.SERAI_REPO_ROOT;
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
