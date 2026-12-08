import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listToolsForContext } from "../src/context.js";
import {
  checkExtensionReadiness,
  createExtensionCatalogEntry,
  installExtension,
  listExtensionReadiness
} from "../src/extensions.js";
import { createDemoDataset } from "../src/fixtures.js";
import { serializeLocalMcpStdioAllowlist, validateMcpRuntimeDescriptor } from "../src/mcp-config.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";

function localFixturePath(): string {
  return fileURLToPath(new URL("./fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
}

const originalLocalMcpStdioAllowlist = process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;

function allowLocalFixtureDescriptor() {
  process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = serializeLocalMcpStdioAllowlist([
    { command: process.execPath, args: [localFixturePath()] }
  ]);
}

afterEach(() => {
  if (originalLocalMcpStdioAllowlist === undefined) delete process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;
  else process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = originalLocalMcpStdioAllowlist;
});

describe("extension catalog model", () => {
  it("represents native, Composio, MCP stdio, MCP streamable HTTP, manual, and ACP entries", () => {
    const dataset = createDemoDataset();
    expect(new Set(dataset.extensionCatalog.map((entry) => entry.sourceType))).toEqual(new Set([
      "native",
      "composio",
      "mcp-stdio",
      "mcp-streamable-http",
      "manual",
      "acp"
    ]));
  });

  it("ships the marketing vertical's analytics, social, and email capabilities", () => {
    const catalog = new Map(createDemoDataset().extensionCatalog.map((entry) => [entry.slug, entry]));

    expect(catalog.get("google-analytics-composio")).toMatchObject({
      sourceType: "composio",
      credentialRequirements: [{ key: "provider", required: true }],
      tools: [expect.objectContaining({ name: "google_analytics.run_report", riskLevel: "read", requiresApproval: false })]
    });
    expect(catalog.get("google-analytics-composio")?.tools[0]?.providerToolSlug).toBe("GOOGLE_ANALYTICS_RUN_REPORT");
    expect(catalog.get("twitter-composio")?.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "twitter.creation_of_a_post", providerToolSlug: "TWITTER_CREATION_OF_A_POST", riskLevel: "external", requiresApproval: true }),
      expect.objectContaining({ name: "twitter.get_post_analytics", providerToolSlug: "TWITTER_GET_POST_ANALYTICS", riskLevel: "read", requiresApproval: false })
    ]));
    expect(catalog.get("mailchimp-composio")?.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "mailchimp.add_campaign", providerToolSlug: "MAILCHIMP_ADD_CAMPAIGN", riskLevel: "write", requiresApproval: true }),
      expect.objectContaining({ name: "mailchimp.send_campaign", providerToolSlug: "MAILCHIMP_SEND_CAMPAIGN", riskLevel: "external", requiresApproval: true }),
      expect.objectContaining({ name: "mailchimp.get_campaign_report", providerToolSlug: "MAILCHIMP_GET_CAMPAIGN_REPORT", riskLevel: "read", requiresApproval: false })
    ]));
  });

  it("routes the starter GitHub issue tool through its documented Composio action", () => {
    const github = createDemoDataset().extensionCatalog.find((entry) => entry.slug === "github-composio");
    expect(github?.tools).toContainEqual(expect.objectContaining({
      name: "github.create_issue",
      providerToolSlug: "GITHUB_CREATE_AN_ISSUE"
    }));
  });

  it("preserves the built-in manual vault reference without executable tools", () => {
    const manual = createDemoDataset().extensionCatalog.find((entry) => entry.slug === "manual-vault-reference");

    expect(manual).toMatchObject({
      sourceType: "manual",
      provider: "manual",
      tools: []
    });
  });

  it("rejects new manual tool definitions and not-implemented backend selections", () => {
    const tool = {
      slug: "run",
      name: "legacy.run",
      namespace: "legacy",
      description: "Legacy unwired action.",
      riskLevel: "write" as const,
      requiresApproval: true,
      inputSchema: {}
    };

    expect(() => createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "manual",
      slug: "legacy-manual",
      displayName: "Legacy Manual",
      description: "Reference-only connector.",
      tools: [tool]
    })).toThrow(/manual\/reference-only/i);

    expect(() => createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "future-sandbox",
      displayName: "Future Sandbox",
      description: "Declared but unwired backend.",
      tools: [{ ...tool, executorBackend: "daytona" }]
    })).toThrow(/historical compatibility but is not executable/i);
  });

  it.each([
    String.raw`http://localhost\evil/mcp`, String.raw`http://127.0.0.1\evil/mcp`,
    String.raw`https://github.com/path\suffix`
  ])("rejects a backslashed MCP URL before URL normalization: %s", (url) => {
    expect(() => validateMcpRuntimeDescriptor({ transport: "streamable-http", url }))
      .toThrow(/url must not contain backslashes/);
  });

  it("validates stdio and streamable HTTP descriptors without storing raw env/header values", () => {
    allowLocalFixtureDescriptor();
    expect(validateMcpRuntimeDescriptor({ transport: "stdio", command: process.execPath, args: [localFixturePath()], envKeys: ["API_TOKEN"] })).toMatchObject({
      transport: "stdio",
      command: process.execPath,
      envKeys: ["API_TOKEN"]
    });
    expect(validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "https://example.com/mcp", headerKeys: ["Authorization"] })).toMatchObject({
      transport: "streamable-http",
      url: "https://example.com/mcp"
    });
    expect(validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "http://127.0.0.1:3333/mcp", headerKeys: ["Authorization"] })).toMatchObject({
      transport: "streamable-http",
      url: "http://127.0.0.1:3333/mcp"
    });
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "http://example.test/mcp", headerKeys: ["Authorization"] })
    ).toThrow(/https unless it targets a loopback host/);
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "https://example.com/mcp", headers: { Authorization: "Bearer token-from-env" } })
    ).toThrow(/raw env\/header values/);
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "streamable-http", url: "https://example.com/mcp", headerKeys: ["Authorization"], metadata: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" })
    ).toThrow(/raw secret/i);
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "stdio", command: process.execPath, args: [localFixturePath()], envKeys: ["PATH"] })
    ).toThrow(/reserved environment variable PATH/);
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "stdio", command: process.execPath, args: [localFixturePath()], envKeys: ["NODE_OPTIONS"] })
    ).toThrow(/reserved environment variable NODE_OPTIONS/);
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "stdio", command: process.execPath, args: [localFixturePath()], envKeys: ["bad-key"] })
    ).toThrow(/safe environment variable names/);
  });

  it("rejects unallowlisted stdio descriptors and persisted cwd", () => {
    expect(() =>
      validateMcpRuntimeDescriptor({ transport: "stdio", command: "/bin/sh", args: ["-lc", "echo no"] })
    ).toThrow(/host-allowlisted/);

    allowLocalFixtureDescriptor();
    expect(() =>
      validateMcpRuntimeDescriptor({
        transport: "stdio",
        command: process.execPath,
        args: [localFixturePath()],
        cwd: "/tmp"
      })
    ).toThrow(/cannot persist cwd/);
  });
});

describe("extension install, binding, activation, and readiness", () => {
  it.each([
    ["manual provider", "manual", undefined],
    ["not-implemented backend", "native", "daytona"]
  ] as const)("refuses to create a project binding for a historical %s row", (_label, provider, executorBackend) => {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: `legacy-${provider}-${executorBackend ?? "tool"}`,
      displayName: "Legacy catalog row",
      description: "A pre-containment catalog fixture.",
      tools: [{
        slug: "run",
        name: "legacy.run",
        namespace: "legacy",
        description: "Legacy unwired action.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {}
      }]
    });
    // Simulate a historical row loaded from storage. New construction is rejected above, while
    // reads remain compatible with all legacy provider/backend values.
    catalog.provider = provider;
    catalog.tools[0]!.executorBackend = executorBackend;
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);
    const install = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id
    });
    const toolsBefore = store.snapshot().tools.length;
    const bindingsBefore = store.snapshot().projectToolBindings.length;

    const binding = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "run"
    });

    expect(binding.decision).toBe("block");
    expect(binding.reason).toMatch(/reference-only|not executable/i);
    expect(store.snapshot().tools).toHaveLength(toolsBefore);
    expect(store.snapshot().projectToolBindings).toHaveLength(bindingsBefore);
  });

  it("does not expose a workspace install until a project tool binding exists", async () => {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "workspace-only",
      displayName: "Workspace Only",
      description: "Installed but not bound.",
      tools: [{
        slug: "read",
        name: "workspace_only.read",
        namespace: "workspace_only",
        description: "Should not be visible without binding.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {}
      }]
    });
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);
    const installed = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id
    });
    expect(installed.decision).toBe("allow");

    const visible = listToolsForContext(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(visible.some((tool) => tool.name === "workspace_only.read")).toBe(false);

    const invocation = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "workspace_only.read",
      enrichment: false
    });
    expect(invocation.decision).toBe("blocked");
    expect((invocation.output as { accessDecision?: string }).accessDecision).toBe("not_found");
  });

  it("marks readiness as needs_credentials when a required credential ref is missing", () => {
    const dataset = createDemoDataset();
    const readiness = listExtensionReadiness({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      checkedAt: "2026-05-25T00:00:00.000Z"
    });
    const missing = readiness.find((item) => item.installId === "ext_install_local_mcp_missing");
    expect(missing?.status).toBe("needs_credentials");
    expect(missing?.missingCredentialRefs).toEqual(["local-mcp-token"]);
  });

  it("blocks invocation when the owning install is disabled", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "github.create_issue",
      enrichment: false
    });
    expect(result.decision).toBe("blocked");
    expect((result.output as { accessDecision?: string }).accessDecision).toBe("binding_blocked");
    expect((result.output as { reason?: string }).reason).toMatch(/disabled/i);
  });

  it("rejects raw secret-looking install config and non-vault credential refs", () => {
    const dataset = createDemoDataset();
    const catalog = dataset.extensionCatalog.find((entry) => entry.slug === "github-composio")!;
    const rawConfig = installExtension({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id,
      config: { token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
    });
    expect(rawConfig.decision).toBe("block");
    expect(rawConfig.reason).toMatch(/raw secret/i);

    const rawCredential = installExtension({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id,
      credentialRefs: { provider: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
    });
    expect(rawCredential.decision).toBe("block");
    expect(rawCredential.reason).toMatch(/vault:\/\//);
  });

  it("round-trips a stdio MCP descriptor through install, binding, and session activation", () => {
    allowLocalFixtureDescriptor();
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "mcp-stdio",
      slug: "roundtrip-stdio",
      displayName: "Roundtrip Stdio",
      description: "Roundtrip fixture.",
      descriptor: { transport: "stdio", command: process.execPath, args: [localFixturePath()], envKeys: ["ROUNDTRIP_TOKEN"] },
      credentialRequirements: [{ key: "roundtrip-token", required: true }],
      tools: [{
        slug: "fixture_echo",
        name: "roundtrip.fixture_echo",
        namespace: "roundtrip",
        description: "Echo through fixture.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {},
        executorBackend: "local-mcp"
      }]
    });
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);

    const install = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id,
      credentialRefs: { "roundtrip-token": "vault://supabase/mcp/roundtrip" }
    });
    expect(install.resource?.status).toBe("installed");

    const binding = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "fixture_echo",
      allowedSurfaces: ["codex", "mcp"]
    });
    expect(binding.resource?.readiness.status).toBe("ready");
    expect(binding.resource?.tool.status).toBe("active");
    expect(binding.resource?.mcpConnection?.transport).toBe("stdio");
    expect(binding.resource?.mcpConnection?.credentialRef).toBeUndefined();
    expect(JSON.parse(binding.resource!.mcpConnection!.endpoint!)).toMatchObject({
      command: process.execPath,
      args: [localFixturePath()],
      credentialEnv: { ROUNDTRIP_TOKEN: "vault://supabase/mcp/roundtrip" }
    });

    const activation = store.activateSessionExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      bindingId: binding.resource!.binding.id
    });
    expect(activation.resource?.readiness.status).toBe("ready");
    expect(store.snapshot().sessionExtensionActivations.some((item) => item.id === activation.resource?.activation.id)).toBe(true);
  });

  it("maps streamable HTTP MCP header credentials by requirement key instead of first ref", () => {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "mcp-streamable-http",
      slug: "roundtrip-http",
      displayName: "Roundtrip HTTP",
      description: "Roundtrip streamable HTTP fixture.",
      descriptor: {
        transport: "streamable-http",
        url: "https://mcp.example.test/mcp",
        headerKeys: ["Authorization", "X-Api-Key"],
        timeoutMs: 8000
      },
      credentialRequirements: [
        { key: "authorization", required: true },
        { key: "x-api-key", required: true }
      ],
      tools: [{
        slug: "remote_search",
        name: "roundtrip.remote_search",
        namespace: "roundtrip",
        description: "Search through a remote MCP server.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {},
        executorBackend: "local-mcp"
      }]
    });
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);

    const missing = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id,
      credentialRefs: { authorization: "vault://supabase/mcp/http-auth" }
    });
    expect(missing.resource?.status).toBe("installed");
    expect(checkExtensionReadiness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      installId: missing.resource!.id
    })).toMatchObject({
      status: "needs_credentials",
      missingCredentialRefs: ["x-api-key"]
    });

    const install = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id,
      credentialRefs: {
        "x-api-key": "vault://supabase/mcp/http-api-key",
        authorization: "vault://supabase/mcp/http-auth"
      }
    });
    const binding = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "remote_search"
    });

    expect(binding.resource?.readiness.status).toBe("ready");
    expect(binding.resource?.mcpConnection?.transport).toBe("http");
    expect(binding.resource?.mcpConnection?.credentialRef).toBeUndefined();
    expect(JSON.parse(binding.resource!.mcpConnection!.endpoint!)).toMatchObject({
      url: "https://mcp.example.test/mcp",
      headerKeys: ["Authorization", "X-Api-Key"],
      credentialHeaders: {
        Authorization: "vault://supabase/mcp/http-auth",
        "X-Api-Key": "vault://supabase/mcp/http-api-key"
      },
      timeoutMs: 8000
    });
  });

  it("keeps an existing project tool binding active on an idempotent re-bind", () => {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "rebind-ready",
      displayName: "Rebind Ready",
      description: "Healthy re-bind fixture.",
      tools: [{
        slug: "read",
        name: "rebind_ready.read",
        namespace: "rebind_ready",
        description: "Read fixture.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {}
      }]
    });
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);
    const install = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id
    });

    const first = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "read"
    });
    expect(first.resource?.readiness.status).toBe("ready");
    expect(first.resource?.binding.status).toBe("active");
    expect(first.resource?.tool.status).toBe("active");

    const second = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "read"
    });
    expect(second.resource?.readiness.status).toBe("ready");
    expect(second.resource?.binding.status).toBe("active");
    expect(second.resource?.tool.status).toBe("active");
  });

  it("preserves existing project tool binding metadata on re-bind", () => {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "rebind-metadata",
      displayName: "Rebind Metadata",
      description: "Metadata preservation fixture.",
      tools: [{
        slug: "read",
        name: "rebind_metadata.read",
        namespace: "rebind_metadata",
        description: "Read fixture.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {}
      }]
    });
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);
    const install = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id
    });

    const first = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "read",
      metadata: { label: "prod", costCenter: "A" }
    });
    expect(first.resource?.binding.metadata).toMatchObject({ label: "prod", costCenter: "A" });

    const second = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "read"
    });
    expect(second.resource?.binding.id).toBe(first.resource?.binding.id);
    expect(second.resource?.binding.metadata).toMatchObject({ label: "prod", costCenter: "A" });
  });

  it("lists extension readiness without rescanning installs, catalog, and tools per binding", () => {
    const dataset = createDemoDataset();
    const catalogs = [];
    const catalogIds = new Set<string>();
    for (let installIndex = 0; installIndex < 4; installIndex += 1) {
      const catalog = createExtensionCatalogEntry({
        workspaceId: "ws_demo",
        sourceType: "native",
        slug: `readiness-scale-${installIndex}`,
        displayName: `Readiness Scale ${installIndex}`,
        description: "Readiness scale fixture.",
        tools: Array.from({ length: 4 }, (_, toolIndex) => ({
          slug: `read_${toolIndex}`,
          name: `readiness_scale_${installIndex}.read_${toolIndex}`,
          namespace: `readiness_scale_${installIndex}`,
          description: "Read fixture.",
          riskLevel: "read" as const,
          requiresApproval: false,
          inputSchema: {}
        }))
      });
      dataset.extensionCatalog.push(catalog);
      catalogs.push(catalog);
      catalogIds.add(catalog.id);
    }
    const store = new InMemoryHubStore(dataset);
    for (const catalog of catalogs) {
      const install = store.installExtension({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        catalogEntryId: catalog.id
      });
      for (const tool of catalog.tools) {
        store.bindExtensionToolToProject({
          dataset: store.snapshot(),
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          installId: install.resource!.id,
          toolSlug: tool.slug
        });
      }
    }

    const findSpy = vi.spyOn(Array.prototype, "find");
    const readiness = listExtensionReadiness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      checkedAt: "2026-05-25T00:00:00.000Z"
    });
    const findCalls = findSpy.mock.calls.length;
    findSpy.mockRestore();

    expect(readiness.filter((item) => typeof item.catalogEntryId === "string" && catalogIds.has(item.catalogEntryId))).toHaveLength(16);
    expect(findCalls).toBeLessThanOrEqual(8);
  });

  it("blocks session activation when the project binding belongs to another project", () => {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "project-isolated",
      displayName: "Project Isolated",
      description: "Project-scoped activation fixture.",
      tools: [{
        slug: "read",
        name: "project_isolated.read",
        namespace: "project_isolated",
        description: "Project-bound read fixture.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {}
      }]
    });
    dataset.extensionCatalog.push(catalog);
    const store = new InMemoryHubStore(dataset);

    const install = store.installExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      catalogEntryId: catalog.id
    });
    const binding = store.bindExtensionToolToProject({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      installId: install.resource!.id,
      toolSlug: "read",
      allowedSurfaces: ["codex"]
    });

    const activation = store.activateSessionExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      bindingId: binding.resource!.binding.id
    });

    expect(activation.decision).toBe("block");
    expect(activation.reason).toMatch(/belongs to a different project/);
    expect(store.snapshot().sessionExtensionActivations.some((item) => item.bindingId === binding.resource!.binding.id)).toBe(false);
  });

  it("degrades stale project bindings and blocks activation when their tool row is missing", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const binding = store.snapshot().projectToolBindings.find((item) => item.id === "ext_binding_native_diagnostics");
    expect(binding).toBeDefined();
    store.snapshot().tools = store.snapshot().tools.filter((item) => item.id !== binding!.toolId);

    const readiness = checkExtensionReadiness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      installId: binding!.installId,
      bindingId: binding!.id,
      checkedAt: "2026-05-25T00:00:00.000Z"
    });
    expect(readiness).toMatchObject({
      status: "degraded",
      reason: "Project tool binding references a missing project tool.",
      bindingId: binding!.id,
      toolId: binding!.toolId
    });

    const activation = store.activateSessionExtension({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton",
      bindingId: binding!.id
    });
    expect(activation.decision).toBe("block");
    expect(activation.reason).toMatch(/missing project tool/);
  });
});

describe("install by catalog slug — spelled the way the entry was created", () => {
  function storeWithEntry() {
    const dataset = createDemoDataset();
    const catalog = createExtensionCatalogEntry({
      workspaceId: "ws_demo",
      sourceType: "native",
      slug: "Acme Notes",
      displayName: "Acme Notes",
      description: "A catalog entry whose slug is derived from mixed-case text."
    });
    dataset.extensionCatalog.push(catalog);
    return { store: new InMemoryHubStore(dataset), catalog };
  }
  const install = (store: InMemoryHubStore, catalogEntryId: string) => store.installExtension({
    dataset: store.snapshot(),
    workspaceId: "ws_demo",
    actorId: "agent_codex",
    catalogEntryId
  });

  it("stores the slug in its normalised form", () => {
    expect(storeWithEntry().catalog.slug).toBe("acme-notes");
  });

  it("prefers an exact id over an earlier entry matching its normalized spelling", () => {
    const { store, catalog } = storeWithEntry();
    const shadow = createExtensionCatalogEntry({
      workspaceId: "ws_demo", sourceType: "native", slug: catalog.id,
      displayName: "ID-shaped slug", description: "A separate catalog row."
    });
    store.snapshot().extensionCatalog.unshift(shadow);
    expect(install(store, catalog.id).resource?.catalogEntryId).toBe(catalog.id);
  });

  it("does not let normalization shadow an exact reference", () => {
    const { store, catalog } = storeWithEntry();
    const exactId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    store.snapshot().extensionCatalog.find((entry) => entry.id === catalog.id)!.id = exactId;
    store.snapshot().extensionCatalog.unshift(createExtensionCatalogEntry({
      workspaceId: "ws_demo", sourceType: "native", slug: exactId,
      displayName: "Normalized ID slug", description: "A distinct entry with a lowercase slug."
    }));
    expect(install(store, exactId).resource?.catalogEntryId).toBe(exactId);
  });

  it("keeps normalized lookups within the caller workspace", () => {
    const { store, catalog } = storeWithEntry();
    store.snapshot().extensionCatalog.unshift({ ...catalog, id: "foreign_catalog", workspaceId: "ws_foreign" });
    expect(install(store, "Acme Notes").resource?.catalogEntryId).toBe(catalog.id);
  });

  it.each(["acme-notes", "Acme Notes", "  ACME-NOTES\n"])("installs the entry for %j", (ref) => {
    const { store, catalog } = storeWithEntry();
    expect(install(store, ref).resource?.catalogEntryId).toBe(catalog.id);
  });

  it("still refuses a reference that names no entry", () => {
    const { store } = storeWithEntry();
    for (const ref of ["acme-other", "  "]) {
      const result = install(store, ref);
      expect(result.decision).toBe("block");
      expect(result.reason).toMatch(/not found/);
    }
  });
});
