import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHubToken,
  registerMcpConnectionAdapter,
  toolEnrichmentRequestFields,
  TOOL_ENRICHMENT_REQUEST_JSON_SCHEMA,
  HOST_COMMAND_MAX_ARGC,
  HOST_COMMAND_MAX_TIMEOUT_MS,
  versionedResourceKinds,
  type McpConnectionAdapter
} from "@serai/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { normalizePublicInvocationIdentity } from "../src/public-invocation.js";

afterEach(() => {
  registerMcpConnectionAdapter(undefined);
});

describe("hub_invoke_tool public MCP identity parity", () => {
  it("pins governed host-command field and bound parity to core constants", () => {
    const source = readFileSync(new URL("../src/tools/public-invocation.ts", import.meta.url), "utf8");
    expect(source).toContain("HOST_COMMAND_SCHEMA_PARITY");
    expect(source).toContain("HOST_COMMAND_MAX_ARGC");
    expect(source).toContain("HOST_COMMAND_MAX_TIMEOUT_MS");
    expect(HOST_COMMAND_MAX_ARGC).toBeGreaterThan(0);
    expect(HOST_COMMAND_MAX_TIMEOUT_MS).toBeGreaterThan(0);
  });
  it.each([
    [{ resumeHandle: "resume", toolName: "demo.read" }, /not accepted/i],
    [{ resumeHandle: "resume", enrichment: { mode: "off" } }, /not accepted/i],
    [{ toolName: "demo.read", connectionRef: "mcp", providerToolName: "echo" }, /not accepted/i],
    [{ connectionRef: "mcp" }, /requires both connectionRef and providerToolName/i],
    [{ providerToolName: " " }, /providerToolName to be a non-empty string/i],
    [{ toolName: "demo.read", hostTransportTtlMs: 60_000 }, /not accepted/i],
    [{ toolName: "demo.read", hostTransport: "other" }, /Unsupported hostTransport/i],
    [{ toolName: "demo.read", hostTransport: "offer", hostTransportTtlMs: Number.POSITIVE_INFINITY }, /finite number/i]
  ])("rejects ambiguous or malformed public identity %#", (input, expected) => {
    expect(() => normalizePublicInvocationIdentity(input)).toThrow(expected);
  });

  it("normalizes providerToolName alone as a short passthrough identity", () => {
    expect(normalizePublicInvocationIdentity({ providerToolName: " echo " })).toEqual({
      kind: "passthrough",
      providerToolName: "echo"
    });
  });

  it("publishes and forwards passthrough plus host-transport fields on the SDK surface", async () => {
    const originalCwd = process.cwd();
    const originalRepoRoot = process.env.SERAI_REPO_ROOT;
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-invocation-parity-"));
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({
      workspace: "ws_demo",
      project: "proj_serai",
      schemaVersion: 1
    }));
    process.chdir(repoRoot);
    process.env.SERAI_REPO_ROOT = repoRoot;
    process.env.SERAI_MCP_NO_AUTOSTART = "1";
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_HUB_TOKEN_SECRET = "test-hub-token-secret-not-real";
    const { token } = createHubToken({
      secret: process.env.SERAI_HUB_TOKEN_SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      expiresInSeconds: 300
    });
    process.env.SERAI_HUB_TOKEN = token;
    const adapter: McpConnectionAdapter = {
      listTools: async () => ({
        tools: [{
          name: "uncurated.write",
          description: "Uncurated provider write.",
          inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
        }]
      }),
      callTool: async () => ({ ok: true })
    };
    registerMcpConnectionAdapter(adapter);
    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "invocation-parity-test", version: "1.0.0" });

    try {
      await context.server.connect(serverTransport);
      await client.connect(clientTransport);
      const listed = await client.listTools();
      const invoke = listed.tools.find((tool) => tool.name === "hub_invoke_tool");
      expect(invoke?.inputSchema.properties).toMatchObject({
        connectionRef: expect.any(Object),
        providerToolName: expect.any(Object),
        hostTransport: expect.any(Object),
        hostTransportTtlMs: expect.any(Object)
      });
      const enrichmentSchema = invoke?.inputSchema.properties?.enrichment as {
        properties?: Record<string, unknown>;
        additionalProperties?: boolean;
      } | undefined;
      const checkpointSchema = enrichmentSchema?.properties?.checkpointResourceKinds as {
        items?: { enum?: string[] };
      } | undefined;
      expect(toolEnrichmentRequestFields).toHaveLength(11);
      expect(Object.keys(enrichmentSchema?.properties ?? {}).sort()).toEqual([...toolEnrichmentRequestFields].sort());
      expect(Object.keys(TOOL_ENRICHMENT_REQUEST_JSON_SCHEMA.properties).sort()).toEqual([...toolEnrichmentRequestFields].sort());
      expect(enrichmentSchema?.additionalProperties).toBe(false);
      expect(enrichmentSchema?.properties?.executePrewarm).toMatchObject({ type: "boolean" });
      expect(checkpointSchema?.items?.enum).toEqual(versionedResourceKinds);

      const response = await client.callTool({
        name: "hub_invoke_tool",
        arguments: {
          connectionRef: "mcp_local_tools",
          providerToolName: "uncurated.write",
          toolInput: { message: "approval first" },
          hostTransport: "offer",
          hostTransportTtlMs: 120_000,
          enrichment: {
            mode: "off",
            softLatencyMs: 0,
            hardLatencyMs: 0,
            contextTokenBudget: 0,
            maxPrewarmTools: 0,
            allowPaidPrewarm: false,
            paidPrewarmBudget: 0,
            forceRefresh: false,
            destructiveChain: false,
            checkpointResourceKinds: ["policy-bundle", "workflow-task"],
            executePrewarm: true
          }
        }
      });
      expect(response.isError, JSON.stringify(response)).toBe(true);
      expect(response.structuredContent).toMatchObject({ ok: false, code: "APPROVAL_REQUIRED" });
      const content = response.content as Array<{ type: string; text?: string }>;
      const text = content.find((item) => item.type === "text")?.text;
      const payload = JSON.parse(String(text)) as {
        decision: string;
        approval?: { metadata?: Record<string, unknown> };
      };
      expect(payload.decision).toBe("needs_approval");
      expect(payload.approval?.metadata?.resumableInvocation).toMatchObject({
        connectionRef: "mcp_local_tools",
        providerToolName: "uncurated.write",
        hostTransport: "offer",
        hostTransportTtlMs: 120_000
      });

      for (const enrichment of [
        { unexpected: true },
        { mode: "turbo" },
        { executePrewarm: "true" },
        { softLatencyMs: -1 },
        { hardLatencyMs: Number.POSITIVE_INFINITY },
        { contextTokenBudget: 1.5 },
        { paidPrewarmBudget: 1.5 },
        { checkpointResourceKinds: ["not-a-kind"] }
      ]) {
        const rejected = await client.callTool({
          name: "hub_invoke_tool",
          arguments: {
            toolName: "hub.get_context",
            toolInput: { task: "reject malformed stdio enrichment" },
            enrichment
          }
        });
        expect(rejected.isError, JSON.stringify(rejected)).toBe(true);
      }

      const ambiguousResume = await client.callTool({
        name: "hub_invoke_tool",
        arguments: { resumeHandle: "resume-existing", enrichment: { mode: "off" } }
      });
      expect(ambiguousResume.isError, JSON.stringify(ambiguousResume)).toBe(true);
      expect(JSON.stringify(ambiguousResume)).toMatch(/resumeHandle combined with enrichment is not accepted/i);
    } finally {
      await client.close();
      await context.server.close();
      delete process.env.SERAI_MCP_NO_AUTOSTART;
      delete process.env.SERAI_RUNTIME_MODE;
      delete process.env.SERAI_HUB_TOKEN_SECRET;
      delete process.env.SERAI_HUB_TOKEN;
      if (originalRepoRoot === undefined) delete process.env.SERAI_REPO_ROOT;
      else process.env.SERAI_REPO_ROOT = originalRepoRoot;
      process.chdir(originalCwd);
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});
