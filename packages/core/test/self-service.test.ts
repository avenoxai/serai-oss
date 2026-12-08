import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveActorAccess } from "../src/access.js";
import {
  addAgentSkill,
  agentSkillProposalEmbeddingText,
  enableConnector,
  registerMcpConnection,
  type SelfServiceResult,
  type SimilarSkillRead
} from "../src/self-service.js";
import { InMemoryHubStore } from "../src/store.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSkillLoadAttributionEvent
} from "../src/skill-attribution.js";
import {
  defaultSkillForgeEmbeddingProvider,
  evaluateFirstMintBackpressure,
  incrementSkillUsage,
  skillForgeEmbeddingMetadata
} from "../src/skill-forge.js";
import { approveSkillCandidate, createSkillCandidate, exportSkill, renderSkillMarkdown } from "../src/skills.js";
import { serializeLocalMcpStdioAllowlist } from "../src/mcp-config.js";
import type {
  HubActor,
  HubDataset,
  MemberStatus,
  SeatRole,
  SkillCandidate,
  UUID,
  WorkspaceMember
} from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const originalLocalMcpStdioAllowlist = process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;

afterEach(() => {
  vi.useRealTimers();
  if (originalLocalMcpStdioAllowlist === undefined) delete process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;
  else process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = originalLocalMcpStdioAllowlist;
});

function withSyntheticMember(
  dataset: HubDataset,
  options: {
    role: SeatRole;
    status?: MemberStatus;
    userId?: UUID;
    actorId?: UUID;
  }
): { actorId: UUID; userId: UUID } {
  const workspaceId = "ws_demo";
  const userId = options.userId ?? `user_synth_${options.role}_${Math.random().toString(36).slice(2, 8)}`;
  const actorId = options.actorId ?? `agent_synth_${options.role}_${Math.random().toString(36).slice(2, 8)}`;

  const member: WorkspaceMember = {
    id: `member_${actorId}`,
    workspaceId,
    userId,
    role: options.role,
    status: options.status ?? "active",
    invitedBy: "user_avenox",
    createdAt: "2026-05-17T12:00:00.000Z"
  };

  const actor: HubActor = {
    id: actorId,
    workspaceId,
    projectId: "proj_serai",
    ownerId: userId,
    surface: "cli",
    label: `Synthetic ${options.role}`,
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read"],
    displayName: `Synthetic ${options.role}`
  };

  dataset.members.push(member);
  dataset.actors.push(actor);
  return { actorId, userId };
}

function setSkillForgeModes(
  dataset: HubDataset,
  options: { activationMode?: "autonomous" | "manual-review"; autonomyMode?: "off" | "recommend" | "auto_bounded" }
): void {
  if (options.activationMode) {
    dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({
      ...profile,
      rules: { ...profile.rules, skillActivationMode: options.activationMode }
    }));
  }
  if (options.autonomyMode) {
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
    if (!workspace) throw new Error("missing demo workspace");
    workspace.settings = {
      ...(workspace.settings ?? {}),
      skillForge: {
        ...((workspace.settings?.skillForge && typeof workspace.settings.skillForge === "object" && !Array.isArray(workspace.settings.skillForge))
          ? workspace.settings.skillForge as Record<string, unknown>
          : {}),
        autonomyMode: options.autonomyMode
      }
    };
  }
}

// ============================================================================
// registerMcpConnection — requires admin
// ============================================================================

describe("registerMcpConnection — RBAC matrix", () => {
  const baseArgs = {
    workspaceId: "ws_demo",
    projectId: "proj_serai" as UUID | undefined,
    name: "Custom MCP",
    transport: "stdio" as const
  };

  it("owner (agent_codex) is allowed", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({ ...baseArgs, dataset, actorId: "agent_codex" });
    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
    expect(result.receipt.status).toBe("planned");
    expect(result.requiredPermission).toBe("admin");
  });

  it("viewer (agent_readonly) is blocked", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({ ...baseArgs, dataset, actorId: "agent_readonly" });
    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.receipt.status).toBe("blocked");
    expect(result.reason).toBe(
      "Registering MCP connections requires an admin-capable agent identity."
    );
  });

  it("editor is blocked (editor lacks admin permission)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "editor" });
    const result = registerMcpConnection({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.actorAccess.role).toBe("editor");
  });

  it("operator is blocked", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "operator" });
    const result = registerMcpConnection({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("block");
  });

  it("admin synthetic actor is allowed", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "admin" });
    const result = registerMcpConnection({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
    expect(result.receipt.status).toBe("planned");
  });

  it("unknown actorId is blocked with admin-required reason", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      ...baseArgs,
      dataset,
      actorId: "agent_ghost"
    });
    expect(result.decision).toBe("block");
    expect(result.actorAccess.role).toBeUndefined();
    expect(result.reason).toBe(
      "Registering MCP connections requires an admin-capable agent identity."
    );
  });
});

describe("registerMcpConnection — allow-path resource shape", () => {
  const baseArgs = {
    workspaceId: "ws_demo",
    name: "Custom MCP Gateway",
    transport: "stdio" as const
  };

  it.each([
    ["http", String.raw`http://localhost\evil/mcp`],
    ["sse", String.raw`https://github.com/path\suffix`],
    ["http", JSON.stringify({ transport: "streamable-http", url: String.raw`http://127.0.0.1\evil/mcp` })]
  ] as const)("blocks ambiguous %s endpoints before URL normalization", (transport, endpoint) => {
    const result = registerMcpConnection({
      ...baseArgs, dataset: createDemoDataset(), actorId: "agent_codex", transport, endpoint
    });
    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/must not contain backslashes/);
  });

  it("returns a McpConnection scoped to the project when projectId is provided", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      ...baseArgs,
      dataset,
      actorId: "agent_codex",
      projectId: "proj_serai"
    });
    expect(result.resource).toBeDefined();
    expect(result.resource!.workspaceId).toBe("ws_demo");
    expect(result.resource!.scope).toBe("project");
    expect(result.resource!.projectId).toBe("proj_serai");
  });

  it("returns a McpConnection scoped globally when projectId is omitted", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      ...baseArgs,
      dataset,
      actorId: "agent_codex"
    });
    expect(result.resource!.scope).toBe("global");
    expect(result.resource!.projectId).toBeUndefined();
  });

  it("derives ownerId from the resolving actor's owning user", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      ...baseArgs,
      dataset,
      actorId: "agent_codex"
    });
    // agent_codex.ownerId === user_avenox
    expect(result.resource!.ownerId).toBe("user_avenox");
  });

  it("auto-fills credentialRef with vault://pending/mcp/<slug> when not provided", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "My Custom Gateway",
      transport: "stdio"
    });
    // slugify("My Custom Gateway") === "my-custom-gateway"
    expect(result.resource!.credentialRef).toBe("vault://pending/mcp/my-custom-gateway");
  });

  it("passes through caller-supplied credentialRef when provided", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Vault-backed MCP",
      transport: "http",
      endpoint: "https://example.com/mcp",
      credentialRef: "vault://supabase/custom"
    });
    expect(result.resource!.credentialRef).toBe("vault://supabase/custom");
  });

  it("preserves an existing credentialRef when same-name registration omits it", () => {
    const dataset = createDemoDataset();
    const first = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Central MCP",
      transport: "http",
      endpoint: "https://example.com/mcp",
      credentialRef: "vault://supabase/mcp/private-central"
    });
    dataset.mcpConnections.push(first.resource!);

    const repeated = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Central MCP",
      transport: "http",
      endpoint: "https://example.com/mcp-v2"
    });
    expect(repeated.resource).toMatchObject({
      id: first.resource!.id,
      createdAt: first.resource!.createdAt,
      credentialRef: "vault://supabase/mcp/private-central"
    });

    const replaced = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Central MCP",
      transport: "http",
      endpoint: "https://example.com/mcp-v3",
      credentialRef: "vault://supabase/mcp/replacement-central"
    });
    expect(replaced.resource?.credentialRef).toBe("vault://supabase/mcp/replacement-central");
  });

  it("sets enabled=true, transport, endpoint, and a UUID id on the new connection", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Endpoint MCP",
      transport: "sse",
      endpoint: "https://example.com/sse"
    });
    expect(result.resource!.enabled).toBe(true);
    expect(result.resource!.transport).toBe("sse");
    expect(result.resource!.endpoint).toBe("https://example.com/sse");
    expect(result.resource!.id).toMatch(UUID_PATTERN);
    expect(typeof result.resource!.createdAt).toBe("string");
  });

  it("normalizes safe stdio descriptors without persisting raw env values", () => {
    process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = serializeLocalMcpStdioAllowlist([
      { command: "node", args: ["server.js"] }
    ]);
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Vaulted Stdio MCP",
      transport: "stdio",
      endpoint: JSON.stringify({
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        envKeys: ["LOCAL_MCP_TOKEN"]
      }),
      credentialRef: "vault://supabase/mcp/local"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource!.transport).toBe("stdio");
    expect(result.resource!.credentialRef).toBe("vault://supabase/mcp/local");
    expect(JSON.parse(result.resource!.endpoint ?? "{}")).toEqual({
      command: "node",
      args: ["server.js"],
      envKeys: ["LOCAL_MCP_TOKEN"]
    });
  });

  it("rejects stdio descriptors that persist raw env secrets", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Raw Env MCP",
      transport: "stdio",
      endpoint: JSON.stringify({
        transport: "stdio",
        command: "node",
        env: { API_TOKEN: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
      })
    });

    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/raw secret|raw env\/header values/i);
  });

  it("rejects HTTP descriptors that persist raw bearer headers", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Raw Header MCP",
      transport: "http",
      endpoint: JSON.stringify({
        transport: "streamable-http",
        url: "https://example.com/mcp",
        headers: { Authorization: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
      })
    });

    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/raw secret|raw env\/header values/i);
  });

  it("rejects non-vault credential refs", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Plain Credential MCP",
      transport: "http",
      endpoint: "https://example.com/mcp",
      credentialRef: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });

    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/credentialRef|raw secret/i);
  });
});

describe("registerMcpConnection — receipt shape", () => {
  it("excludes the dataset field from the receipt input payload", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Test",
      transport: "stdio"
    });
    // The receipt's underlying input is private, so we verify indirectly by
    // confirming the receipt was created and that there is no `dataset` key
    // anywhere on the receipt itself (which would only happen if the payload
    // had leaked into metadata or input mirroring fields).
    const flattened = JSON.stringify(result.receipt);
    expect(flattened).not.toContain('"dataset"');
  });

  it("receipt.actorId matches the input actorId on allow", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Test",
      transport: "stdio"
    });
    expect(result.receipt.actorId).toBe("agent_codex");
  });

  it("receipt.actorId matches the input actorId on block", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_readonly",
      name: "Test",
      transport: "stdio"
    });
    expect(result.receipt.actorId).toBe("agent_readonly");
    expect(result.receipt.status).toBe("blocked");
  });

  it("receipt.toolName is 'hub_register_mcp_connection'", () => {
    const dataset = createDemoDataset();
    const result = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Test",
      transport: "stdio"
    });
    expect(result.receipt.toolName).toBe("hub_register_mcp_connection");
  });

  it("receipt has outputHash only on allow (resource is present)", () => {
    const dataset = createDemoDataset();
    const allow = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Test",
      transport: "stdio"
    });
    const block = registerMcpConnection({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_readonly",
      name: "Test",
      transport: "stdio"
    });
    expect(allow.receipt.outputHash).toBeDefined();
    expect(block.receipt.outputHash).toBeUndefined();
  });
});

// ============================================================================
// enableConnector — requires admin
// ============================================================================

describe("enableConnector — RBAC matrix", () => {
  const baseArgs = {
    workspaceId: "ws_demo",
    provider: "composio" as const,
    appSlug: "github"
  };

  it("owner (agent_codex) is allowed", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({ ...baseArgs, dataset, actorId: "agent_codex" });
    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
    expect(result.receipt.status).toBe("planned");
  });

  it("viewer (agent_readonly) is blocked", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({ ...baseArgs, dataset, actorId: "agent_readonly" });
    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toBe(
      "Enabling connectors requires an admin-capable agent identity."
    );
  });

  it("editor is blocked (lacks admin permission)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "editor" });
    const result = enableConnector({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("block");
  });

  it("operator is blocked", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "operator" });
    const result = enableConnector({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("block");
  });

  it("admin synthetic actor is allowed", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "admin" });
    const result = enableConnector({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
  });
});

describe("enableConnector — allow-path resource shape", () => {
  it("produces an IntegrationConnection plus an array of importedTools", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["push-branch", "create-pr"]
    });
    expect(result.resource).toBeDefined();
    expect(result.resource!.integration).toBeDefined();
    expect(Array.isArray(result.resource!.importedTools)).toBe(true);
    expect(result.resource!.importedTools).toHaveLength(2);
  });

  it("produces one importedTool per provided toolSlug", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "linear",
      toolSlugs: ["create-issue", "update-issue", "search-issues"]
    });
    expect(result.resource!.importedTools).toHaveLength(3);
  });

  it("uses `${appSlug}.${normalized_slug}` for tool.name (lowercased, underscored)", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "apollo",
      toolSlugs: ["people-search"]
    });
    expect(result.resource!.importedTools[0]!.name).toBe("apollo.people_search");
  });

  it("uppercases and underscores providerToolSlug (people-search => PEOPLE_SEARCH)", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "apollo",
      toolSlugs: ["people-search"]
    });
    expect(result.resource!.importedTools[0]!.providerToolSlug).toBe("PEOPLE_SEARCH");
  });

  it("defaults riskLevel to 'write' for imported tools", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["push-branch"]
    });
    expect(result.resource!.importedTools[0]!.riskLevel).toBe("write");
  });

  it("honors a caller-supplied riskLevel override on imported tools", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "smartlead",
      toolSlugs: ["create-campaign"],
      riskLevel: "external"
    });
    expect(result.resource!.importedTools[0]!.riskLevel).toBe("external");
  });

  it("clamps caller-supplied riskLevel downgrades on imported tools", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["create-issue"],
      riskLevel: "read"
    });
    expect(result.resource!.importedTools[0]!.riskLevel).toBe("write");
  });

  it("returns importedTools=[] when toolSlugs is empty", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: []
    });
    expect(result.resource!.importedTools).toEqual([]);
  });

  it("returns importedTools=[] when toolSlugs is undefined", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github"
    });
    expect(result.resource!.importedTools).toEqual([]);
  });

  it("keeps manual connectors reference-only even when legacy tool slugs are supplied", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "manual",
      appSlug: "operator-runbook",
      toolSlugs: ["run-command"]
    });

    expect(result.decision).toBe("allow");
    expect(result.resource!.integration.provider).toBe("manual");
    expect(result.resource!.integration.metadata?.executableBoundary).toBe("reference-only");
    expect(result.resource!.importedTools).toEqual([]);
  });

  it("imports Composio catalog definitions with schema, version, and executor metadata", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolDefinitions: [{
        slug: "GITHUB_CREATE_ISSUE",
        toolkitSlug: "github",
        name: "Create issue",
        description: "Create a GitHub issue.",
        inputSchema: {
          owner: { type: "string" },
          repo: { type: "string" },
          title: { type: "string" }
        },
        outputSchema: { html_url: { type: "string" } },
        version: "20250909_00",
        scopes: ["repo"],
        riskLevel: "write"
      }]
    });

    const tool = result.resource!.importedTools[0]!;
    expect(tool).toMatchObject({
      provider: "composio",
      providerToolSlug: "GITHUB_CREATE_ISSUE",
      name: "github.create_issue",
      namespace: "github",
      executorBackend: "composio",
      riskLevel: "write",
      requiresApproval: true
    });
    expect(tool.inputSchema).toMatchObject({ owner: { type: "string" } });
    expect(tool.metadata?.composio).toMatchObject({
      toolkitSlug: "github",
      toolSlug: "GITHUB_CREATE_ISSUE",
      version: "20250909_00",
      outputSchema: { html_url: { type: "string" } },
      scopes: ["repo"]
    });
  });

  it("returns hosted auth link details without persisting link tokens into receipt payload metadata", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "gmail",
      authConfigId: "ac_gmail_test",
      authLink: {
        redirectUrl: "https://app.composio.dev/connect/link_secret_token",
        linkToken: "link_secret_token",
        connectedAccountId: "ca_pending",
        expiresAt: "2026-06-03T12:00:00.000Z"
      }
    });

    expect(result.resource!.integration.status).toBe("pending_auth");
    expect(result.resource!.integration.providerConnectionId).toBe("ca_pending");
    expect(result.resource!.integration.metadata).toMatchObject({
      authConfigId: "ac_gmail_test",
      authLinkExpiresAt: "2026-06-03T12:00:00.000Z",
      authLinkProvided: true
    });
    expect(result.resource!.authLink?.redirectUrl).toContain("link_secret_token");
    expect(JSON.stringify(result.receipt)).not.toContain("link_secret_token");
    expect(JSON.stringify(result.resource!.integration)).not.toContain("link_secret_token");
  });

  it("accepts vault connector credential refs without exposing them in the receipt", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      providerConnectionId: "ca_github_ready",
      credentialRef: "vault://supabase/composio/github"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource!.integration.status).toBe("connected");
    expect(result.resource!.integration.credentialRef).toBe("vault://supabase/composio/github");
    expect(JSON.stringify(result.receipt)).not.toContain("vault://supabase/composio/github");
  });

  it("rejects non-vault connector credential refs", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      providerConnectionId: "ca_github_bad",
      credentialRef: "https://example.com/token"
    });

    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/connector credentialRef must be a vault:\/\/ reference/i);
  });

  it("rejects raw connector credential refs without storing the secret in the receipt", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      providerConnectionId: "ca_github_secret",
      credentialRef: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
    });

    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/raw secret/i);
    const serialized = JSON.stringify(result.receipt);
    expect(serialized).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("marks every imported tool requiresApproval=true", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["push-branch", "create-pr"]
    });
    for (const tool of result.resource!.importedTools) {
      expect(tool.requiresApproval).toBe(true);
    }
  });

  it("stamps integration.metadata with enabledByAgent and executableBoundary", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github"
    });
    expect(result.resource!.integration.metadata).toBeDefined();
    expect(result.resource!.integration.metadata!.enabledByAgent).toBe("agent_codex");
    expect(result.resource!.integration.metadata!.executableBoundary).toBe(
      "selected-imports-only"
    );
  });

  it("scopes integration to project when projectId is provided", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["push-branch"]
    });
    expect(result.resource!.integration.scope).toBe("project");
    expect(result.resource!.integration.projectId).toBe("proj_serai");
    expect(result.resource!.importedTools[0]!.scope).toBe("project");
    expect(result.resource!.importedTools[0]!.projectId).toBe("proj_serai");
  });

  it("scopes integration globally when projectId is omitted", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["push-branch"]
    });
    expect(result.resource!.integration.scope).toBe("global");
    expect(result.resource!.integration.projectId).toBeUndefined();
    expect(result.resource!.importedTools[0]!.scope).toBe("global");
  });
});

describe("enableConnector — receipt shape", () => {
  it("uses toolName 'hub_enable_connector' and riskLevel 'write'", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github"
    });
    expect(result.receipt.toolName).toBe("hub_enable_connector");
    expect(result.receipt.riskLevel).toBe("write");
  });

  it("excludes the dataset from the receipt payload", () => {
    const dataset = createDemoDataset();
    const result = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github"
    });
    expect(JSON.stringify(result.receipt)).not.toContain('"dataset"');
  });

  it("propagates actorId onto the receipt for both allow and block paths", () => {
    const dataset = createDemoDataset();
    const allow = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      provider: "composio",
      appSlug: "github"
    });
    const block = enableConnector({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_readonly",
      provider: "composio",
      appSlug: "github"
    });
    expect(allow.receipt.actorId).toBe("agent_codex");
    expect(block.receipt.actorId).toBe("agent_readonly");
  });
});

// ============================================================================
// addAgentSkill — requires write (NOT admin)
// ============================================================================

describe("addAgentSkill — RBAC matrix", () => {
  const baseArgs = {
    workspaceId: "ws_demo",
    name: "demo skill",
    description: "A reusable workflow",
    triggerReason: "Observed repeat pattern across sessions."
  };

  it("owner (agent_codex) is allowed", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({ ...baseArgs, dataset, actorId: "agent_codex" });
    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
    expect(result.receipt.status).toBe("planned");
    expect(result.requiredPermission).toBe("write");
  });

  it("editor is allowed (write permission only requires editor)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "editor" });
    const result = addAgentSkill({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
  });

  it("admin is allowed (admin > editor implies write)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "admin" });
    const result = addAgentSkill({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("allow");
  });

  it("operator is blocked (operator < editor so no write)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "operator" });
    const result = addAgentSkill({ ...baseArgs, dataset, actorId });
    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toBe(
      "Adding skills requires an editor-capable agent identity."
    );
  });

  it("viewer (agent_readonly) is blocked", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      ...baseArgs,
      dataset,
      actorId: "agent_readonly"
    });
    expect(result.decision).toBe("block");
    expect(result.receipt.status).toBe("blocked");
  });

  it("unknown actorId is blocked", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      ...baseArgs,
      dataset,
      actorId: "agent_does_not_exist"
    });
    expect(result.decision).toBe("block");
    expect(result.actorAccess.role).toBeUndefined();
  });
});

describe("addAgentSkill — allow-path SkillCandidate shape", () => {
  it("returns a project-scoped SkillCandidate when projectId is provided", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "scoped skill",
      description: "Test",
      triggerReason: "Repeat pattern"
    });
    expect(result.resource!.scope).toBe("project");
    expect(result.resource!.projectId).toBe("proj_serai");
  });

  it("returns a global-scoped SkillCandidate when projectId is omitted", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "global skill",
      description: "Test",
      triggerReason: "Repeat pattern"
    });
    expect(result.resource!.scope).toBe("global");
    expect(result.resource!.projectId).toBeUndefined();
  });

  it("derives canonical keys from scope and slugged skill identity", () => {
    const factoryProject = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Release Verification!",
      description: "Test",
      triggerReason: "Repeat pattern"
    });
    const factoryGlobal = createSkillCandidate({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "Release Verification!",
      description: "Test",
      triggerReason: "Repeat pattern"
    });
    const result = addAgentSkill({
      dataset: createDemoDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Release Verification!",
      description: "Test",
      triggerReason: "Repeat pattern"
    });

    expect(factoryProject.canonicalKey).toBe("ws_demo:proj_serai:release-verification");
    expect(factoryGlobal.canonicalKey).toBe("ws_demo:global:release-verification");
    expect(result.resource?.canonicalKey).toBe(factoryProject.canonicalKey);
  });

  it("merges caller evidence with addedByPermissionedAgent=true marker", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "evidenced skill",
      description: "Test",
      triggerReason: "Repeat pattern",
      evidence: { observedTools: ["hub.get_context"], runs: 5 }
    });
    expect(result.resource!.evidence).toMatchObject({
      observedTools: ["hub.get_context"],
      runs: 5,
      addedByPermissionedAgent: true
    });
  });

  it("sets addedByPermissionedAgent=true even when no evidence was passed", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "no-evidence skill",
      description: "Test",
      triggerReason: "Repeat pattern"
    });
    expect(result.resource!.evidence.addedByPermissionedAgent).toBe(true);
  });

  it("passes through sourceReceiptIds when provided", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "linked skill",
      description: "Test",
      triggerReason: "Pattern",
      sourceReceiptIds: ["receipt_context", "receipt_approval"]
    });
    expect(result.resource!.sourceReceiptIds).toEqual([
      "receipt_context",
      "receipt_approval"
    ]);
  });

  it("defaults sourceReceiptIds to [] when omitted", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "skill without receipts",
      description: "Test",
      triggerReason: "Pattern"
    });
    expect(result.resource!.sourceReceiptIds).toEqual([]);
  });

  it("propagates name, description, triggerReason, and actorId onto the candidate", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "propagation skill",
      description: "demo description",
      triggerReason: "demo trigger"
    });
    expect(result.resource!.name).toBe("propagation skill");
    expect(result.resource!.description).toBe("demo description");
    expect(result.resource!.triggerReason).toBe("demo trigger");
    expect(result.resource!.actorId).toBe("agent_codex");
  });

  it("emits a UUID id on the candidate", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "uuid skill",
      description: "Test",
      triggerReason: "Pattern"
    });
    expect(result.resource!.id).toMatch(UUID_PATTERN);
  });

  it("blocks permissioned direct proposals when validateSkillPackage detects a secret", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "secret skill",
      description: "contains sk-FAKE_TEST_TOKEN_XXXXXXXXXXXXXXXXXXX",
      triggerReason: "Pattern"
    });

    expect(result.decision).toBe("block");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/validation failed/i);
    expect(result.receipt.status).toBe("blocked");
  });

  it("returns must_read_similar with the existing body when a near-duplicate is proposed", () => {
    const dataset = createDemoDataset();
    const query = "deploy verification loop Verify deploys before claiming done Repeated deploy verification workflow.";
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "existing deploy verification",
      description: "Existing deploy verification flow.",
      triggerReason: "Repeated deploy verification.",
      status: "active",
      draftContent: "# Existing Deploy Verification\n\nRead this before forking.",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    dataset.skills.push(existing);

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "deploy verification loop",
      description: "Verify deploys before claiming done",
      triggerReason: "Repeated deploy verification workflow."
    });

    expect(result.decision).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
    expect(result.similar?.[0]).toMatchObject({
      skillId: existing.id,
      thresholdBand: "duplicate",
      body: "# Existing Deploy Verification\n\nRead this before forking."
    });
    expect(result.choices?.create_new).toMatch(/acknowledgedSimilarSkillIds/);
    expect(result.receipt.status).toBe("planned");
  });

  it("uses prepared semantic vectors for the forced-read duplicate check", () => {
    const dataset = createDemoDataset();
    const metadata = skillForgeEmbeddingMetadata({
      provider: "gemini",
      model: "google/gemini-embedding-2",
      inputVersion: "gemini-embedding-2-task-prefix-v1",
      dims: 3
    });
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "release certification protocol",
      description: "Checks release health before public rollout.",
      triggerReason: "Use before publishing a release.",
      status: "active",
      draftContent: "# Release Certification\n\nVerify rollout health.",
      embedding: [0.99, 0.01, 0],
      embeddingMetadata: metadata
    });
    dataset.skills = [existing];

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "ship-safe audit run",
      description: "A final confidence pass before release promotion.",
      triggerReason: "Use when promoting a release.",
      preparedQueryEmbedding: { vector: [1, 0, 0], metadata },
      preparedSkillEmbeddings: new Map([[existing.id, { vector: [0.99, 0.01, 0], metadata }]])
    });

    expect(agentSkillProposalEmbeddingText({
      name: "ship-safe audit run",
      description: "A final confidence pass before release promotion.",
      triggerReason: "Use when promoting a release."
    })).toContain("ship-safe audit run");
    expect(result.decision).toBe("must_read_similar");
    expect(result.similar?.[0]).toMatchObject({
      skillId: existing.id,
      thresholdBand: "duplicate",
      body: "# Release Certification\n\nVerify rollout health."
    });
  });

  it("allows an acknowledged create-new fork and records duplicateOf once the actor has read evidence", () => {
    const dataset = createDemoDataset();
    const query = "deploy verification loop Verify deploys before claiming done Repeated deploy verification workflow.";
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "existing deploy verification",
      description: "Existing deploy verification flow.",
      triggerReason: "Repeated deploy verification.",
      status: "active",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    dataset.skills.push(existing);
    // D5 forced-read gate: the acknowledgment flag alone is no longer enough — the actor must
    // have demonstrably READ the similar skill (a hub_get_skill / hub skill-get view marker).
    incrementSkillUsage({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: [existing.id],
      counter: "view",
      viewEvidence: { actorId: "agent_codex" }
    });

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "deploy verification loop",
      description: "Verify deploys before claiming done",
      triggerReason: "Repeated deploy verification workflow.",
      acknowledgedSimilarSkillIds: [existing.id],
      dedupDecision: "create-new"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBe(existing.id);
    expect(result.resource?.evidence.dedup).toMatchObject({
      skillId: existing.id,
      dedupDecision: "create-new"
    });
  });

  it("does not create a candidate when the acknowledged dedup decision is update-existing", () => {
    const dataset = createDemoDataset();
    const query = "deploy verification loop Verify deploys before claiming done Repeated deploy verification workflow.";
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "existing deploy verification",
      description: "Existing deploy verification flow.",
      triggerReason: "Repeated deploy verification.",
      status: "active",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    dataset.skills.push(existing);

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "deploy verification loop",
      description: "Verify deploys before claiming done",
      triggerReason: "Repeated deploy verification workflow.",
      acknowledgedSimilarSkillIds: [existing.id],
      dedupDecision: "update-existing"
    });

    expect(result.decision).toBe("redirect_update");
    expect(result.resource).toBeUndefined();
    expect(result.similar?.[0]?.skillId).toBe(existing.id);
    expect(result.receipt.status).toBe("planned");
  });

  it("does not create a candidate when the acknowledged dedup decision is abandon", () => {
    const dataset = createDemoDataset();
    const query = "deploy verification loop Verify deploys before claiming done Repeated deploy verification workflow.";
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "existing deploy verification",
      description: "Existing deploy verification flow.",
      triggerReason: "Repeated deploy verification.",
      status: "active",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    dataset.skills.push(existing);

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "deploy verification loop",
      description: "Verify deploys before claiming done",
      triggerReason: "Repeated deploy verification workflow.",
      acknowledgedSimilarSkillIds: [existing.id],
      dedupDecision: "abandon"
    });

    expect(result.decision).toBe("abandon");
    expect(result.status).toBe("abandoned");
    expect(result.resource).toBeUndefined();
  });

  it("requires an explicit dedupDecision after acknowledging a similar skill", () => {
    const dataset = createDemoDataset();
    const query = "deploy verification loop Verify deploys before claiming done Repeated deploy verification workflow.";
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "existing deploy verification",
      description: "Existing deploy verification flow.",
      triggerReason: "Repeated deploy verification.",
      status: "active",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    dataset.skills.push(existing);

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "deploy verification loop",
      description: "Verify deploys before claiming done",
      triggerReason: "Repeated deploy verification workflow.",
      acknowledgedSimilarSkillIds: [existing.id]
    });

    expect(result.decision).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/no dedupDecision/i);
  });

  it("blocks unknown dedup decisions from untyped callers", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "some skill",
      description: "Some description.",
      triggerReason: "Some trigger.",
      dedupDecision: "fork-anyway" as never
    });

    expect(result.decision).toBe("block");
    expect(result.reason).toMatch(/create-new, update-existing, abandon/);
    expect(result.receipt.status).toBe("blocked");
  });

  it("mints directly when no similarity reaches the merge-candidate floor", () => {
    const dataset = createDemoDataset();
    const metadata = skillForgeEmbeddingMetadata({
      provider: "gemini",
      model: "google/gemini-embedding-2",
      inputVersion: "gemini-embedding-2-task-prefix-v1",
      dims: 3
    });
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "zqx revenue audit",
      description: "Preserve a niche workflow with unrelated vocabulary.",
      triggerReason: "Repeated zqx revenue review.",
      preparedQueryEmbedding: { vector: [0, 1, 0], metadata }
    });

    expect(result.decision).toBe("allow");
    expect(result.resource).toBeDefined();
    expect(result.status).toBe("created");
    expect(result.resource?.embeddingMetadata).toEqual(metadata);
  });

  it("blocks autonomous first-mint variants when the scoped trigger neighborhood is saturated", () => {
    const dataset = createDemoDataset();
    const metadata = skillForgeEmbeddingMetadata({
      provider: "gemini",
      model: "google/gemini-embedding-2",
      inputVersion: "gemini-embedding-2-task-prefix-v1",
      dims: 2
    });
    dataset.skills.push(
      createSkillCandidate({
        id: "skill_autonomous_trigger_cap_a",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "Revenue closeout receipts",
        description: "Stage revenue closeout receipt steps.",
        triggerReason: "Repeated revenue closeout verification.",
        status: "candidate",
        draftContent: "# Revenue closeout receipts\n\nExisting staged variant."
      }),
      createSkillCandidate({
        id: "skill_autonomous_trigger_cap_b",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "Revenue closeout audit",
        description: "Audit revenue closeout receipts.",
        triggerReason: "Repeated revenue closeout verification.",
        status: "candidate",
        draftContent: "# Revenue closeout audit\n\nExisting staged variant."
      })
    );

    const background = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Revenue closeout verifier",
      description: "Verify revenue closeout receipts.",
      triggerReason: "Repeated revenue closeout verification.",
      origin: "gardener",
      preparedQueryEmbedding: { vector: [1, 0], metadata },
      preparedSkillEmbeddings: new Map([
        ["skill_autonomous_trigger_cap_a", { vector: [0, 1], metadata }],
        ["skill_autonomous_trigger_cap_b", { vector: [0, 1], metadata }]
      ])
    });

    expect(background.decision).toBe("block");
    expect(background.reason).toMatch(/trigger neighborhood/i);
    expect(background.receipt.status).toBe("blocked");

    const ordinary = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Revenue closeout verifier",
      description: "Verify revenue closeout receipts.",
      triggerReason: "Repeated revenue closeout verification.",
      preparedQueryEmbedding: { vector: [1, 0], metadata },
      preparedSkillEmbeddings: new Map([
        ["skill_autonomous_trigger_cap_a", { vector: [0, 1], metadata }],
        ["skill_autonomous_trigger_cap_b", { vector: [0, 1], metadata }]
      ])
    });

    expect(ordinary.decision).toBe("allow");
    expect(ordinary.status).toBe("created");
  });
});

describe("addAgentSkill — D5 forced-read gate", () => {
  const query = "deploy verification loop Verify deploys before claiming done Repeated deploy verification workflow.";

  function withExisting(): { dataset: HubDataset; existingId: UUID } {
    const dataset = createDemoDataset();
    const existing = createSkillCandidate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "existing deploy verification",
      description: "Existing deploy verification flow.",
      triggerReason: "Repeated deploy verification.",
      status: "active",
      draftContent: "# Existing Deploy Verification\n\nRead before forking.",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    dataset.skills.push(existing);
    return { dataset, existingId: existing.id };
  }

  function recordRead(dataset: HubDataset, skillId: UUID, actorId: string, options: { sessionId?: string; now?: string } = {}): void {
    incrementSkillUsage({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: [skillId],
      counter: "view",
      viewEvidence: { actorId, sessionId: options.sessionId },
      now: options.now
    });
  }

  const proposal = {
    workspaceId: "ws_demo" as UUID,
    projectId: "proj_serai" as UUID,
    actorId: "agent_codex" as UUID,
    name: "deploy verification loop",
    description: "Verify deploys before claiming done",
    triggerReason: "Repeated deploy verification workflow.",
    acknowledgedSimilarSkillIds: ["placeholder"],
    dedupDecision: "create-new" as const
  };

  it("rejects an acknowledged create-new fork with no read evidence, naming the skill to read", () => {
    const { dataset, existingId } = withExisting();
    const result = addAgentSkill({ ...proposal, dataset, acknowledgedSimilarSkillIds: [existingId] });

    expect(result.decision).toBe("must_read_similar");
    expect(result.status).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
    expect(result.reason).toMatch(/read/i);
    expect(result.reason).toContain(existingId);
    expect(result.reason).toContain("existing deploy verification");
    expect(result.choices?.create_new).toContain("hub_get_skill");
    expect(result.receipt.status).toBe("planned");
  });

  it("mints the fork after the actor records a read marker (read-then-retry)", () => {
    const { dataset, existingId } = withExisting();
    recordRead(dataset, existingId, "agent_codex");
    const result = addAgentSkill({ ...proposal, dataset, acknowledgedSimilarSkillIds: [existingId] });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBe(existingId);
  });

  it("stores read-backed fork proof and appends a neutral attribution event carrying it", () => {
    const { dataset, existingId } = withExisting();
    recordRead(dataset, existingId, "agent_codex", { sessionId: "sess_dedup_proof", now: "2026-07-05T09:00:00.000Z" });
    const store = new InMemoryHubStore(dataset, { clone: false });
    const result = store.addAgentSkill({
      ...proposal,
      dataset: store.snapshot(),
      acknowledgedSimilarSkillIds: [existingId],
      sessionId: "sess_dedup_proof",
      now: "2026-07-05T10:00:00.000Z"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBe(existingId);
    const proof = result.resource?.evidence.dedupDispositionProof as Record<string, unknown> | undefined;
    expect(proof).toMatchObject({
      disposition: "create-new-fork",
      targetSkillId: existingId,
      targetCanonicalKey: "ws_demo:proj_serai:existing-deploy-verification",
      candidateCanonicalKey: "ws_demo:proj_serai:deploy-verification-loop",
      thresholdBand: "duplicate",
      acknowledgedSimilarSkillIds: [existingId],
      dedupDecision: "create-new",
      readEvidenceRequired: true,
      readEvidenceSatisfied: true,
      source: "addAgentSkill"
    });
    expect(typeof proof?.similarity).toBe("number");

    const event = store.snapshot().skillAttributionEvents.find((item) => item.skillId === result.resource?.id);
    expect(event).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: result.resource?.id,
      eventKind: "attribution",
      evidenceClass: "environment_receipt",
      sourceKind: "manual",
      polarity: "neutral",
      confidence: 1,
      receiptIds: [result.receipt.id],
      sessionId: "sess_dedup_proof",
      occurredAt: "2026-07-05T10:00:00.000Z",
      metadata: { dedupDispositionProof: proof }
    });
    expect(event?.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.attributionEvents).toEqual([event]);
  });

  it("counts a same-session read even when the recency window has elapsed", () => {
    const { dataset, existingId } = withExisting();
    // Read stamped a year before the fork, but in the SAME session — session reads never expire.
    recordRead(dataset, existingId, "agent_codex", { sessionId: "sess_1", now: "2025-01-01T00:00:00.000Z" });
    const result = addAgentSkill({
      ...proposal,
      dataset,
      acknowledgedSimilarSkillIds: [existingId],
      sessionId: "sess_1",
      now: "2026-07-05T00:00:00.000Z"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBe(existingId);
  });

  it("rejects when only a DIFFERENT actor has read the skill", () => {
    const { dataset, existingId } = withExisting();
    recordRead(dataset, existingId, "agent_readonly");
    const result = addAgentSkill({ ...proposal, dataset, acknowledgedSimilarSkillIds: [existingId] });

    expect(result.decision).toBe("must_read_similar");
    expect(result.resource).toBeUndefined();
  });

  it("respects the recency-window boundary under fake timers (fresh allows, stale rejects)", () => {
    try {
      vi.useFakeTimers();
      // Fresh: read 1h ago, well inside the 24h default window.
      const fresh = withExisting();
      vi.setSystemTime(new Date("2026-07-05T09:00:00.000Z"));
      recordRead(fresh.dataset, fresh.existingId, "agent_codex");
      vi.setSystemTime(new Date("2026-07-05T10:00:00.000Z"));
      const allowed = addAgentSkill({ ...proposal, dataset: fresh.dataset, acknowledgedSimilarSkillIds: [fresh.existingId] });
      expect(allowed.decision).toBe("allow");

      // Stale: read 25h ago, just past the 24h window.
      const stale = withExisting();
      vi.setSystemTime(new Date("2026-07-04T09:00:00.000Z"));
      recordRead(stale.dataset, stale.existingId, "agent_codex");
      vi.setSystemTime(new Date("2026-07-05T10:00:00.000Z"));
      const rejected = addAgentSkill({ ...proposal, dataset: stale.dataset, acknowledgedSimilarSkillIds: [stale.existingId] });
      expect(rejected.decision).toBe("must_read_similar");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves band=new create-new unaffected (no match mints without read evidence)", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "a totally unrelated zzz widget procedure",
      description: "Something with no similar existing skill at all.",
      triggerReason: "Unique novel workflow with no neighbor.",
      dedupDecision: "create-new"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBeUndefined();
  });

  it("leaves acknowledged update-existing unaffected by the read gate", () => {
    const { dataset, existingId } = withExisting();
    const result = addAgentSkill({
      ...proposal,
      dataset,
      acknowledgedSimilarSkillIds: [existingId],
      dedupDecision: "update-existing"
    });

    expect(result.decision).toBe("redirect_update");
    expect(result.resource).toBeUndefined();
  });

  it("preserves human explicit-request latitude (mints on ack alone, no read required)", () => {
    const { dataset, existingId } = withExisting();
    const result = addAgentSkill({
      ...proposal,
      dataset,
      acknowledgedSimilarSkillIds: [existingId],
      explicitHumanRequest: true
    });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBe(existingId);
  });

  it("exempts imported-origin bulk forks from the read-evidence requirement", () => {
    const { dataset, existingId } = withExisting();
    const result = addAgentSkill({
      ...proposal,
      dataset,
      acknowledgedSimilarSkillIds: [existingId],
      origin: "imported"
    });

    expect(result.decision).toBe("allow");
    expect(result.resource?.duplicateOf).toBe(existingId);
  });
});

describe("addAgentSkill — P1.R2 first-class draftContent", () => {
  const authoredBody = "# Ship a connector\n\n## Procedure\n1. Scope the binding.\n2. Route through the hub.\n";

  it("keeps first-class draftContent staged by default", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "connector skill",
      description: "Wire a governed connector",
      triggerReason: "Repeated connector setup",
      draftContent: authoredBody
    });
    expect(result.status).toBe("created");
    expect(result.resource!.status).toBe("candidate");
    expect(result.resource!.draftContent).toBe(authoredBody);
    expect(result.resource!.draftManifest?.lifecycleStage).toBeUndefined();
    expect(result.resource!.evidence.activationPolicy).toMatchObject({ mode: "manual-review" });
    expect(result.resource!.evidence.autonomousPromotionGate).toMatchObject({ allowed: false, mode: "off" });
    expect(approveSkillCandidate(result.resource!, { now: "2026-06-21T12:00:00.000Z" }).updated.status).toBe("active");
  });

  it("exports the authored body verbatim (governed == loadable)", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "connector skill",
      description: "Wire a governed connector",
      triggerReason: "Repeated connector setup",
      draftContent: authoredBody
    });
    expect(exportSkill(result.resource!).markdown).toBe(authoredBody);
  });

  it("keeps authored skills as candidates when the owner selects manual review", () => {
    const dataset = createDemoDataset();
    dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({
      ...profile,
      rules: { ...profile.rules, skillActivationMode: "manual-review" as const }
    }));
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      name: "manual connector skill",
      description: "Wire a governed connector",
      triggerReason: "Repeated connector setup",
      draftContent: authoredBody
    });
    expect(result.status).toBe("created");
    expect(result.resource!.status).toBe("candidate");
    expect(result.reason).toMatch(/manual review/i);
    expect(result.resource!.evidence.activationPolicy).toMatchObject({ mode: "manual-review" });
  });

  it("keeps authored skills staged when legacy autonomous activation lacks bounded outcome evidence", () => {
    const dataset = createDemoDataset();
    dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({
      ...profile,
      rules: { ...profile.rules, skillActivationMode: "autonomous" as const }
    }));
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      name: "bounded connector skill",
      description: "Wire a governed connector",
      triggerReason: "Repeated connector setup",
      draftContent: authoredBody
    });
    expect(result.status).toBe("created");
    expect(result.resource!.status).toBe("candidate");
    expect(result.reason).toMatch(/disabled/i);
    expect(result.resource!.evidence.activationPolicy).toMatchObject({ mode: "autonomous" });
    expect(result.resource!.evidence.autonomousPromotionGate).toMatchObject({ allowed: false, mode: "off" });
  });

  it.each(["same", "changed"] as const)("requires the %s proposed body to match bounded source outcome evidence", (revision) => {
    const dataset = createDemoDataset();
    setSkillForgeModes(dataset, { activationMode: "autonomous", autonomyMode: "auto_bounded" });
    const source = createSkillCandidate({
      id: "skill_gardener_source",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "source gardener workflow",
      description: "Prior gardener skill with outcome evidence.",
      triggerReason: "Existing private lane validated this workflow.",
      status: "active",
      origin: "gardener",
      draftContent: authoredBody
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T12:00:30.000Z"));
    const alphaReceipt = createReceipt({
      id: "receipt_alpha",
      workspaceId: source.workspaceId,
      projectId: source.projectId,
      actorId: source.actorId ?? "agent_codex",
      sessionId: "session_alpha",
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { skillId: source.id, sessionId: "session_alpha", runId: "run_alpha" },
      completedAt: "2026-06-21T12:01:00.000Z"
    });
    vi.setSystemTime(new Date("2026-06-21T12:01:45.000Z"));
    const betaReceipt = createReceipt({
      id: "receipt_beta",
      workspaceId: source.workspaceId,
      projectId: source.projectId,
      actorId: source.actorId ?? "agent_codex",
      sessionId: "session_beta",
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { skillId: source.id, sessionId: "session_beta", runId: "run_beta" },
      completedAt: "2026-06-21T12:02:00.000Z"
    });
    vi.useRealTimers();
    dataset.skills.push(source);
    dataset.receipts.push(alphaReceipt, betaReceipt);
    // The promotion projection joins each positive outcome's runId against real runs
    // now (evidence model v2) — succeeded rows are part of "bounded evidence passes".
    for (const [runId, sessionId] of [["run_alpha", "session_alpha"], ["run_beta", "session_beta"]] as const) {
      dataset.runs.push({
        id: runId,
        workspaceId: source.workspaceId,
        projectId: source.projectId,
        scope: "project",
        sessionId,
        actorId: source.actorId ?? "agent_codex",
        surface: "codex",
        status: "succeeded",
        title: `Run ${runId}`,
        safeSummary: {},
        lastSequence: 1,
        startedAt: "2026-06-21T11:59:00.000Z",
        updatedAt: "2026-06-21T12:02:00.000Z"
      });
    }
    const alphaLoad = createSkillLoadAttributionEvent({
      skill: source,
      sourceKind: "skill_read",
      actorId: source.actorId,
      sessionId: "session_alpha",
      runId: "run_alpha",
      occurredAt: "2026-06-21T12:00:00.000Z"
    });
    dataset.skillAttributionEvents.push(alphaLoad);
    const alphaApplication = createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill: source,
      actorId: source.actorId ?? "agent_codex",
      sessionId: "session_alpha",
      receiptId: alphaReceipt.id,
      runId: "run_alpha",
      intent: "Apply the source gardener workflow"
    }).applicationEvent;
    const betaLoad = createSkillLoadAttributionEvent({
      skill: source,
      sourceKind: "skill_read",
      actorId: source.actorId,
      sessionId: "session_beta",
      runId: "run_beta",
      occurredAt: "2026-06-21T12:01:30.000Z"
    });
    dataset.skillAttributionEvents.push(betaLoad);
    const betaApplication = createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill: source,
      actorId: source.actorId ?? "agent_codex",
      sessionId: "session_beta",
      receiptId: betaReceipt.id,
      runId: "run_beta",
      intent: "Apply the source gardener workflow"
    }).applicationEvent;
    dataset.skillAttributionEvents.push(
      alphaApplication,
      createReceiptUpgradedSkillOutcomeAttributionEvent({
        skill: source,
        outcome: "helped",
        receipt: alphaReceipt,
        sessionId: "session_alpha",
        runId: "run_alpha",
        occurredAt: "2026-06-21T12:01:00.000Z"
      }),
      betaApplication,
      createReceiptUpgradedSkillOutcomeAttributionEvent({
        skill: source,
        outcome: "helped",
        receipt: betaReceipt,
        sessionId: "session_beta",
        runId: "run_beta",
        occurredAt: "2026-06-21T12:02:00.000Z"
      })
    );

    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      name: "bounded gardener skill",
      description: "Promote only when source usage outcomes meet the bounded gate.",
      triggerReason: "A gardener lane validated this private procedure.",
      origin: "gardener",
      draftContent: revision === "same" ? authoredBody : authoredBody + "\nNew unverified step.\n",
      promotionSourceSkillIds: [source.id]
    });

    if (revision === "changed") {
      expect(result.status).toBe("created");
      expect(result.resource!.status).toBe("candidate");
      expect(result.resource!.evidence.autonomousPromotionGate).toMatchObject({ allowed: false, evidence: { helped: 0, distinctPositiveSessions: 0 } });
      return;
    }
    expect(result.status).toBe("activated");
    expect(result.resource!.status).toBe("active");
    expect(result.resource!.evidence.autonomousPromotionGate).toMatchObject({
      allowed: true,
      mode: "auto_bounded",
      evidence: {
        helped: 2,
        distinctPositiveSessions: 2,
        hasSucceededRunAttribution: true
      }
    });
  });

  it("still accepts the legacy evidence.draftContent back-door", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "legacy body skill",
      description: "Wire a governed connector",
      triggerReason: "Repeated connector setup",
      evidence: { draftContent: authoredBody }
    });
    expect(result.status).toBe("created");
    expect(result.resource!.status).toBe("candidate");
    expect(result.resource!.draftContent).toBe(authoredBody);
    expect(exportSkill(result.resource!).markdown).toBe(authoredBody);
  });

  it("falls back to generated boilerplate when no draftContent is provided (regression guard)", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "boilerplate skill",
      description: "Wire a governed connector",
      triggerReason: "Repeated connector setup"
    });
    expect(result.resource!.draftContent).toBeUndefined();
    const markdown = exportSkill(result.resource!).markdown;
    expect(markdown).toContain("# boilerplate skill");
    expect(markdown).not.toBe(authoredBody);
  });
});

describe("addAgentSkill — block-path receipt", () => {
  it("returns no resource and a blocked receipt for viewer", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_readonly",
      name: "denied skill",
      description: "Test",
      triggerReason: "Pattern"
    });
    expect(result.resource).toBeUndefined();
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.toolName).toBe("hub_add_skill");
    expect(result.receipt.outputHash).toBeUndefined();
  });

  it("emits actorAccess summary even on block", () => {
    const dataset = createDemoDataset();
    const result = addAgentSkill({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_readonly",
      name: "denied skill",
      description: "Test",
      triggerReason: "Pattern"
    });
    expect(result.actorAccess.role).toBe("viewer");
    expect(result.actorAccess.permissions).toEqual(["read"]);
  });
});

// ============================================================================
// addAgentSkill — decision envelope matrix
//
// Pins every terminal envelope addAgentSkill can return: decision, status, exact reason,
// requiredPermission, actorAccess, the similar[] read shape (keys, band, 4-decimal similarity
// rounding), choices, the forge action event, and the receipt (status, tool, risk, scope,
// inputHash over the payload with the dataset and prepared embeddings stripped, outputHash over
// the exact resource object). Written before the in-file decomposition of addAgentSkill so no
// branch can quietly drift while the code moves.
// ============================================================================

describe("addAgentSkill — decision envelope matrix", () => {
  const FIXED_NOW = "2026-07-05T10:00:00.000Z";
  const metadata = skillForgeEmbeddingMetadata({
    provider: "gemini",
    model: "google/gemini-embedding-2",
    inputVersion: "gemini-embedding-2-task-prefix-v1",
    dims: 2
  });
  const QUERY_VECTOR = [1, 0];
  // cos([1,0],[0.95,0.05]) = 0.998618… → 0.9986 (duplicate band, >= 0.92).
  const DUPLICATE_VECTOR = [0.95, 0.05];
  // cos([1,0],[2,1]) = 0.894427… → 0.8944 (merge-candidate band, 0.84 <= s < 0.92).
  const MERGE_VECTOR = [2, 1];
  // cos([1,0],[0,1]) = 0 → band "new", so there is no best match at all.
  const ORTHOGONAL_VECTOR = [0, 1];
  const DUPLICATE_SIMILARITY = 0.9986;
  const MERGE_SIMILARITY = 0.8944;

  // CLI `--json` and MCP tool output serialize these objects as-is, so key ORDER is part of the
  // frozen surface, not just key presence.
  const SIMILAR_KEYS = ["skillId", "name", "similarity", "thresholdBand", "body", "scope", "status"];
  const CHOICE_KEYS = ["create_new", "update", "abandon"];
  const ENVELOPE_KEYS: Record<Envelope["decision"], string[]> = {
    block: ["decision", "reason", "requiredPermission", "actorAccess", "receipt"],
    must_read_similar: ["decision", "status", "reason", "requiredPermission", "actorAccess", "similar", "choices", "receipt"],
    redirect_update: ["decision", "status", "reason", "requiredPermission", "actorAccess", "similar", "receipt"],
    abandon: ["decision", "status", "reason", "requiredPermission", "actorAccess", "similar", "receipt", "forgeActionEvent"],
    allow: ["decision", "status", "reason", "requiredPermission", "actorAccess", "resource", "forgeActionEvent", "receipt", "attributionEvents"]
  };
  const MUST_READ_REASON = "This resembles existing skill(s). Read them, then choose whether to create-new, update, or abandon.";
  const UPDATE_CHOICE = "Call hub_record_skill_contribution against the similar skillId with your changes.";
  const MANUAL_REVIEW_ALLOW_REASON = "Agent has write access and created a skill candidate; this scope requires manual review before activation.";
  const EXISTING_ID = "skill_envelope_existing";

  type AddAgentSkillInput = Parameters<typeof addAgentSkill>[0];
  type Payload = Omit<
    AddAgentSkillInput,
    "dataset" | "preparedQueryEmbedding" | "preparedSkillEmbeddings" | "preparedEmbeddingsLowConfidence"
  >;
  type Envelope = SelfServiceResult<SkillCandidate>;

  interface Arranged {
    dataset: HubDataset;
    payload: Payload;
    prepared?: Pick<AddAgentSkillInput, "preparedQueryEmbedding" | "preparedSkillEmbeddings">;
    expected: {
      decision: Envelope["decision"];
      status: Envelope["status"];
      reason: string;
      similar?: SimilarSkillRead[];
      choices?: Envelope["choices"];
      receiptStatus: "planned" | "blocked";
      /** The exact object hashed into receipt.outputHash; undefined means no outputHash. */
      receiptResource: (result: Envelope) => unknown;
      mint?: {
        duplicateOf?: UUID;
        attributionEventCount: number;
        /** dedupDispositionProof.disposition; undefined when there was no best match at all. */
        disposition?: "no-fork" | "create-new-fork";
        targetSkillId?: UUID;
      };
      forgeAction?: { actionKind: "abandon" | "create"; targetSkillId?: UUID; sourceSkillIds: UUID[]; reason: string };
    };
  }

  const basePayload = {
    workspaceId: "ws_demo" as UUID,
    projectId: "proj_serai" as UUID,
    actorId: "agent_codex" as UUID,
    name: "release gate audit",
    description: "Audit the release gate before promotion.",
    triggerReason: "Repeated release gate audits."
  };

  function withExisting(vector: number[], options: { name?: string } = {}) {
    const dataset = createDemoDataset();
    const existing = createSkillCandidate({
      id: EXISTING_ID,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: options.name ?? "existing release gate review",
      description: "Existing release gate review flow.",
      triggerReason: "Repeated release gate review.",
      status: "active",
      draftContent: "# Existing Release Gate Review\n\nRead this before forking."
    });
    dataset.skills.push(existing);
    return {
      dataset,
      existing,
      prepared: {
        preparedQueryEmbedding: { vector: QUERY_VECTOR, metadata },
        preparedSkillEmbeddings: new Map([[existing.id, { vector, metadata }]])
      }
    };
  }

  function similarOf(skill: SkillCandidate, similarity: number, thresholdBand: SimilarSkillRead["thresholdBand"]): SimilarSkillRead[] {
    return [{
      skillId: skill.id,
      name: skill.name,
      similarity,
      thresholdBand,
      body: renderSkillMarkdown(skill),
      scope: skill.scope,
      status: skill.status
    }];
  }

  const cases: Array<[label: string, arrange: () => Arranged]> = [
    ["blocked-permission", () => ({
      dataset: createDemoDataset(),
      payload: { ...basePayload, actorId: "agent_readonly" },
      expected: {
        decision: "block",
        status: undefined,
        reason: "Adding skills requires an editor-capable agent identity.",
        receiptStatus: "blocked",
        receiptResource: () => undefined
      }
    })],
    ["blocked-validation", () => ({
      dataset: createDemoDataset(),
      payload: { ...basePayload, name: "release gate audit ".repeat(5).trim() },
      expected: {
        decision: "block",
        status: undefined,
        reason: "Skill package validation failed: Skill name exceeds 64 characters after normalization.",
        receiptStatus: "blocked",
        receiptResource: () => undefined
      }
    })],
    ["invalid dedupDecision (refused before the similar-skill read, even with an unacknowledged duplicate)", () => {
      const { dataset, prepared } = withExisting(DUPLICATE_VECTOR);
      return {
        dataset,
        prepared,
        payload: { ...basePayload, dedupDecision: "fork-anyway" as never },
        expected: {
          decision: "block",
          status: undefined,
          reason: "Skill dedup decision must be one of: create-new, update-existing, abandon.",
          receiptStatus: "blocked",
          receiptResource: () => undefined
        }
      };
    }],
    ["must_read_similar (unacknowledged, duplicate band)", () => {
      const { dataset, existing, prepared } = withExisting(DUPLICATE_VECTOR);
      const similar = similarOf(existing, DUPLICATE_SIMILARITY, "duplicate");
      return {
        dataset,
        prepared,
        payload: { ...basePayload },
        expected: {
          decision: "must_read_similar",
          status: "must_read_similar",
          reason: MUST_READ_REASON,
          similar,
          choices: {
            create_new: "Re-call with acknowledgedSimilarSkillIds and dedupDecision=create-new.",
            update: UPDATE_CHOICE,
            abandon: "Do nothing, or dismiss the recommendation with a reason."
          },
          receiptStatus: "planned",
          receiptResource: () => ({ status: "must_read_similar", similar })
        }
      };
    }],
    ["must_read_similar (acknowledged a different skill, merge-candidate band)", () => {
      const { dataset, existing, prepared } = withExisting(MERGE_VECTOR);
      const similar = similarOf(existing, MERGE_SIMILARITY, "merge-candidate");
      return {
        dataset,
        prepared,
        payload: { ...basePayload, acknowledgedSimilarSkillIds: ["skill_some_other_id"], dedupDecision: "create-new" },
        expected: {
          decision: "must_read_similar",
          status: "must_read_similar",
          reason: MUST_READ_REASON,
          similar,
          choices: {
            create_new: "Re-call with acknowledgedSimilarSkillIds and dedupDecision=create-new.",
            update: UPDATE_CHOICE,
            abandon: "Do nothing, or dismiss the recommendation with a reason."
          },
          receiptStatus: "planned",
          receiptResource: () => ({ status: "must_read_similar", similar })
        }
      };
    }],
    ["redirect_update (acknowledged + update-existing)", () => {
      const { dataset, existing, prepared } = withExisting(DUPLICATE_VECTOR);
      const similar = similarOf(existing, DUPLICATE_SIMILARITY, "duplicate");
      return {
        dataset,
        prepared,
        payload: { ...basePayload, acknowledgedSimilarSkillIds: [existing.id], dedupDecision: "update-existing" },
        expected: {
          decision: "redirect_update",
          status: "redirect_update",
          reason: "Similar skill was acknowledged; update the existing skill via hub_record_skill_contribution instead of creating a duplicate candidate.",
          similar,
          receiptStatus: "planned",
          receiptResource: () => ({ status: "redirect_update", targetSkillId: existing.id, similar })
        }
      };
    }],
    ["abandon (acknowledged + abandon)", () => {
      const { dataset, existing, prepared } = withExisting(MERGE_VECTOR);
      const similar = similarOf(existing, MERGE_SIMILARITY, "merge-candidate");
      const reason = "Similar skill was acknowledged; new skill creation was abandoned.";
      return {
        dataset,
        prepared,
        payload: { ...basePayload, acknowledgedSimilarSkillIds: [existing.id], dedupDecision: "abandon", sessionId: "sess_envelope" },
        expected: {
          decision: "abandon",
          status: "abandoned",
          reason,
          similar,
          receiptStatus: "planned",
          receiptResource: () => ({ status: "abandoned", targetSkillId: existing.id, similar }),
          forgeAction: { actionKind: "abandon", targetSkillId: existing.id, sourceSkillIds: [], reason }
        }
      };
    }],
    ["acknowledged without dedupDecision", () => {
      const { dataset, existing, prepared } = withExisting(DUPLICATE_VECTOR);
      const similar = similarOf(existing, DUPLICATE_SIMILARITY, "duplicate");
      return {
        dataset,
        prepared,
        payload: { ...basePayload, acknowledgedSimilarSkillIds: [existing.id] },
        expected: {
          decision: "must_read_similar",
          status: "must_read_similar",
          reason: "Similar skill was acknowledged, but no dedupDecision was provided. Choose create-new, update-existing, or abandon.",
          similar,
          choices: {
            create_new: "Re-call with dedupDecision=create-new to intentionally fork.",
            update: UPDATE_CHOICE,
            abandon: "Re-call with dedupDecision=abandon or stop without writing."
          },
          receiptStatus: "planned",
          receiptResource: () => ({ status: "must_read_similar", similar })
        }
      };
    }],
    ["D5 forced-read refusal (acknowledged create-new without read evidence)", () => {
      const { dataset, existing, prepared } = withExisting(DUPLICATE_VECTOR);
      const similar = similarOf(existing, DUPLICATE_SIMILARITY, "duplicate");
      return {
        dataset,
        prepared,
        payload: { ...basePayload, acknowledgedSimilarSkillIds: [existing.id], dedupDecision: "create-new" },
        expected: {
          decision: "must_read_similar",
          status: "must_read_similar",
          reason: `Refusing to fork a near-duplicate of "existing release gate review" (${EXISTING_ID}) without read evidence. Read that skill first via hub_get_skill / hub skill-get, then re-call with dedupDecision=create-new to fork, or choose update-existing.`,
          similar,
          choices: {
            create_new: `Read skill ${EXISTING_ID} via hub_get_skill (or hub skill-get --skillId ${EXISTING_ID}) this session, then re-call with acknowledgedSimilarSkillIds and dedupDecision=create-new.`,
            update: UPDATE_CHOICE,
            abandon: "Re-call with dedupDecision=abandon or stop without writing."
          },
          receiptStatus: "planned",
          receiptResource: () => ({ status: "must_read_similar", readEvidenceRequired: true, similarSkillId: existing.id, similar })
        }
      };
    }],
    ["activeSlugGuard (active same-slug skill below the similarity floor)", () => {
      const { dataset, existing, prepared } = withExisting(ORTHOGONAL_VECTOR, { name: basePayload.name });
      const similar = similarOf(existing, 1, "duplicate");
      return {
        dataset,
        prepared,
        payload: { ...basePayload },
        expected: {
          decision: "must_read_similar",
          status: "must_read_similar",
          reason: "An active skill with this slug already exists. Read it and update the existing skill instead of inserting another active-slug candidate.",
          similar,
          choices: {
            create_new: "Unavailable while an active same-slug skill exists.",
            update: "Call hub_record_skill_contribution against the existing skillId with your changes.",
            abandon: "Do nothing, or dismiss the recommendation with a reason."
          },
          receiptStatus: "planned",
          receiptResource: () => ({ status: "must_read_similar", similar, activeSlugGuard: true })
        }
      };
    }],
    ["first_mint_backpressure (autonomous origin, saturated trigger neighborhood)", () => {
      const dataset = createDemoDataset();
      for (const [id, name] of [["skill_envelope_cap_a", "Release gate audit receipts"], ["skill_envelope_cap_b", "Release gate audit closeout"]] as const) {
        dataset.skills.push(createSkillCandidate({
          id,
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          name,
          description: "Stage release gate audit steps.",
          triggerReason: "Repeated release gate audits.",
          status: "candidate",
          draftContent: `# ${name}\n\nExisting staged variant.`
        }));
      }
      const firstMintBackpressure = evaluateFirstMintBackpressure({
        dataset,
        workspaceId: basePayload.workspaceId,
        projectId: basePayload.projectId,
        name: basePayload.name,
        description: basePayload.description,
        triggerReason: basePayload.triggerReason
      });
      // Demo fixtures may add more staged neighbours; pin the two this case seeds, not the total.
      expect(firstMintBackpressure.blocked).toBe(true);
      expect(firstMintBackpressure.candidateIds).toEqual(expect.arrayContaining(["skill_envelope_cap_a", "skill_envelope_cap_b"]));
      return {
        dataset,
        payload: { ...basePayload, origin: "gardener" },
        prepared: {
          preparedQueryEmbedding: { vector: QUERY_VECTOR, metadata },
          preparedSkillEmbeddings: new Map([
            ["skill_envelope_cap_a", { vector: ORTHOGONAL_VECTOR, metadata }],
            ["skill_envelope_cap_b", { vector: ORTHOGONAL_VECTOR, metadata }]
          ])
        },
        expected: {
          decision: "block",
          status: undefined,
          reason: `First-mint trigger neighborhood already has ${firstMintBackpressure.candidateCount} staged candidate(s); review or merge before minting another variant.`,
          receiptStatus: "blocked",
          receiptResource: () => ({ status: "first_mint_backpressure", firstMintBackpressure })
        }
      };
    }],
    ["allow / created (empty catalog, manual-review scope)", () => {
      const dataset = createDemoDataset();
      dataset.skills = [];
      return {
        dataset,
        payload: { ...basePayload, sessionId: "sess_envelope" },
        prepared: { preparedQueryEmbedding: { vector: QUERY_VECTOR, metadata } },
        expected: {
          decision: "allow",
          status: "created",
          reason: MANUAL_REVIEW_ALLOW_REASON,
          receiptStatus: "planned",
          receiptResource: (result) => result.resource,
          mint: { attributionEventCount: 0 },
          forgeAction: { actionKind: "create", sourceSkillIds: [], reason: "Created an authored skill candidate from the Forge decision." }
        }
      };
    }],
    ["allow / created (lexical-only best match below the floor records a no-fork proof)", () => {
      const { dataset, existing, prepared } = withExisting(ORTHOGONAL_VECTOR, { name: "release gate audit checklist" });
      dataset.skills = [{ ...existing, status: "candidate" }];
      return {
        dataset,
        prepared,
        payload: { ...basePayload },
        expected: {
          decision: "allow",
          status: "created",
          reason: MANUAL_REVIEW_ALLOW_REASON,
          receiptStatus: "planned",
          receiptResource: (result) => result.resource,
          mint: { attributionEventCount: 1, disposition: "no-fork", targetSkillId: existing.id },
          forgeAction: { actionKind: "create", sourceSkillIds: [], reason: "Created an authored skill candidate from the Forge decision." }
        }
      };
    }],
    ["allow / created (autonomous scope, promotion gate closed)", () => {
      const dataset = createDemoDataset();
      dataset.skills = [];
      setSkillForgeModes(dataset, { activationMode: "autonomous" });
      return {
        dataset,
        payload: { ...basePayload, draftContent: "# Release Gate Audit\n\nAudit the gate.\n" },
        prepared: { preparedQueryEmbedding: { vector: QUERY_VECTOR, metadata } },
        expected: {
          decision: "allow",
          status: "created",
          reason: "Agent has write access and created a skill candidate; Autonomous skill promotion is disabled for this workspace.",
          receiptStatus: "planned",
          receiptResource: (result) => result.resource,
          mint: { attributionEventCount: 0 },
          forgeAction: { actionKind: "create", sourceSkillIds: [], reason: "Created an authored skill candidate from the Forge decision." }
        }
      };
    }],
    ["allow / created (acknowledged create-new fork with read evidence)", () => {
      const { dataset, existing, prepared } = withExisting(DUPLICATE_VECTOR);
      incrementSkillUsage({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        skillIds: [existing.id],
        counter: "view",
        viewEvidence: { actorId: "agent_codex", sessionId: "sess_envelope" }
      });
      return {
        dataset,
        prepared,
        payload: { ...basePayload, acknowledgedSimilarSkillIds: [existing.id], dedupDecision: "create-new", sessionId: "sess_envelope" },
        expected: {
          decision: "allow",
          status: "created",
          reason: MANUAL_REVIEW_ALLOW_REASON,
          receiptStatus: "planned",
          receiptResource: (result) => result.resource,
          mint: { duplicateOf: existing.id, attributionEventCount: 1, disposition: "create-new-fork", targetSkillId: existing.id },
          forgeAction: { actionKind: "create", sourceSkillIds: [existing.id], reason: "Created an authored skill candidate from the Forge decision." }
        }
      };
    }]
  ];

  it("uses fixture vectors whose raw similarity needs the 4-decimal rounding", () => {
    const duplicateRaw = 0.95 / Math.hypot(0.95, 0.05);
    const mergeRaw = 2 / Math.hypot(2, 1);
    expect(Number(duplicateRaw.toFixed(4))).toBe(DUPLICATE_SIMILARITY);
    expect(Number(mergeRaw.toFixed(4))).toBe(MERGE_SIMILARITY);
    expect(duplicateRaw).not.toBe(DUPLICATE_SIMILARITY);
    expect(mergeRaw).not.toBe(MERGE_SIMILARITY);
  });

  it.each(cases)("%s", (_label, arrange) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FIXED_NOW));
    const { dataset, payload, prepared, expected } = arrange();
    const expectedActorAccess = resolveActorAccess(dataset, payload.workspaceId, payload.actorId);
    const result = addAgentSkill({ dataset, ...payload, ...prepared });

    expect(result.decision).toBe(expected.decision);
    expect(result.status).toBe(expected.status);
    expect(result.reason).toBe(expected.reason);
    expect(result.requiredPermission).toBe("write");
    expect(result.actorAccess).toEqual(expectedActorAccess);
    expect(Object.keys(result)).toEqual(ENVELOPE_KEYS[expected.decision]);

    if (expected.similar) {
      expect(result.similar).toEqual(expected.similar);
      for (const item of result.similar ?? []) {
        expect(Object.keys(item)).toEqual(SIMILAR_KEYS);
        expect(item.similarity).toBe(Number(item.similarity.toFixed(4)));
      }
    } else {
      expect(result.similar).toBeUndefined();
    }
    if (expected.choices) {
      expect(result.choices).toEqual(expected.choices);
      expect(Object.keys(result.choices ?? {})).toEqual(CHOICE_KEYS);
    } else {
      expect(result.choices).toBeUndefined();
    }

    expect(result.receipt).toMatchObject({
      workspaceId: payload.workspaceId,
      projectId: payload.projectId,
      actorId: payload.actorId,
      toolName: "hub_add_skill",
      riskLevel: "write",
      status: expected.receiptStatus
    });
    expect(result.receipt.inputHash).toBe(sha256(payload));
    const receiptResource = expected.receiptResource(result);
    expect(result.receipt.outputHash).toBe(receiptResource === undefined ? undefined : sha256(receiptResource));

    if (expected.mint) {
      expect(result.resource).toBeDefined();
      expect(result.resource?.duplicateOf).toBe(expected.mint.duplicateOf);
      expect(result.attributionEvents).toHaveLength(expected.mint.attributionEventCount);
      for (const event of result.attributionEvents ?? []) {
        expect(event.receiptIds).toEqual([result.receipt.id]);
        expect(event.skillId).toBe(result.resource?.id);
      }
      const proof = result.resource?.evidence.dedupDispositionProof as { disposition?: string; targetSkillId?: string } | undefined;
      expect(proof?.disposition).toBe(expected.mint.disposition);
      expect(proof?.targetSkillId).toBe(expected.mint.targetSkillId);
    } else {
      expect(result.resource).toBeUndefined();
      expect(result.attributionEvents).toBeUndefined();
    }

    if (expected.forgeAction) {
      expect(result.forgeActionEvent).toMatchObject({
        actionKind: expected.forgeAction.actionKind,
        receiptId: result.receipt.id,
        sourceSkillIds: expected.forgeAction.sourceSkillIds,
        reason: expected.forgeAction.reason,
        actorId: payload.actorId,
        sessionId: payload.sessionId
      });
      expect(result.forgeActionEvent?.targetSkillId).toBe(expected.forgeAction.targetSkillId);
      expect(result.forgeActionEvent?.candidateId).toBe(result.resource?.id);
    } else {
      expect(result.forgeActionEvent).toBeUndefined();
    }
  });
});
