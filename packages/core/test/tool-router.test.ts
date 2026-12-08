import "../src/scheduler-runners.js";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createApprovalPlan,
  expiredApprovalCandidatesFromDataset,
  sweepExpiredApprovalsOnStore,
  validateApprovalForTool
} from "../src/approvals.js";
import { knobNumber } from "../src/tuning/index.js";
import { coerceReceiptUsageReport, createReceipt, sha256 } from "../src/receipt.js";
import { computeGovernanceRoi } from "../src/roi.js";
import { encryptPayload, resolveActiveKey } from "../src/encryption.js";
import { DEFAULT_CODEX_FLEET_MODEL } from "../src/fleet-lanes.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildHubErrorEnvelope } from "../src/error-envelope.js";
import { classifyHubFailure, hubFailureProjection } from "../src/public-failure.js";
import { openAgentHandoff, loadAgentHandoff } from "../src/handoff.js";
import { serializeLocalMcpStdioAllowlist } from "../src/mcp-config.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { authoredBundleRecord, authoredRuleRecord } from "../src/policy-authoring.js";
import { InMemoryHubStore } from "../src/store.js";
import { isTransientInfrastructureError } from "../src/store/transient-retry.js";
import { composioToolToCatalogEntry, type ComposioAdapter } from "../src/composio.js";
import { buildContextBundle, listToolsForContext, resolveToolBindingReadiness } from "../src/context.js";
import { generateProxyToolSpecs } from "../src/proxy-tools.js";
import {
  deriveExecutorBackendStatuses,
  invokeToolThroughHub,
  isManagedSandboxBackend,
  notImplementedBackends,
  resolveExecutorBackend,
  toolExecutorBackends
} from "../src/tool-router.js";
import { receiptForInvocation } from "../src/tool-router/recovery.js";
import { ReceiptDurabilityUnconfirmedError } from "../src/tool-router/idempotency.js";
import * as toolRouterBarrel from "../src/tool-router.js";
import { handleSharingRuns } from "../src/tool-executors/native-handlers/sharing-runs.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";
import type { ApprovalRequest, HubActor, HubDataset, McpConnection, ToolCatalogEntry, ToolInvocationAttemptRecord, WorkflowLiveItem } from "../src/types.js";

function baseInvocation() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_router"
  };
}

describe("host-only connector invocation", () => {
  it("explains the native host route instead of suggesting catalog registration", async () => {
    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(createDemoDataset()),
      ...baseInvocation(),
      toolName: "mcp__codex_apps__sites_search_sites",
      toolInput: { query: "site" }
    });
    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("use_host_connector");
    expect(result.reason).toMatch(/native host permission flow/);
    expect(result.receipt.status).toBe("blocked");
  });
  it("does not suggest native bypass for publish calls or for non-Codex surfaces", async () => {
    for (const [surface, toolName] of [
      ["codex", "mcp__codex_apps__sites_publish_site"],
      ["claude-code", "mcp__codex_apps__sites_search_sites"]
    ] as const) {
      const result = await invokeToolThroughHub({
        store: new InMemoryHubStore(createDemoDataset()),
        ...baseInvocation(), surface, toolName, toolInput: {}
      });
      expect(result.decision).toBe("blocked");
      expect(result.requiredAction).toBe("capability_gap");
      expect(result.reason).not.toMatch(/Call it through the native host permission flow/);
    }
  });
});

function governedMemoryAddProposal(dataset: HubDataset, subject: string, content: string) {
  const evidence = dataset.receipts.find((receipt) =>
    receipt.workspaceId === "ws_demo" &&
    receipt.projectId === "proj_serai" &&
    receipt.actorId === "agent_codex" &&
    receipt.status === "executed"
  );
  if (!evidence) throw new Error("missing executed project receipt for governed memory fixture");
  return {
    operation: "ADD" as const,
    candidate: {
      namespace: "session",
      subject,
      content,
      source: "agent" as const,
      confidence: 0.9,
      audience: { audience: "seat-private" as const, seatOwnerId: "user_avenox" }
    },
    priors: [],
    sourceReceiptIds: [evidence.id],
    rationale: `Accept the authenticated test observation for ${subject}.`
  };
}

function approveGenerated(store: InMemoryHubStore, approval: ApprovalRequest | undefined, reason: string): string {
  if (!approval) throw new Error("missing generated approval request");
  store.decideApproval({
    ...baseInvocation(),
    approvalId: approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason,
    ownerOverride: true
  });
  return approval.id;
}

function sandboxTool(): ToolCatalogEntry {
  return {
    id: "tool_sandbox_exec",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "sandbox.run_migration",
    namespace: "sandbox",
    description: "Destructive code-execution tool routed through a managed sandbox.",
    riskLevel: "destructive",
    requiresApproval: true,
    executorBackend: "cloudflare-sandbox",
    inputSchema: { migration: "string?", job: "string?" }
  };
}

const testNow = "2026-05-17T12:00:00.000Z";

describe("invocation receipt surface attribution", () => {
  it.each([
    ["a conflicting provider surface", "mcp"],
    ["a null provider surface", null],
    ["an empty provider surface", ""]
  ])("keeps the invocation surface authoritative over %s", (_label, providerSurface) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receipt = receiptForInvocation({
      store,
      ...baseInvocation(),
      toolName: "composio.read",
      toolInput: { id: "surface-authority" }
    }, "read", "executed", { ok: true }, { surface: providerSurface });

    expect(receipt.metadata?.surface).toBe("codex");
  });
});

describe("authored policy live overlay — governed invoke", () => {
  function installBundle(dataset: HubDataset, effect: "permit" | "forbid", status: "draft" | "active" = "active") {
    const bundle = authoredBundleRecord({
      id: `bundle_router_${effect}`,
      workspaceId: "ws_demo",
      bundleKey: `router-${effect}`,
      status
    });
    const rule = authoredRuleRecord({
      id: `rule_router_${effect}`,
      workspaceId: "ws_demo",
      bundleId: bundle.id,
      ruleKey: `authored.router.${effect}`,
      effect,
      resourceKind: "Tool",
      actionFamily: "*",
      cedarPolicy: `${effect}(principal, action, resource);`
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(rule);
    return { bundle, rule };
  }

  it("flips an otherwise executed call to blocked only while the authored bundle is active", async () => {
    const dataset = createDemoDataset();
    const { bundle, rule } = installBundle(dataset, "forbid", "draft");
    const store = new InMemoryHubStore(dataset);

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "authored live flip" }
    });
    expect(executed.decision).toBe("executed");

    store.setPolicyBundleStatus({ workspaceId: "ws_demo", bundleId: bundle.id, status: "active" });
    const blocked = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "authored live flip" }
    });
    expect(blocked.decision).toBe("blocked");
    expect(blocked.receipt.metadata?.authoredRuleIds).toEqual([rule.ruleKey]);
  });

  it("never lets a permit-only authored bundle relax a baseline owner-elevation block", async () => {
    const dataset = createDemoDataset();
    const { rule } = installBundle(dataset, "permit");
    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      ...baseInvocation(),
      toolName: "hub.create_project",
      toolInput: { name: "Must Stay Blocked" }
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.authoredRuleIds).toEqual([rule.ruleKey]);
  });

  it("never lets a permit-only authored bundle relax a baseline approval gate", async () => {
    const dataset = createDemoDataset();
    const { rule } = installBundle(dataset, "permit");
    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      ...baseInvocation(),
      toolName: "github.push_branch",
      toolInput: { branch: "main" }
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.receipt.metadata?.authoredRuleIds).toEqual([rule.ruleKey]);
  });

  it("carries authored rule provenance on a needs-approval receipt", async () => {
    const dataset = createDemoDataset();
    const bundle = authoredBundleRecord({
      id: "bundle_router_approval",
      workspaceId: "ws_demo",
      bundleKey: "router-approval"
    });
    const rule = authoredRuleRecord({
      id: "rule_router_approval",
      workspaceId: "ws_demo",
      bundleId: bundle.id,
      ruleKey: "authored.router.require_approval",
      effect: "permit",
      resourceKind: "Tool",
      actionFamily: "execute",
      cedarPolicy: 'permit(principal, action == Vegrun::Action::"execute", resource);'
    });
    dataset.policyBundles.push(bundle);
    dataset.policyRules.push(rule);

    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "authored approval provenance" }
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.receipt.metadata?.authoredRuleIds).toEqual([rule.ruleKey]);
  });
});

function privateReadTool(): ToolCatalogEntry {
  return {
    id: "tool_private_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    providerToolSlug: "PRIVATE_READ",
    name: "private.read",
    namespace: "private",
    description: "Private read tool that should be invisible to non-seat viewers.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {}
  };
}

function disabledReadTool(): ToolCatalogEntry {
  return {
    id: "tool_disabled_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "disabled.read",
    namespace: "disabled",
    description: "Disabled read tool.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {},
    status: "disabled"
  };
}

class AttemptConstrainedWarRoomStore extends InMemoryHubStore {
  private readonly attemptIds = new Set<string>();

  appendToolInvocationAttempt(attempt: ToolInvocationAttemptRecord): ToolInvocationAttemptRecord {
    this.attemptIds.add(attempt.id);
    return attempt;
  }

  override appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem {
    if (item.toolInvocationAttemptId && !this.attemptIds.has(item.toolInvocationAttemptId)) {
      throw new Error(`missing tool invocation attempt ${item.toolInvocationAttemptId}`);
    }
    return super.appendWorkflowLiveItem(item);
  }
}

function unimplementedNativeTool(): ToolCatalogEntry {
  return {
    id: "tool_unimplemented_native",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "native.unimplemented",
    namespace: "native",
    description: "Native tool without a registered executor.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: {}
  };
}

function composioReadTool(): ToolCatalogEntry {
  return {
    id: "tool_composio_read",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "COMPOSIO_READ",
    name: "composio.read",
    namespace: "composio",
    description: "Read-only Composio tool used to exercise the execution boundary.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { id: "string?" }
  };
}

describe("Composio no-auth binding admission", () => {
  beforeEach(() => vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [false, "connected", "ready"],
    [true, "connected", "ready"],
    [false, "pending_auth", "needs_credentials"],
    [true, "pending_auth", "ready"],
    [true, "malformed-noauth", "needs_credentials"],
    [false, "missing-account", "needs_credentials"],
    [true, "missing-account", "ready"],
    [false, "unbound", "needs_credentials"],
    [true, "unbound", "needs_credentials"],
    [false, "missing-integration", "needs_credentials"],
    [true, "missing-integration", "needs_credentials"],
    [false, "disabled", "disabled"],
    [true, "disabled", "disabled"],
    [false, "error", "degraded"],
    [true, "error", "degraded"],
    [true, "tool-disabled", "disabled"],
    [true, "tool-needs-credentials", "needs_credentials"],
    [true, "tool-degraded", "degraded"],
    [true, "wrong-project", "needs_credentials"],
    [true, "wrong-workspace", "needs_credentials"]
  ] as const)("noAuth=%s with %s: visibility and governed execution agree", async (noAuth, state, expectedReadiness) => {
    const dataset = createDemoDataset();
    // Ordinary active tools remain subject to connection authentication. For no-auth tools,
    // exercise the real import projection rather than promoting their status in the fixture.
    const tool = noAuth ? composioToolToCatalogEntry({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      integrationConnectionId: "int_composio",
      appSlug: "composio",
      id: "tool_composio_read",
      tool: { slug: "COMPOSIO_READ", noAuth: true, inputSchema: { id: "string?" } }
    }) : composioReadTool();
    const integration = dataset.integrations.find((item) => item.id === "int_composio")!;
    integration.status = "connected";
    integration.providerConnectionId = "account_fixture";
    if (state === "pending_auth" || state === "disabled" || state === "error") integration.status = state;
    if (state === "pending_auth" || state === "missing-account") integration.providerConnectionId = undefined;
    if (state === "malformed-noauth") {
      integration.status = "pending_auth";
      tool.metadata = { composio: { noAuth: "true" } };
    }
    if (state === "unbound") tool.integrationConnectionId = undefined;
    if (state === "missing-integration") tool.integrationConnectionId = "unregistered_integration";
    if (state === "tool-disabled") tool.status = "disabled";
    if (state === "tool-needs-credentials") tool.status = "needs_credentials";
    if (state === "tool-degraded") tool.status = "degraded";
    if (state === "wrong-project") {
      integration.scope = "project";
      integration.projectId = "other_project";
    }
    if (state === "wrong-workspace") integration.workspaceId = "other_workspace";
    dataset.tools.push(tool);
    const ready = expectedReadiness === "ready";
    expect(resolveToolBindingReadiness(dataset, tool).status).toBe(expectedReadiness);
    expect(listToolsForContext(dataset, baseInvocation()).some((item) => item.id === tool.id)).toBe(ready);
    const dispatched: string[] = [];
    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      ...baseInvocation(),
      toolName: tool.name,
      toolInput: { id: "read-fixture" },
      enrichment: false,
      composioAdapter: {
        executeTool: async ({ toolSlug }) => {
          dispatched.push(toolSlug);
          return { successful: true, data: { value: "connector-result" } };
        }
      }
    });
    expect(result.decision).toBe(ready ? "executed" : "blocked");
    expect(result.receipt.status).toBe(ready ? "executed" : "blocked");
    expect(dispatched).toEqual(ready ? ["COMPOSIO_READ"] : []);
    if (!ready) expect(result.receipt.metadata?.bindingStatus).toBe(expectedReadiness);
  });

  it.each(["adapter-absent", "feature-disabled", "emergency-disabled", "approval-required", "surface-hidden"] as const)(
    "retains %s protection for pending-auth no-auth tools",
    async (gate) => {
      const dataset = createDemoDataset();
      const tool = composioToolToCatalogEntry({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        integrationConnectionId: "int_composio",
        appSlug: "composio",
        id: "tool_composio_read",
        tool: { slug: "COMPOSIO_READ", noAuth: true }
      });
      const integration = dataset.integrations.find((item) => item.id === "int_composio")!;
      integration.status = "pending_auth";
      integration.providerConnectionId = undefined;
      if (gate === "feature-disabled") vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "0");
      if (gate === "emergency-disabled") {
        const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
        workspace.settings = {
          ...workspace.settings,
          connectorEgressEmergencyDisable: { [integration.id]: "Operator emergency stop" }
        };
      }
      if (gate === "approval-required") tool.requiresApproval = true;
      if (gate === "surface-hidden") tool.allowedSurfaces = ["claude-code"];
      dataset.tools.push(tool);
      let executions = 0;
      const adapter: ComposioAdapter = {
        executeTool: async () => {
          executions += 1;
          return { successful: true, data: { value: "unexpected-result" } };
        }
      };
      const result = await invokeToolThroughHub({
        store: new InMemoryHubStore(dataset),
        ...baseInvocation(),
        toolName: tool.name,
        enrichment: false,
        composioAdapter: gate === "adapter-absent" ? undefined : adapter
      });
      expect(result.decision).toBe(gate === "approval-required" ? "needs_approval" : "blocked");
      expect(executions).toBe(0);
      if (gate === "adapter-absent") expect(result.receipt.metadata?.executorOutcome).toBe("not_configured");
      if (gate === "feature-disabled" || gate === "emergency-disabled") {
        expect(result.receipt.metadata?.executorOutcome).toBe("feature_flag_disabled");
      }
      if (gate === "surface-hidden") expect(result.receipt.metadata?.accessDecision).toBe("hidden");
    }
  );
});

describe("Composio binding visibility in context and discovery", () => {
  // Operator-visible effect of aligning readiness with the executor: a Composio catalog row
  // with no integration binding could never execute, and is no longer advertised to agents.
  function visibilityDataset() {
    const dataset = createDemoDataset();
    const connected = dataset.integrations.find((item) => item.id === "int_composio")!;
    // A second, never-authenticated connection: only a strict no-auth tool may ride it.
    dataset.integrations.push({
      ...connected,
      id: "int_composio_pending",
      status: "pending_auth",
      providerConnectionId: undefined
    });
    // Proxy discovery only projects tools that carry a raw object JSON schema.
    const base = { ...composioReadTool(), inputSchema: { type: "object", properties: { id: { type: "string" } } } };
    const bound = { ...base, id: "tool_vis_bound", name: "vis.bound", providerToolSlug: "VIS_BOUND" };
    const unbound = {
      ...base,
      id: "tool_vis_unbound",
      name: "vis.unbound",
      providerToolSlug: "VIS_UNBOUND",
      integrationConnectionId: undefined
    };
    const noAuth = {
      ...base,
      id: "tool_vis_noauth",
      name: "vis.noauth",
      providerToolSlug: "VIS_NOAUTH",
      integrationConnectionId: "int_composio_pending",
      metadata: { composio: { noAuth: true } }
    };
    // Same pending connection, but the flag is not the boolean true: stays credential-blocked.
    const looseNoAuth = {
      ...noAuth,
      id: "tool_vis_loose_noauth",
      name: "vis.loose_noauth",
      providerToolSlug: "VIS_LOOSE_NOAUTH",
      metadata: { composio: { noAuth: "true" } }
    };
    dataset.tools.push(bound, unbound, noAuth, looseNoAuth);
    return dataset;
  }
  const present = ["vis.bound", "vis.noauth"];
  const absent = ["vis.unbound", "vis.loose_noauth"];

  it("lists bound and strict no-auth tools and omits unbound ones from the ready set", () => {
    const names = listToolsForContext(visibilityDataset(), baseInvocation()).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(present));
    for (const name of absent) expect(names).not.toContain(name);
  });

  it("applies the same set to the context bundle", () => {
    const { sessionId: _sessionId, ...scope } = baseInvocation();
    const bundle = buildContextBundle(visibilityDataset(), { ...scope, task: "use the vis connector tools" });
    const names = bundle.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(present));
    for (const name of absent) expect(names).not.toContain(name);
    for (const name of absent) expect(JSON.stringify(bundle.retrieval ?? null)).not.toContain(name);
  });

  it("applies the same set to proxy-tool discovery", () => {
    const names = generateProxyToolSpecs(visibilityDataset(), baseInvocation()).map((spec) => spec.catalogToolName);
    expect(names).toEqual(expect.arrayContaining(present));
    for (const name of absent) expect(names).not.toContain(name);
  });

  it("keeps the demo's unbound Linear entry out of the ready set and reports why", () => {
    const dataset = createDemoDataset();
    const linear = dataset.tools.find((tool) => tool.name === "linear.create_issue")!;
    expect(linear.integrationConnectionId).toBeUndefined();
    expect(resolveToolBindingReadiness(dataset, linear)).toEqual({
      status: "needs_credentials",
      reason: "Integration connection is not registered."
    });
    expect(listToolsForContext(dataset, baseInvocation()).map((tool) => tool.name)).not.toContain("linear.create_issue");
    // Binding it to the scoped, connected integration is all it takes to come back.
    linear.integrationConnectionId = "int_composio";
    expect(listToolsForContext(dataset, baseInvocation()).map((tool) => tool.name)).toContain("linear.create_issue");
  });

  it("still routes a visible strict no-auth tool through approval when it requires one", async () => {
    const dataset = visibilityDataset();
    dataset.tools.find((tool) => tool.name === "vis.noauth")!.requiresApproval = true;
    let executions = 0;
    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      ...baseInvocation(),
      toolName: "vis.noauth",
      enrichment: false,
      composioAdapter: { executeTool: async () => { executions += 1; return { successful: true, data: {} }; } }
    });
    expect(result.decision).toBe("needs_approval");
    expect(executions).toBe(0);
  });
});

const FAKE_COMPOSIO_ADAPTER_TOKEN = "sat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

function localFixturePath(): string {
  return fileURLToPath(new URL("./fixtures/local-mcp-stdio-fixture.mjs", import.meta.url));
}

function attachLocalMcpFixture(dataset: HubDataset): ToolCatalogEntry {
  const connection: McpConnection = {
    id: "mcp_router_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    scope: "project",
    name: "Router MCP Fixture",
    transport: "stdio",
    endpoint: JSON.stringify({
      command: process.execPath,
      args: [localFixturePath()]
    }),
    enabled: true,
    createdAt: testNow
  };
  const tool: ToolCatalogEntry = {
    id: "tool_router_fixture_echo",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: "fixture.echo",
    name: "fixture.echo",
    namespace: "fixture",
    description: "Local MCP fixture invoked through the governed router.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { message: "string", delayMs: "number?" }
  };
  dataset.mcpConnections.push(connection);
  dataset.tools.push(tool);
  return tool;
}

const originalLocalMcpEnabled = process.env.SERAI_LOCAL_MCP_ENABLED;
const originalLocalMcpStdioAllowlist = process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;

function enableLocalMcpHostExecution() {
  process.env.SERAI_LOCAL_MCP_ENABLED = "1";
  process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = serializeLocalMcpStdioAllowlist([
    { command: process.execPath, args: [localFixturePath()] }
  ]);
}

function restoreLocalMcpHostExecution() {
  if (originalLocalMcpEnabled === undefined) delete process.env.SERAI_LOCAL_MCP_ENABLED;
  else process.env.SERAI_LOCAL_MCP_ENABLED = originalLocalMcpEnabled;
  if (originalLocalMcpStdioAllowlist === undefined) delete process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST;
  else process.env.SERAI_LOCAL_MCP_STDIO_ALLOWLIST = originalLocalMcpStdioAllowlist;
}

afterEach(() => {
  vi.useRealTimers();
  restoreLocalMcpHostExecution();
});

function managedAgentActor(): HubActor {
  return {
    id: "agent_managed",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    ownerId: "user_avenox",
    surface: "claude-managed-agent",
    label: "Claude Managed Agent",
    runtimeFamily: "coding-agent",
    connectionMode: "mcp",
    capabilities: ["context-read", "tool-routing", "receipt-write"],
    displayName: "Claude Managed Agent"
  };
}

class FlushTrackingStore extends InMemoryHubStore {
  calls: string[] = [];
  failOnFlush = false;

  async flush() {
    this.calls.push("flush");
    if (this.failOnFlush) {
      const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
      throw new Error(`flush failed with ${secret} at /Users/operator/.serai/agent.codex.json`);
    }
  }
}

class FinalReceiptFailureStore extends InMemoryHubStore {
  failFinalReceiptOnce = false;

  override appendReceipt(receipt: ReturnType<typeof createReceipt>): ReturnType<InMemoryHubStore["appendReceipt"]> {
    if (this.failFinalReceiptOnce && receipt.metadata?.finalizationStage === "final") {
      this.failFinalReceiptOnce = false;
      throw new Error("final receipt append failed");
    }
    return super.appendReceipt(receipt);
  }
}

class FinalApprovalConsumeFailureStore extends InMemoryHubStore {
  failFinalConsumeOnce = false;

  async reserveApprovalConsumption(approvalId: string, reservationId: string, consumedAt?: string): Promise<ApprovalRequest | undefined> {
    return super.consumeApproval(approvalId, reservationId, consumedAt);
  }

  override consumeApproval(approvalId: string, receiptId: string, consumedAt?: string): ApprovalRequest | undefined {
    if (this.failFinalConsumeOnce) {
      this.failFinalConsumeOnce = false;
      return undefined;
    }
    return super.consumeApproval(approvalId, receiptId, consumedAt);
  }
}

describe("resolveExecutorBackend", async () => {
  it("exposes the eight locked backends", async () => {
    expect(toolExecutorBackends).toEqual([
      "direct",
      "local-mcp",
      "host-command",
      "composio",
      "cloudflare-sandbox",
      "daytona",
      "modal",
      "vercel"
    ]);
  });

  it("prefers an explicit per-invocation override", async () => {
    expect(resolveExecutorBackend({ provider: "composio" }, "modal")).toBe("modal");
  });

  it("falls back to the tool's declared backend", async () => {
    expect(resolveExecutorBackend({ provider: "native", executorBackend: "daytona" })).toBe("daytona");
  });

  it("derives composio and local-mcp from the provider", async () => {
    expect(resolveExecutorBackend({ provider: "composio" })).toBe("composio");
    expect(resolveExecutorBackend({ provider: "mcp" })).toBe("local-mcp");
  });

  it("derives local-mcp from a complete historical connection route", async () => {
    expect(resolveExecutorBackend({
      provider: "manual",
      connectionId: "mcp_router_fixture",
      providerToolSlug: "fixture.echo"
    })).toBe("local-mcp");
  });

  it("defaults to direct", async () => {
    expect(resolveExecutorBackend({ provider: "native" })).toBe("direct");
    expect(resolveExecutorBackend(undefined)).toBe("direct");
  });

  it("recognizes managed sandbox backends", async () => {
    expect(isManagedSandboxBackend("cloudflare-sandbox")).toBe(true);
    expect(isManagedSandboxBackend("modal")).toBe(true);
    expect(isManagedSandboxBackend("direct")).toBe(false);
    expect(isManagedSandboxBackend("composio")).toBe(false);
  });
});

describe("invokeToolThroughHub with executor backends", async () => {
  it("rejects a declared-only managed backend before executor dispatch", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(sandboxTool());
    const store = new InMemoryHubStore(dataset);
    const toolInput = { migration: "0042_add_column" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "sandbox.run_migration",
      reason: "approved sandbox migration",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "sandbox.run_migration",
      toolInput,
      approvalId: approval.approval.id
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.executorBackend).toBe("cloudflare-sandbox");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_implemented");
    expect((result.output as { executorBackend?: string }).executorBackend).toBe("cloudflare-sandbox");
    expect((result.output as { code?: string }).code).toBe("executor_backend_not_implemented");
    expect((result.output as { executorOutcome?: string }).executorOutcome).toBe("not_implemented");
    // The approval remains reusable because no external/destructive execution happened.
    const consumed = store.snapshot().approvals.find((item) => item.id === approval.approval.id);
    expect(consumed?.consumedReceiptId).toBeUndefined();
  });

  it("rejects a declared-only per-invocation backend override before executor dispatch", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({ ...sandboxTool(), id: "tool_router_override", name: "sandbox.override", executorBackend: undefined });
    const store = new InMemoryHubStore(dataset);
    const toolInput = { job: "x" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "sandbox.override",
      reason: "override backend",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "sandbox.override",
      toolInput,
      approvalId: approval.approval.id,
      executorBackend: "daytona"
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.executorBackend).toBe("daytona");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_implemented");
    expect((result.output as { code?: string }).code).toBe("executor_backend_not_implemented");
  });

  it("rejects a historical manual catalog entry as reference-only before dispatch", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({
      id: "tool_manual_reference",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      provider: "manual",
      name: "manual.runbook",
      namespace: "manual",
      description: "Operator-owned runbook reference.",
      riskLevel: "read",
      requiresApproval: false,
      executorBackend: "direct",
      inputSchema: {}
    });
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "manual.runbook"
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("connect_provider");
    expect(result.receipt.metadata?.executorOutcome).toBe("reference_only");
    expect((result.output as { code?: string }).code).toBe("manual_connector_reference_only");
  });

  it("reserves approved gated invocations before execution and consumes the final receipt id", async () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("fixture missing hub.get_context");
    tool.riskLevel = "write";
    tool.requiresApproval = true;
    const store = new InMemoryHubStore(dataset);
    const toolInput = { task: "approved context compile" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "hub.get_context",
      reason: "approved context compile",
      riskLevel: "write",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const first = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput,
      approvalId: approval.approval.id
    });

    expect(first.decision).toBe("executed");
    const consumed = store.snapshot().approvals.find((item) => item.id === approval.approval.id);
    expect(consumed?.consumedReceiptId).toBe(first.receipt.id);

    const second = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput,
      approvalId: approval.approval.id
    });
    expect(second.decision).not.toBe("executed");
  });

  it("honors durable approval reservation conflicts before execution", async () => {
    class ContendedApprovalStore extends InMemoryHubStore {
      reserveCalls = 0;

      async reserveApprovalConsumption(): Promise<ApprovalRequest | undefined> {
        this.reserveCalls += 1;
        return undefined;
      }

      override consumeApproval(_approvalId: string, _receiptId: string, _consumedAt?: string): ApprovalRequest | undefined {
        throw new Error("sync approval consumption should not run before durable reservation");
      }
    }

    const dataset = createDemoDataset();
    const tool = dataset.tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("fixture missing hub.get_context");
    tool.riskLevel = "write";
    tool.requiresApproval = true;
    const store = new ContendedApprovalStore(dataset);
    const toolInput = { task: "approved context compile" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "hub.get_context",
      reason: "approved context compile",
      riskLevel: "write",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput,
      approvalId: approval.approval.id
    });

    expect(store.reserveCalls).toBe(1);
    expect(result.decision).toBe("blocked");
    expect(result.reason).toBe("Approval has already been reserved or consumed.");
    expect(result.receipt.metadata).not.toHaveProperty("executorBackend");
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it("records a failed final receipt and HOLDS the approval reservation (F1 fail-closed) on an ambiguous adapter failure after the attempt", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    tool.riskLevel = "write";
    tool.requiresApproval = true;
    const connection = dataset.mcpConnections.find((item) => item.id === tool.connectionId);
    if (!connection) throw new Error("fixture missing local MCP connection");
    connection.credentialRef = "vault://mcp/ws_demo/router-token";
    connection.endpoint = JSON.stringify({
      command: process.execPath,
      args: [localFixturePath()],
      envKeys: ["LOCAL_MCP_TOKEN"],
      credentialEnv: { LOCAL_MCP_TOKEN: "vault://mcp/ws_demo/router-token" }
    });
    const store = new InMemoryHubStore(dataset);
    const toolInput = { message: "executor-throws-after-attempt" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "fixture.echo",
      reason: "approve local MCP write to test executor failure receipt",
      riskLevel: "write",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "fixture.echo",
      toolInput,
      approvalId: approval.approval.id,
      enrichment: false,
      resolveCredential: async () => {
        throw new Error("vault resolver offline");
      }
    });

    const snapshot = store.snapshot();
    const attemptReceipt = snapshot.receipts.find((receipt) =>
      receipt.toolName === "hub_invoke_tool" &&
      receipt.status === "planned" &&
      receipt.metadata?.attemptStage === "before_execution" &&
      receipt.metadata?.targetToolName === "fixture.echo"
    );

    expect(attemptReceipt).toBeDefined();
    if (!attemptReceipt) throw new Error("missing pre-side-effect attempt receipt");
    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata).toMatchObject({
      executorBackend: "local-mcp",
      executorOutcome: "adapter_failed",
      targetToolName: "fixture.echo",
      toolInvocationAttemptId: attemptReceipt.id,
      egressContainment: {
        version: "invocation-local-taint.v1",
        connectorType: "mcp",
        connectorId: "mcp_router_fixture",
        connectorBreakage: true
      }
    });
    expect(result.receipt.metadata).not.toHaveProperty("executorException");
    expect(snapshot.receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
    // F1: `adapter_failed` is an AMBIGUOUS outcome — the orchestrator can't prove from the outcome
    // alone whether the side effect committed upstream (the credential threw pre-spawn here, but the
    // executor collapses that into the same `adapter_failed` it would return for a post-dispatch
    // failure). So the one-time reservation is held fail-closed rather than auto-released; a retry
    // cannot silently re-fire it. forceReleaseApprovalReservation is the admin-gated reopen path.
    const heldApproval = snapshot.approvals.find((item) => item.id === approval.approval.id);
    expect(heldApproval?.consumedAt).toBeDefined();
    expect(heldApproval?.consumptionReservationId).toBe(result.receipt.id);
  });

  it("does not execute catalog-gated native write tools until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = governedMemoryAddProposal(
      dataset,
      "C1 governed memory",
      "Direct surface writes must pass through hub.record_memory approvals."
    );
    const memoryCount = store.snapshot().memories.length;
    const directReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_record_memory").length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "c1-governed-memory"
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().memories).toHaveLength(memoryCount);

    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve governed native memory write",
      ownerOverride: true
    });

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "c1-governed-memory",
      approvalId: approval.id
    });

    expect(executed.decision).toBe("executed");
    expect((executed.output as { result?: { memory?: { subject?: string } } }).result?.memory?.subject)
      .toBe("C1 governed memory");
    expect(store.snapshot().memories).toHaveLength(memoryCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(executed.receipt.id);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_record_memory")).toHaveLength(directReceiptCount);
  });

  it("executes governed memory writes directly in yolo mode without requesting approval", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.applyMode({ ...baseInvocation(), mode: "yolo" });
    const toolInput = governedMemoryAddProposal(
      dataset,
      "C1 yolo governed memory",
      "YOLO mode lets the agent decide governed memory writes without human approval."
    );
    const before = store.snapshot();
    const memoryCount = before.memories.length;
    const approvalCount = before.approvals.length;
    const requestApprovalReceiptCount = before.receipts.filter((receipt) => receipt.toolName === "hub_request_approval").length;

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "c1-yolo-governed-memory"
    });

    const after = store.snapshot();
    const savedMemory = after.memories.find((memory) => memory.subject === toolInput.candidate.subject);
    expect(executed.decision).toBe("executed");
    expect(executed.approval).toBeUndefined();
    expect(executed.approvalReceipt).toBeUndefined();
    expect(after.approvals).toHaveLength(approvalCount);
    expect(after.receipts.filter((receipt) => receipt.toolName === "hub_request_approval")).toHaveLength(requestApprovalReceiptCount);
    expect(after.memories).toHaveLength(memoryCount + 1);
    expect(savedMemory).toBeDefined();
    expect(savedMemory?.subject).toBe(toolInput.candidate.subject);
    expect(savedMemory?.content).toBe(toolInput.candidate.content);
  });

  it("does not create documents until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      path: "notes/governed-doc.md",
      title: "Governed Doc",
      content: "# Governed Doc\n\nDirect document writes must pass through the governed router."
    };
    const documentCount = store.snapshot().documents.length;
    const directReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_create_document").length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.create_document",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().documents).toHaveLength(documentCount);

    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve governed document write",
      ownerOverride: true
    });

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.create_document",
      toolInput,
      approvalId: approval.id
    });

    expect(executed.decision).toBe("executed");
    expect((executed.output as { document?: { path?: string } }).document?.path).toBe("notes/governed-doc.md");
    expect(store.snapshot().documents).toHaveLength(documentCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(executed.receipt.id);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_create_document")).toHaveLength(directReceiptCount + 1);
  });

  it("does not mutate document lifecycle state until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const initial = store.upsertDocument({
      ...baseInvocation(),
      path: "notes/lifecycle.md",
      title: "Lifecycle Note",
      content: "line one\nline two"
    });
    const documentId = initial.document.id;
    const originalRevisionId = initial.revision.id;

    async function approveAndExecute(toolName: string, toolInput: Record<string, unknown>, reason: string) {
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed;
    }

    const moveInput = { documentId, path: "notes/moved-lifecycle.md", title: "Moved Lifecycle Note" };
    const gatedMove = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.move_document",
      toolInput: moveInput
    });
    expect(gatedMove.decision).toBe("needs_approval");
    expect(store.snapshot().documents.find((document) => document.id === documentId)?.path).toBe("notes/lifecycle.md");
    const moveApprovalId = approveGenerated(store, gatedMove.approval, "approve governed document move");
    const moved = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.move_document",
      toolInput: moveInput,
      approvalId: moveApprovalId
    });
    expect(moved.decision).toBe("executed");
    expect(store.snapshot().documents.find((document) => document.id === documentId)?.path).toBe("notes/moved-lifecycle.md");

    const patchInput = { documentId, startLine: 2, replacementContent: "line two patched" };
    await approveAndExecute("hub.patch_document_lines", patchInput, "approve governed document line patch");
    expect(store.getDocumentContent({ ...baseInvocation(), documentId }).content).toContain("line two patched");

    const restoreInput = { documentId, targetRevisionId: originalRevisionId };
    await approveAndExecute("hub.restore_document_revision", restoreInput, "approve governed document restore");
    expect(store.getDocumentContent({ ...baseInvocation(), documentId }).content).toContain("line two");
    expect(store.getDocumentContent({ ...baseInvocation(), documentId }).content).not.toContain("line two patched");

    const archiveInput = { documentId };
    const gatedArchive = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.archive_document",
      toolInput: archiveInput
    });
    expect(gatedArchive.decision).toBe("needs_approval");
    expect(store.snapshot().documents.find((document) => document.id === documentId)?.status).toBe("active");
    const archiveApprovalId = approveGenerated(store, gatedArchive.approval, "approve governed document archive");
    const archived = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.archive_document",
      toolInput: archiveInput,
      approvalId: archiveApprovalId
    });
    expect(archived.decision).toBe("executed");
    expect(store.snapshot().documents.find((document) => document.id === documentId)?.status).toBe("archived");

    const compileInput = {
      contextSourceId: "ctx_prd",
      title: "Compiled Governance Notes",
      content: "Compiled lifecycle notes.",
      path: "compiled/governance-notes.md"
    };
    const documentCount = store.snapshot().documents.length;
    const gatedCompile = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.compile_context_source",
      toolInput: compileInput
    });
    expect(gatedCompile.decision).toBe("needs_approval");
    expect(store.snapshot().documents).toHaveLength(documentCount);
    const compileApprovalId = approveGenerated(store, gatedCompile.approval, "approve governed context-source compilation");
    const compiled = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.compile_context_source",
      toolInput: compileInput,
      approvalId: compileApprovalId
    });
    expect(compiled.decision).toBe("executed");
    expect((compiled.output as { document?: { path?: string } }).document?.path).toBe("compiled/governance-notes.md");
    expect(store.snapshot().documents).toHaveLength(documentCount + 1);
  });

  it("hard-blocks owner-level native invocations before approval when no elevation grant is active", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const blocked = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.create_project",
      toolInput: { name: "Ungraded Project" }
    });

    expect(blocked.decision).toBe("blocked");
    expect(blocked.reason).toMatch(/denied by the Cedar policy bundle/i);
    expect(blocked.approval).toBeUndefined();
    expect(store.snapshot().projects.some((project) => project.name === "Ungraded Project")).toBe(false);

    store.grantOwnerElevation({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      tier: "build",
      principalId: "user_avenox"
    });
    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.create_project",
      toolInput: { name: "Granted Project" }
    });
    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().projects.some((project) => project.name === "Granted Project")).toBe(false);
  });

  it("does not mutate identity, elevation, or governed resource state until approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    async function approveAndExecute<TOutput = unknown>(toolName: string, toolInput: Record<string, unknown>, reason: string): Promise<TOutput> {
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed.output as TOutput;
    }

    const encryptedPayloadCount = store.snapshot().encryptedPayloads.length;
    const governedPayloadCount = store.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === "context-excerpt").length;
    const gatedEncrypt = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.encrypt_payload",
      toolInput: {
        resourceType: "context-excerpt",
        sensitivity: "sensitive",
        plaintext: "governed-secret-payload"
      }
    });
    expect(gatedEncrypt.decision).toBe("needs_approval");
    expect(store.snapshot().encryptedPayloads).toHaveLength(encryptedPayloadCount + 1);
    expect(store.snapshot().encryptedPayloads).toContainEqual(expect.objectContaining({
      resourceType: "tool-invocation-replay",
      resourceId: gatedEncrypt.approval?.id,
      sensitivity: "secret"
    }));
    expect(store.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === "context-excerpt")).toHaveLength(governedPayloadCount);
    await approveAndExecute("hub.encrypt_payload", {
      resourceType: "context-excerpt",
      sensitivity: "sensitive",
      plaintext: "governed-secret-payload"
    }, "approve governed encryption write");
    expect(store.snapshot().encryptedPayloads).toHaveLength(encryptedPayloadCount + 2);
    expect(store.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === "context-excerpt")).toHaveLength(governedPayloadCount + 1);

    const seatProfileCount = store.snapshot().seatProfiles.length;
    const createdSeat = await approveAndExecute<{ profile: { id: string } }>("hub.create_seat_profile", {
      memberId: "member_observer",
      preferredName: "Reader Seat",
      status: "draft",
      visibility: "workspace",
      injectionMode: "session-start"
    }, "approve governed seat profile creation");
    expect(store.snapshot().seatProfiles).toHaveLength(seatProfileCount + 1);

    const seatEventCount = store.snapshot().seatProfileEvents.length;
    await approveAndExecute("hub.record_seat_profile_event", {
      profileId: createdSeat.profile.id,
      eventType: "human-note",
      summary: "Governed seat profile note"
    }, "approve governed seat profile event");
    expect(store.snapshot().seatProfileEvents).toHaveLength(seatEventCount + 1);

    const templateCount = store.snapshot().seatTemplates.length;
    await approveAndExecute("hub.create_seat_template", {
      key: "governed-seat",
      label: "Governed Seat",
      baseRole: "operator"
    }, "approve governed seat template creation");
    expect(store.snapshot().seatTemplates).toHaveLength(templateCount + 1);

    const memberCount = store.snapshot().members.length;
    const invited = await approveAndExecute<{ member: { id: string; status: string } }>("hub.invite_member", {
      role: "viewer",
      inviteEmail: "governed-seat@example.test"
    }, "approve governed member invite");
    expect(invited.member.status).toBe("invited");
    expect(store.snapshot().members).toHaveLength(memberCount + 1);

    await approveAndExecute("hub.activate_member", {
      memberId: invited.member.id,
      userId: "user_governed"
    }, "approve governed member activation");
    expect(store.snapshot().members.find((member) => member.id === invited.member.id)?.status).toBe("active");

    await approveAndExecute("hub.change_member_role", {
      memberId: invited.member.id,
      role: "operator"
    }, "approve governed member role change");
    expect(store.snapshot().members.find((member) => member.id === invited.member.id)?.role).toBe("operator");

    await approveAndExecute("hub.disable_member", {
      memberId: invited.member.id,
      reason: "governed test cleanup"
    }, "approve governed member disable");
    expect(store.snapshot().members.find((member) => member.id === invited.member.id)?.status).toBe("disabled");

    const grantCount = store.snapshot().ownerElevationGrants.length;
    const gatedGrant = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.grant_owner_elevation",
      toolInput: {
        targetActorId: "agent_codex",
        tier: "build",
        grantedBy: "user_avenox",
        reason: "governed elevation grant"
      }
    });
    expect(gatedGrant.decision).toBe("needs_approval");
    expect(store.snapshot().ownerElevationGrants).toHaveLength(grantCount);
    const grantOutput = await approveAndExecute<{ grant: { id: string; status: string } }>("hub.grant_owner_elevation", {
      targetActorId: "agent_codex",
      tier: "build",
      grantedBy: "user_avenox",
      reason: "governed elevation grant"
    }, "approve governed owner elevation grant");
    expect(grantOutput.grant.status).toBe("active");
    expect(store.snapshot().ownerElevationGrants).toHaveLength(grantCount + 1);

    const gatedRevoke = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.revoke_owner_elevation",
      toolInput: {
        grantId: grantOutput.grant.id,
        revokedBy: "user_avenox",
        reason: "governed elevation revoke"
      }
    });
    expect(gatedRevoke.decision).toBe("needs_approval");
    expect(store.snapshot().ownerElevationGrants.find((grant) => grant.id === grantOutput.grant.id)?.status).toBe("active");
    await approveAndExecute("hub.revoke_owner_elevation", {
      grantId: grantOutput.grant.id,
      revokedBy: "user_avenox",
      reason: "governed elevation revoke"
    }, "approve governed owner elevation revoke");
    expect(store.snapshot().ownerElevationGrants.find((grant) => grant.id === grantOutput.grant.id)?.status).toBe("revoked");
  });

  it("does not mutate sharing or goal state until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    async function approveAndExecute<TOutput = unknown>(toolName: string, toolInput: Record<string, unknown>, reason: string): Promise<TOutput> {
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed.output as TOutput;
    }

    const memory = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "governance",
      subject: "sharing-goal-router",
      content: "Resource used to prove sharing and goal MCP writes are governed.",
      confidence: 0.9
    }).memory;

    const promoteInput = {
      resourceKind: "memory",
      resourceId: memory.id,
      toAudience: "project-shared",
      reason: "governed promotion"
    };
    const gatedPromote = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.promote_resource",
      toolInput: promoteInput
    });
    expect(gatedPromote.decision).toBe("needs_approval");
    expect(store.snapshot().resourceMarkings.find((marking) => marking.resourceId === memory.id)?.audience).toBe("seat-private");
    await approveAndExecute("hub.promote_resource", promoteInput, "approve governed resource promotion");
    expect(store.snapshot().resourceMarkings.find((marking) => marking.resourceId === memory.id)?.audience).toBe("project-shared");

    const pendingPromotion = {
      id: "promo_router_pending",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceKind: "memory" as const,
      resourceId: memory.id,
      fromAudience: "project-shared" as const,
      toAudience: "workspace-shared" as const,
      status: "pending" as const,
      policyDecision: "needs_approval" as const,
      requestedBy: "user_avenox",
      createdAt: testNow
    };
    store.snapshot().resourcePromotions.push(pendingPromotion);
    const approvePromotionInput = { promotionId: pendingPromotion.id, reason: "workspace-level share approved" };
    const gatedPromotionApproval = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.approve_resource_promotion",
      toolInput: approvePromotionInput
    });
    expect(gatedPromotionApproval.decision).toBe("needs_approval");
    expect(store.snapshot().resourcePromotions.find((promotion) => promotion.id === pendingPromotion.id)?.status).toBe("pending");
    await approveAndExecute("hub.approve_resource_promotion", approvePromotionInput, "approve governed promotion approval");
    expect(store.snapshot().resourcePromotions.find((promotion) => promotion.id === pendingPromotion.id)?.status).toBe("applied");
    expect(store.snapshot().resourceMarkings.find((marking) => marking.resourceId === memory.id)?.audience).toBe("workspace-shared");

    const grantCount = store.snapshot().resourceShareGrants.length;
    const grantOutput = await approveAndExecute<{ grant: { id: string; status: string } }>("hub.grant_resource_share", {
      resourceKind: "memory",
      resourceId: memory.id,
      granteeWorkspaceId: "ws_partner",
      permission: "read",
      ttlMinutes: 60
    }, "approve governed resource share grant");
    expect(grantOutput.grant.status).toBe("active");
    expect(store.snapshot().resourceShareGrants).toHaveLength(grantCount + 1);

    const gatedRevokeShare = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.revoke_resource_share",
      toolInput: { grantId: grantOutput.grant.id, reason: "governed revoke" }
    });
    expect(gatedRevokeShare.decision).toBe("needs_approval");
    expect(store.snapshot().resourceShareGrants.find((grant) => grant.id === grantOutput.grant.id)?.status).toBe("active");
    await approveAndExecute("hub.revoke_resource_share", {
      grantId: grantOutput.grant.id,
      reason: "governed revoke"
    }, "approve governed resource share revoke");
    expect(store.snapshot().resourceShareGrants.find((grant) => grant.id === grantOutput.grant.id)?.status).toBe("revoked");

    const crewCount = store.snapshot().resourceCrews.length;
    const crewOutput = await approveAndExecute<{ crew: { id: string } }>("hub.create_resource_crew", {
      name: "Governed Resource Crew",
      slug: "governed-resource-crew"
    }, "approve governed resource crew creation");
    expect(store.snapshot().resourceCrews).toHaveLength(crewCount + 1);

    const crewMemberCount = store.snapshot().resourceCrewMembers.length;
    await approveAndExecute("hub.add_resource_crew_member", {
      crewId: crewOutput.crew.id,
      ownerId: "user_avenox",
      role: "editor"
    }, "approve governed resource crew member addition");
    expect(store.snapshot().resourceCrewMembers).toHaveLength(crewMemberCount + 1);

    const goalCount = store.snapshot().goalProfiles.length;
    const goalOutput = await approveAndExecute<{ profile: { id: string; name: string } }>("hub.create_goal", {
      name: "Governed Router Goal",
      description: "Created through the governed router.",
      anchors: ["governance"],
      status: "active"
    }, "approve governed goal creation");
    expect(goalOutput.profile.name).toBe("Governed Router Goal");
    expect(store.snapshot().goalProfiles).toHaveLength(goalCount + 1);

    const gatedUpdateGoal = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.update_goal",
      toolInput: {
        goalId: goalOutput.profile.id,
        name: "Updated Governed Router Goal",
        anchors: ["approval"],
        mergeAnchors: true
      }
    });
    expect(gatedUpdateGoal.decision).toBe("needs_approval");
    expect(store.snapshot().goalProfiles.find((goal) => goal.id === goalOutput.profile.id)?.name).toBe("Governed Router Goal");
    await approveAndExecute("hub.update_goal", {
      goalId: goalOutput.profile.id,
      name: "Updated Governed Router Goal",
      anchors: ["approval"],
      mergeAnchors: true
    }, "approve governed goal update");
    expect(store.snapshot().goalProfiles.find((goal) => goal.id === goalOutput.profile.id)?.name).toBe("Updated Governed Router Goal");

    const goalLinkCount = store.snapshot().goalResourceLinks.length;
    await approveAndExecute("hub.link_resource_to_goal", {
      goalId: goalOutput.profile.id,
      resourceKind: "memory",
      resourceId: memory.id,
      boost: 2
    }, "approve governed goal resource link");
    expect(store.snapshot().goalResourceLinks).toHaveLength(goalLinkCount + 1);
    expect(store.snapshot().goalResourceLinks.find((link) => link.goalId === goalOutput.profile.id && link.resourceId === memory.id)?.status).toBe("active");

    const gatedUnlink = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.unlink_resource_from_goal",
      toolInput: {
        goalId: goalOutput.profile.id,
        resourceKind: "memory",
        resourceId: memory.id
      }
    });
    expect(gatedUnlink.decision).toBe("needs_approval");
    expect(store.snapshot().goalResourceLinks.find((link) => link.goalId === goalOutput.profile.id && link.resourceId === memory.id)?.status).toBe("active");
    await approveAndExecute("hub.unlink_resource_from_goal", {
      goalId: goalOutput.profile.id,
      resourceKind: "memory",
      resourceId: memory.id
    }, "approve governed goal resource unlink");
    expect(store.snapshot().goalResourceLinks.find((link) => link.goalId === goalOutput.profile.id && link.resourceId === memory.id)?.status).toBe("archived");
  });

  it("does not mutate run or trigger state until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    async function approveAndExecute<TOutput = unknown>(toolName: string, toolInput: Record<string, unknown>, reason: string): Promise<TOutput> {
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed.output as TOutput;
    }

    const runCount = store.snapshot().runs.length;
    const runEventCount = store.snapshot().runEvents.length;
    const startRunInput = {
      sessionId: "session_router",
      title: "Governed Router Run",
      task: "Prove run lifecycle writes are governed."
    };
    const gatedStart = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.start_run",
      toolInput: startRunInput
    });
    expect(gatedStart.decision).toBe("needs_approval");
    expect(store.snapshot().runs).toHaveLength(runCount);
    expect(store.snapshot().runEvents).toHaveLength(runEventCount);
    const started = await approveAndExecute<{ run: { id: string; title?: string; status: string } }>(
      "hub.start_run",
      startRunInput,
      "approve governed run start"
    );
    expect(started.run.title).toBe("Governed Router Run");
    expect(started.run.status).toBe("running");
    expect(store.snapshot().runs).toHaveLength(runCount + 1);
    expect(store.snapshot().runEvents).toHaveLength(runEventCount + 1);

    const eventCount = store.snapshot().runEvents.length;
    const appendEventInput = {
      runId: started.run.id,
      sessionId: "session_router",
      eventType: "CheckpointWritten",
      status: "running",
      title: "Governed checkpoint",
      safePayload: { checkpoint: "router" }
    };
    const gatedEvent = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.append_run_event",
      toolInput: appendEventInput
    });
    expect(gatedEvent.decision).toBe("needs_approval");
    expect(store.snapshot().runEvents).toHaveLength(eventCount);
    await approveAndExecute("hub.append_run_event", appendEventInput, "approve governed run event append");
    expect(store.snapshot().runEvents).toHaveLength(eventCount + 1);

    const finishEventCount = store.snapshot().runEvents.length;
    const finishInput = {
      runId: started.run.id,
      sessionId: "session_router",
      status: "succeeded",
      summary: "governed run finished"
    };
    const gatedFinish = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.finish_run",
      toolInput: finishInput
    });
    expect(gatedFinish.decision).toBe("needs_approval");
    expect(store.snapshot().runs.find((run) => run.id === started.run.id)?.status).toBe("running");
    expect(store.snapshot().runEvents).toHaveLength(finishEventCount);
    await approveAndExecute("hub.finish_run", finishInput, "approve governed run finish");
    expect(store.snapshot().runs.find((run) => run.id === started.run.id)?.status).toBe("succeeded");
    expect(store.snapshot().runEvents).toHaveLength(finishEventCount + 1);

    const triggerCount = store.snapshot().triggerRegistrations.length;
    const triggerInput = {
      surface: "mcp",
      kind: "webhook",
      managedBy: "code",
      name: "governed-router-trigger",
      displayName: "Governed Router Trigger",
      sourceProvider: "github",
      sourceEvent: "push",
      targetToolName: "hub.record_memory"
    };
    const gatedTrigger = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.register_trigger",
      toolInput: triggerInput
    });
    expect(gatedTrigger.decision).toBe("needs_approval");
    expect(store.snapshot().triggerRegistrations).toHaveLength(triggerCount);
    const registered = await approveAndExecute<{ registration: { id: string; ownerId: string; targetToolName?: string } }>(
      "hub.register_trigger",
      triggerInput,
      "approve governed trigger registration"
    );
    expect(registered.registration.ownerId).toBe("user_avenox");
    expect(registered.registration.targetToolName).toBe("hub.record_memory");
    expect(store.snapshot().triggerRegistrations).toHaveLength(triggerCount + 1);

    const inboundCount = store.snapshot().inboundEvents.length;
    const inboundInput = {
      triggerId: registered.registration.id,
      sourceProvider: "github",
      sourceEvent: "push",
      externalEventId: "evt-governed-record-only",
      safePayload: { ref: "refs/heads/main" }
    };
    const gatedInbound = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_inbound_event",
      toolInput: inboundInput
    });
    expect(gatedInbound.decision).toBe("needs_approval");
    expect(store.snapshot().inboundEvents).toHaveLength(inboundCount);
    await approveAndExecute<{ event: { status: string; idempotent?: boolean } }>(
      "hub.record_inbound_event",
      inboundInput,
      "approve governed inbound event record"
    );
    expect(store.snapshot().inboundEvents).toHaveLength(inboundCount + 1);
    expect(store.snapshot().inboundEvents.at(-1)?.status).toBe("received");

    const dispatchInboundCount = store.snapshot().inboundEvents.length;
    const workflowTaskCount = store.snapshot().workflowTasks.length;
    const dispatchInput = {
      triggerId: registered.registration.id,
      sourceProvider: "github",
      sourceEvent: "push",
      externalEventId: "evt-governed-dispatch",
      safePayload: { ref: "refs/heads/main", dispatch: true }
    };
    const gatedDispatch = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_inbound_event_and_dispatch",
      toolInput: dispatchInput
    });
    expect(gatedDispatch.decision).toBe("needs_approval");
    expect(store.snapshot().inboundEvents).toHaveLength(dispatchInboundCount);
    expect(store.snapshot().workflowTasks).toHaveLength(workflowTaskCount);
    const dispatched = await approveAndExecute<{ event: { status: string; workflowTaskId?: string }; dispatched: boolean; task?: { id: string } }>(
      "hub.record_inbound_event_and_dispatch",
      dispatchInput,
      "approve governed inbound event dispatch"
    );
    expect(dispatched.dispatched).toBe(true);
    expect(dispatched.event.status).toBe("dispatched");
    expect(dispatched.event.workflowTaskId).toBe(dispatched.task?.id);
    expect(store.snapshot().inboundEvents).toHaveLength(dispatchInboundCount + 1);
    expect(store.snapshot().workflowTasks).toHaveLength(workflowTaskCount + 1);
  });

  it("does not enable connectors until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      provider: "composio",
      appSlug: "github",
      toolSlugs: ["GITHUB_CREATE_ISSUE"],
      riskLevel: "write"
    };
    const integrationCount = store.snapshot().integrations.length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.enable_connector",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().integrations).toHaveLength(integrationCount);

    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve governed connector enablement",
      ownerOverride: true
    });

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.enable_connector",
      toolInput,
      approvalId: approval.id
    });

    expect(executed.decision).toBe("executed");
    expect((executed.output as { resource?: { importedTools?: unknown[] } }).resource?.importedTools).toHaveLength(1);
    expect(store.snapshot().integrations).toHaveLength(integrationCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(executed.receipt.id);
  });

  it("does not register MCP connections, context sources, or direct war-room events until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    const mcpCount = store.snapshot().mcpConnections.length;
    const mcpInput = {
      name: "Local Docs",
      transport: "stdio",
      credentialRef: "vault://test/mcp/local-docs"
    };
    const gatedMcp = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.register_mcp_connection",
      toolInput: mcpInput
    });
    expect(gatedMcp.decision).toBe("needs_approval");
    expect(store.snapshot().mcpConnections).toHaveLength(mcpCount);
    const mcpApprovalId = approveGenerated(store, gatedMcp.approval, "approve governed MCP connection registration");
    const executedMcp = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.register_mcp_connection",
      toolInput: mcpInput,
      approvalId: mcpApprovalId
    });
    expect(executedMcp.decision).toBe("executed");
    expect(store.snapshot().mcpConnections).toHaveLength(mcpCount + 1);
    expect(store.snapshot().mcpConnections.at(-1)?.name).toBe("Local Docs");

    const sourceCount = store.snapshot().contextSources.length;
    const sourceInput = {
      type: "markdown-folder",
      name: "Ops Notes",
      rootUri: "file:///Users/avenox/notes",
      alias: "ops",
      includeGlobs: ["**/*.md"],
      excludeGlobs: ["**/.env*"],
      indexStrategy: "manual"
    };
    const gatedSource = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.register_context_source",
      toolInput: sourceInput
    });
    expect(gatedSource.decision).toBe("needs_approval");
    expect(store.snapshot().contextSources).toHaveLength(sourceCount);
    const sourceApprovalId = approveGenerated(store, gatedSource.approval, "approve governed context source registration");
    const executedSource = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.register_context_source",
      toolInput: sourceInput,
      approvalId: sourceApprovalId
    });
    expect(executedSource.decision).toBe("executed");
    expect((executedSource.output as { source?: { name?: string } }).source?.name).toBe("Ops Notes");
    expect(store.snapshot().contextSources).toHaveLength(sourceCount + 1);

    const directEventTitle = "Manual governed event";
    const eventInput = {
      eventType: "workflow_state_changed",
      title: directEventTitle,
      safePayload: { status: "running", rawInput: "must be stripped" },
      risk: "write",
      liveItemKind: "session",
      liveItemStatus: "running",
      idempotencyKey: "evt_governed_direct_manual"
    };
    const gatedEvent = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.emit_war_room_event",
      toolInput: eventInput
    });
    expect(gatedEvent.decision).toBe("needs_approval");
    expect(store.snapshot().warRoomEvents.some((event) => event.safeTitle === directEventTitle)).toBe(false);
    const eventApprovalId = approveGenerated(store, gatedEvent.approval, "approve governed war-room event emission");
    const executedEvent = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.emit_war_room_event",
      toolInput: eventInput,
      approvalId: eventApprovalId
    });
    expect(executedEvent.decision).toBe("executed");
    const emitted = store.snapshot().warRoomEvents.find((event) => event.safeTitle === directEventTitle);
    expect(emitted).toBeDefined();
    expect(emitted?.safePayload).not.toHaveProperty("rawInput");
    expect(store.snapshot().workflowLiveItems.some((item) => item.title === directEventTitle && item.status === "running")).toBe(true);
  });

  it("does not mutate skill state until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    dataset.harnessProfiles = dataset.harnessProfiles.map((profile) => ({
      ...profile,
      rules: {
        ...profile.rules,
        skillActivationMode: "manual-review"
      }
    }));
    dataset.skillForgeObservations = [
      createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_router_a",
        surface: "codex",
        eventName: "PostToolUse",
        task: "govern skill router writes",
        toolName: "hub.add_skill",
        summary: "govern skill write router add candidate",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_router_skill_a"]
      }),
      createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_router_b",
        surface: "codex",
        eventName: "PostToolUse",
        task: "govern skill router writes",
        toolName: "hub.install_skill",
        summary: "govern skill write router install candidate",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_router_skill_b"]
      }),
      createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_router_b",
        surface: "codex",
        eventName: "PostToolUse",
        task: "govern skill router writes",
        toolName: "hub.record_skill_contribution",
        summary: "govern skill write router contribution candidate",
        signalKinds: ["tool-sequence"],
        sourceReceiptIds: ["receipt_router_skill_c"]
      })
    ].map((observation) => ({
      ...observation,
      workflowFingerprint: "wf_router_skill_governance",
      embedding: [1, 0]
    }));
    const store = new InMemoryHubStore(dataset);

    async function invokeGoverned<TOutput = unknown>(
      toolName: string,
      toolInput: Record<string, unknown>,
      reason: string,
      unchanged: () => unknown
    ): Promise<TOutput> {
      const before = unchanged();
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      expect(unchanged()).toEqual(before);
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision, JSON.stringify({ toolName, reason: executed.reason })).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed.output as TOutput;
    }

    const skillInput = {
      surface: "codex",
      name: "Router Governed Skill Airgap",
      description: "Runs approval airgap checks for governed skill MCP mutators.",
      triggerReason: "Use when a skill write reaches MCP and must be routed through hub governance first.",
      draftContent: "# Router Governed Skill Airgap\n\nUse this when verifying governed skill write tools.\n",
      evidence: { source: "router-test" },
      dedupDecision: "create-new"
    };
    const skillsBefore = store.snapshot().skills.length;
    const added = await invokeGoverned<{ candidate?: { id?: string; name?: string; status?: string } }>(
      "hub.add_skill",
      skillInput,
      "approve governed skill add",
      () => store.snapshot().skills.length
    );
    const skillId = added.candidate?.id;
    if (!skillId) throw new Error("missing added skill candidate");
    expect(added.candidate?.name).toBe("Router Governed Skill Airgap");
    expect(added.candidate?.status).toBe("candidate");
    expect(store.snapshot().skills).toHaveLength(skillsBefore + 1);

    const installInput = { skillId, reason: "reviewed router regression candidate" };
    const installed = await invokeGoverned<{ installed?: boolean; skill?: { status?: string } }>(
      "hub.install_skill",
      installInput,
      "approve governed skill install",
      () => store.snapshot().skills.find((skill) => skill.id === skillId)?.status
    );
    expect(installed.installed).toBe(true);
    expect(installed.skill?.status).toBe("active");
    expect(store.snapshot().skills.find((skill) => skill.id === skillId)?.status).toBe("active");

    const feedbackBefore = store.snapshot().skillForgeFeedback.length;
    const feedback = await invokeGoverned<{ feedback?: { verdict?: string } }>(
      "hub.record_skill_forge_feedback",
      {
        clusterId: "cluster_router_skill_governance",
        signalKind: "repo-convention",
        verdict: "patched",
        reasonCode: "router-governance",
        observedLift: 0.2
      },
      "approve governed skill forge feedback",
      () => store.snapshot().skillForgeFeedback.length
    );
    expect(feedback.feedback?.verdict).toBe("patched");
    expect(store.snapshot().skillForgeFeedback).toHaveLength(feedbackBefore + 1);

    const contributorBefore = store.snapshot().resourceContributors.length;
    const contribution = await invokeGoverned<{ resolution?: { action?: string; targetResourceId?: string } }>(
      "hub.record_skill_contribution",
      {
        name: "Router Governed Skill Airgap",
        triggerReason: "governed router contribution",
        content: "# Router Governed Skill Airgap\n\nPatched through governed contribution.\n",
        proposedResourceId: skillId,
        sourceReceiptIds: ["receipt_router_skill_contribution"],
        toolSequence: ["hub.add_skill", "hub.install_skill"]
      },
      "approve governed skill contribution",
      () => store.snapshot().resourceContributors.length
    );
    expect(contribution.resolution?.targetResourceId).toBe(skillId);
    expect(store.snapshot().resourceContributors).toHaveLength(contributorBefore + 1);

    const evaluationReceiptBefore = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_evaluate_skill_forge").length;
    await invokeGoverned(
      "hub.evaluate_skill_forge",
      {
        surface: "codex",
        task: "govern skill router writes",
        loadedSkillNames: ["Router Governed Skill Airgap"],
        toolCallCount: 4,
        sourceReceiptIds: ["receipt_router_skill_eval"],
        workflowSummary: "Verified skill MCP writes only mutate after approval."
      },
      "approve governed skill forge evaluation",
      () => store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_evaluate_skill_forge").length
    );
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_evaluate_skill_forge")).toHaveLength(evaluationReceiptBefore + 1);

    const clusterCountBefore = store.snapshot().skillForgeClusters.length;
    const aggregation = await invokeGoverned<{ persisted?: number; clusters?: unknown[] }>(
      "hub.run_skill_forge_aggregation",
      {},
      "approve governed skill forge aggregation",
      () => store.snapshot().skillForgeClusters.length
    );
    expect(aggregation.persisted).toBeGreaterThanOrEqual(1);
    expect(aggregation.clusters?.length).toBeGreaterThanOrEqual(1);
    expect(store.snapshot().skillForgeClusters.length).toBeGreaterThan(clusterCountBefore);
  });

  it("does not create ACP capability snapshots or sessions until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    async function approveAndExecute<TOutput = unknown>(toolName: string, toolInput: Record<string, unknown>, reason: string): Promise<TOutput> {
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed.output as TOutput;
    }

    const descriptorInput = {
      surface: "mcp",
      sessionId: "session_router",
      metadata: { purpose: "router-regression" }
    };
    const snapshotCount = store.snapshot().acpCapabilitySnapshots.length;
    const descriptorReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_acp_render_descriptor").length;
    const gatedDescriptor = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.acp_descriptor",
      toolInput: descriptorInput
    });
    expect(gatedDescriptor.decision).toBe("needs_approval");
    expect(store.snapshot().acpCapabilitySnapshots).toHaveLength(snapshotCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_acp_render_descriptor")).toHaveLength(descriptorReceiptCount);

    const descriptor = await approveAndExecute<{ descriptor: { schemaVersion: string }; capabilitySnapshot: { id: string } }>(
      "hub.acp_descriptor",
      descriptorInput,
      "approve governed ACP descriptor"
    );
    expect(descriptor.descriptor.schemaVersion).toBe("serai.acp.descriptor.v1");
    expect(descriptor.capabilitySnapshot.id).toBeDefined();
    expect(store.snapshot().acpCapabilitySnapshots).toHaveLength(snapshotCount + 1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_acp_render_descriptor")).toHaveLength(descriptorReceiptCount + 1);

    const sessionInput = {
      surface: "mcp",
      sessionId: "session_router",
      providerAdapter: "zed",
      providerClaims: { kind: "custom", name: "adapter-claim", raw: "redacted by envelope" },
      metadata: { purpose: "router-regression-session" }
    };
    const sessionCount = store.snapshot().acpSessions.length;
    const sessionSnapshotCount = store.snapshot().acpCapabilitySnapshots.length;
    const sessionReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_acp_create_session").length;
    const gatedSession = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.acp_session",
      toolInput: sessionInput
    });
    expect(gatedSession.decision).toBe("needs_approval");
    expect(store.snapshot().acpSessions).toHaveLength(sessionCount);
    expect(store.snapshot().acpCapabilitySnapshots).toHaveLength(sessionSnapshotCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_acp_create_session")).toHaveLength(sessionReceiptCount);

    const session = await approveAndExecute<{ acpSession: { id: string; providerAdapter?: string; capabilitySnapshotId: string } }>(
      "hub.acp_session",
      sessionInput,
      "approve governed ACP session"
    );
    expect(session.acpSession.providerAdapter).toBe("zed");
    expect(session.acpSession.capabilitySnapshotId).toBeDefined();
    expect(store.snapshot().acpSessions).toHaveLength(sessionCount + 1);
    expect(store.snapshot().acpCapabilitySnapshots).toHaveLength(sessionSnapshotCount + 1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_acp_create_session")).toHaveLength(sessionReceiptCount + 1);
  });

  it("does not mutate workflow plans, tasks, schedules, artifacts, or delegation dialogue until governed approval succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    async function invokeGoverned<TOutput = unknown>(
      toolName: string,
      toolInput: Record<string, unknown>,
      reason: string,
      unchanged: () => unknown
    ): Promise<TOutput> {
      const before = unchanged();
      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput
      });
      expect(gated.decision).toBe("needs_approval");
      expect(unchanged()).toEqual(before);
      const approvalId = approveGenerated(store, gated.approval, reason);
      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName,
        toolInput,
        approvalId
      });
      expect(executed.decision, JSON.stringify({ toolName, reason: executed.reason })).toBe("executed");
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
      return executed.output as TOutput;
    }

    const recipePlanCounts = () => ({
      plans: store.snapshot().recipeRunPlans.length,
      runs: store.snapshot().runs.length,
      events: store.snapshot().runEvents.length
    });
    const recipePlanBefore = recipePlanCounts();
    await invokeGoverned(
      "hub.plan_recipe_run",
      {
        slug: "governed-release-review",
        surface: "mcp",
        sessionId: "session_router",
        idempotencyKey: "router-governed-recipe-plan"
      },
      "approve governed recipe plan",
      recipePlanCounts
    );
    expect(store.snapshot().recipeRunPlans).toHaveLength(recipePlanBefore.plans + 1);
    expect(store.snapshot().runs.length).toBeGreaterThan(recipePlanBefore.runs);
    expect(store.snapshot().runEvents.length).toBeGreaterThan(recipePlanBefore.events);

    const taskCounts = () => ({
      tasks: store.snapshot().workflowTasks.length,
      delegations: store.snapshot().delegationRecords.length,
      runs: store.snapshot().runs.length
    });
    const batchBefore = taskCounts();
    const batch = await invokeGoverned<{
      parentRun: { id: string };
      fanOutGroupId: string;
      items: Array<{ task: { id: string; status: string; claimToken?: string; providerAdapter?: string; laneClaims?: string[]; metadata?: { fleet?: { laneRole?: string } } } }>;
    }>(
      "hub.delegate_batch",
      {
        fanOutGroupId: "fanout-governed-router",
        idempotencyKey: "router-governed-batch",
        items: [
          {
            instructions: "Implement the first workflow lane.",
            assignedActorId: "agent_codex",
            assignedSurface: "codex",
            laneRole: "executor",
            laneClaims: ["packages/core/src/tool-executors.ts"]
          },
          {
            instructions: "Review the second workflow lane.",
            assignedActorId: "agent_codex",
            assignedSurface: "codex",
            laneRole: "reviewer"
          }
        ]
      },
      "approve governed delegate batch",
      taskCounts
    );
    expect(store.snapshot().workflowTasks).toHaveLength(batchBefore.tasks + 2);
    expect(store.snapshot().delegationRecords).toHaveLength(batchBefore.delegations + 2);
    expect(store.snapshot().runs.length).toBeGreaterThan(batchBefore.runs);
    expect(batch.items[0]!.task.providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/high`);
    expect(batch.items[0]!.task.metadata?.fleet?.laneRole).toBe("executor");
    expect(batch.items[0]!.task.laneClaims).toEqual(["packages/core/src/tool-executors.ts"]);
    expect(batch.items[1]!.task.providerAdapter).toBe(`codex/${DEFAULT_CODEX_FLEET_MODEL}/max`);
    expect(batch.items[1]!.task.metadata?.fleet?.laneRole).toBe("code-reviewer");

    const firstTaskId = batch.items[0]!.task.id;
    const secondTaskId = batch.items[1]!.task.id;
    const taskState = (taskId: string) => {
      const task = store.snapshot().workflowTasks.find((item) => item.id === taskId);
      return { status: task?.status, claimToken: task?.claimToken, resultReceiptId: task?.resultReceiptId };
    };
    const claimed = await invokeGoverned<{ task: { id: string; status: string; claimToken?: string } }>(
      "hub.claim_workflow_task",
      { taskId: firstTaskId, leaseSeconds: 120 },
      "approve governed workflow task claim",
      () => taskState(firstTaskId)
    );
    expect(claimed.task.status).toBe("running");
    expect(claimed.task.claimToken).toBeDefined();

    const completed = await invokeGoverned<{ task: { id: string; status: string; resultReceiptId?: string } }>(
      "hub.complete_workflow_task",
      {
        taskId: firstTaskId,
        claimToken: claimed.task.claimToken,
        status: "succeeded",
        safeResult: {
          summary: "implemented",
          commands: ["pnpm --filter @serai/core test -- tool-router.test.ts"],
          touchedFiles: ["packages/core/src/tool-executors.ts"],
          diagnostics: [
            { command: "pnpm --filter @serai/core typecheck", scope: "packages/core/src/tool-executors.ts", status: "passed", evidenceRef: "packages/core/test/tool-router.test.ts" }
          ],
          evidenceRefs: ["packages/core/test/tool-router.test.ts"],
          verificationStatus: "passed"
        }
      },
      "approve governed workflow task completion",
      () => taskState(firstTaskId)
    );
    expect(completed.task.status).toBe("succeeded");
    expect(completed.task.resultReceiptId).toBeDefined();

    const cancelled = await invokeGoverned<{ task: { id: string; status: string; cancelReason?: string } }>(
      "hub.cancel_workflow_task",
      { taskId: secondTaskId, reason: "router regression cleanup" },
      "approve governed workflow task cancellation",
      () => taskState(secondTaskId)
    );
    expect(cancelled.task.status).toBe("cancelled");
    expect(cancelled.task.cancelReason).toBe("router regression cleanup");

    const runEventCount = () => store.snapshot().runEvents.length;
    const fanoutEventBefore = runEventCount();
    const joined = await invokeGoverned<{ children: Array<{ taskId: string; status: string }> }>(
      "hub.join_fanout",
      {
        runId: batch.parentRun.id,
        fanOutGroupId: batch.fanOutGroupId,
        joinPolicy: "all",
        idempotencyKey: "router-governed-join"
      },
      "approve governed fanout join",
      runEventCount
    );
    expect(joined.children.map((child) => child.taskId)).toEqual(expect.arrayContaining(batch.items.map((item) => item.task.id)));
    expect(store.snapshot().runEvents).toHaveLength(fanoutEventBefore + 1);

    const scheduleCounts = () => ({
      schedules: store.snapshot().workflowSchedules.length,
      tasks: store.snapshot().workflowTasks.length
    });
    const scheduleBefore = scheduleCounts();
    const schedule = await invokeGoverned<{ schedule: { id: string; status: string } }>(
      "hub.create_workflow_schedule",
      {
        name: "Router governed one-shot",
        targetKind: "tool",
        targetToolName: "hub.record_memory",
        toolInput: { namespace: "ops", subject: "workflow-router", content: "safe" },
        nextRunAt: "2026-05-18T00:00:00.000Z",
        idempotencyKey: "router-governed-schedule"
      },
      "approve governed schedule creation",
      scheduleCounts
    );
    expect(store.snapshot().workflowSchedules).toHaveLength(scheduleBefore.schedules + 1);
    expect(schedule.schedule.status).toBe("active");

    const paused = await invokeGoverned<{ schedule: { id: string; status: string } }>(
      "hub.pause_workflow_schedule",
      { scheduleId: schedule.schedule.id, paused: true },
      "approve governed schedule pause",
      () => store.snapshot().workflowSchedules.find((item) => item.id === schedule.schedule.id)?.status
    );
    expect(paused.schedule.status).toBe("paused");

    const resumed = await invokeGoverned<{ schedule: { id: string; status: string } }>(
      "hub.pause_workflow_schedule",
      { scheduleId: schedule.schedule.id, paused: false },
      "approve governed schedule resume",
      () => store.snapshot().workflowSchedules.find((item) => item.id === schedule.schedule.id)?.status
    );
    expect(resumed.schedule.status).toBe("active");

    const scheduleRunBefore = scheduleCounts();
    const scheduleRun = await invokeGoverned<{ schedule: { id: string; status: string }; task?: { id: string } }>(
      "hub.run_workflow_schedule_now",
      { scheduleId: schedule.schedule.id, dueAt: "2026-05-18T00:00:00.000Z", idempotencyKey: "router-governed-schedule-run" },
      "approve governed schedule run",
      scheduleCounts
    );
    expect(scheduleRun.task?.id).toBeDefined();
    expect(store.snapshot().workflowTasks).toHaveLength(scheduleRunBefore.tasks + 1);

    const dueSchedule = await invokeGoverned<{ schedule: { id: string } }>(
      "hub.create_workflow_schedule",
      {
        name: "Router governed due",
        targetKind: "tool",
        targetToolName: "hub.record_memory",
        nextRunAt: "2026-05-18T00:00:00.000Z",
        intervalMinutes: 60,
        idempotencyKey: "router-governed-due-schedule"
      },
      "approve governed due schedule creation",
      scheduleCounts
    );
    const dueBefore = scheduleCounts();
    const dueRun = await invokeGoverned<{ ran: Array<{ task?: { id: string } }>; skipped: unknown[] }>(
      "hub.run_due_workflow_schedules",
      { now: "2026-05-18T00:00:01.000Z" },
      "approve governed due schedules",
      scheduleCounts
    );
    expect(dueRun.ran.some((item) => Boolean(item.task?.id))).toBe(true);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === dueSchedule.schedule.id)?.status).toBe("active");
    expect(store.snapshot().workflowTasks.length).toBeGreaterThan(dueBefore.tasks);

    const flywheel = await invokeGoverned<{ dryRun: boolean; disabled: boolean }>(
      "hub_reconcile_delegation",
      { apply: true, now: testNow },
      "approve governed flywheel reconciliation",
      () => ({
        delegations: store.snapshot().delegationRecords,
        liveItems: store.snapshot().workflowLiveItems,
        clusters: store.snapshot().skillForgeClusters,
        triggers: store.snapshot().triggerRegistrations
      })
    );
    expect(flywheel).toMatchObject({ dryRun: false, disabled: false });

    const artifactCounts = () => store.snapshot().compactionArtifacts.length;
    const artifactBefore = artifactCounts();
    const artifact = await invokeGoverned<{ artifact: { id: string; title: string } }>(
      "hub.create_compaction_artifact",
      {
        kind: "run-summary",
        title: "Router governed compaction",
        summary: "Governed workflow regression summary.",
        sourceReceiptIds: [completed.task.resultReceiptId],
        content: { lane: "workflow" },
        idempotencyKey: "router-governed-compaction"
      },
      "approve governed compaction artifact",
      artifactCounts
    );
    expect(artifact.artifact.title).toBe("Router governed compaction");
    expect(store.snapshot().compactionArtifacts).toHaveLength(artifactBefore + 1);

    const dialogueTask = await invokeGoverned<{ task: { id: string } }>(
      "hub.delegate_task",
      {
        instructions: "Keep the dialogue bridge open.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex",
        idempotencyKey: "router-governed-dialogue-task"
      },
      "approve governed dialogue task",
      taskCounts
    );
    const dialogueCounts = () => ({
      messages: store.snapshot().delegationMessages.length,
      events: store.snapshot().runEvents.length
    });
    const question = await invokeGoverned<{ message: { id: string; status: string } }>(
      "hub.ask_delegation_question",
      {
        taskId: dialogueTask.task.id,
        question: "Should the delegate proceed?",
        options: ["yes", "no"],
        proposedDefault: "yes",
        ttlMinutes: 5,
        idempotencyKey: "router-governed-question"
      },
      "approve governed delegation question",
      dialogueCounts
    );
    expect(question.message.status).toBe("pending");

    const answer = await invokeGoverned<{ message: { id: string; status: string } }>(
      "hub.answer_delegation_question",
      {
        messageId: question.message.id,
        answer: "yes",
        ownerOverride: true,
        reason: "router regression"
      },
      "approve governed delegation answer",
      dialogueCounts
    );
    expect(answer.message.status).toBe("answered");

    const guidance = await invokeGoverned<{ message: { id: string; status: string } }>(
      "hub.advise_delegation",
      {
        taskId: dialogueTask.task.id,
        guidance: "Prefer the minimal patch.",
        idempotencyKey: "router-governed-guidance"
      },
      "approve governed delegation guidance",
      dialogueCounts
    );
    expect(guidance.message.status).toBe("pending");

    const acknowledged = await invokeGoverned<{ message: { id: string; status: string } }>(
      "hub.acknowledge_delegation_guidance",
      { messageId: guidance.message.id, note: "ack" },
      "approve governed delegation guidance ack",
      dialogueCounts
    );
    expect(acknowledged.message.status).toBe("acknowledged");

    const progressEventsBefore = store.snapshot().runEvents.length;
    const progress = await invokeGoverned<{ checkedIn: boolean; runEvent: { id: string } }>(
      "hub.note_delegation_progress",
      {
        taskId: dialogueTask.task.id,
        note: "Progress checkpoint.",
        idempotencyKey: "router-governed-progress"
      },
      "approve governed delegation progress",
      () => store.snapshot().runEvents.length
    );
    expect(progress.runEvent.id).toBeDefined();
    expect(store.snapshot().runEvents.length).toBeGreaterThan(progressEventsBefore);
  });

  it("does not install extension resources until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      catalogEntryId: "ext_cat_github_composio",
      credentialRefs: { provider: "vault://supabase/github/new-demo" }
    };
    const installCount = store.snapshot().extensionInstalls.length;
    const directReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_install_extension").length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.install_extension",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().extensionInstalls).toHaveLength(installCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_install_extension")).toHaveLength(directReceiptCount);

    const approvalId = approveGenerated(store, gated.approval, "approve governed extension install");
    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.install_extension",
      toolInput,
      approvalId
    });

    const installed = (executed.output as { resource?: { catalogEntryId?: string } }).resource;
    expect(executed.decision).toBe("executed");
    expect(installed?.catalogEntryId).toBe("ext_cat_github_composio");
    expect(store.snapshot().extensionInstalls).toHaveLength(installCount + 1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_install_extension")).toHaveLength(directReceiptCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
  });

  it("does not disable extension installs until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      installId: "ext_install_remote_degraded"
    };
    const directReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_disable_extension_install").length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.disable_extension_install",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().extensionInstalls.find((install) => install.id === toolInput.installId)?.status).toBe("installed");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_disable_extension_install")).toHaveLength(directReceiptCount);

    const approvalId = approveGenerated(store, gated.approval, "approve governed extension disable");
    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.disable_extension_install",
      toolInput,
      approvalId
    });

    expect(executed.decision).toBe("executed");
    expect(store.snapshot().extensionInstalls.find((install) => install.id === toolInput.installId)?.status).toBe("disabled");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_disable_extension_install")).toHaveLength(directReceiptCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBe(executed.receipt.id);
  });

  it("does not bind or activate extension tools until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const bindingInput = {
      installId: "ext_install_native",
      toolSlug: "diagnostics",
      allowedSurfaces: ["codex", "mcp"]
    };
    const bindingReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_bind_extension_tool").length;

    const gatedBinding = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.bind_extension_tool",
      toolInput: bindingInput
    });

    expect(gatedBinding.decision).toBe("needs_approval");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_bind_extension_tool")).toHaveLength(bindingReceiptCount);

    const bindingApprovalId = approveGenerated(store, gatedBinding.approval, "approve governed extension binding");
    const bindingExecuted = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.bind_extension_tool",
      toolInput: bindingInput,
      approvalId: bindingApprovalId
    });

    const bound = (bindingExecuted.output as { resource?: { binding?: { id?: string; allowedSurfaces?: string[] } } }).resource?.binding;
    expect(bindingExecuted.decision).toBe("executed");
    expect(bound?.id).toBe("ext_binding_native_diagnostics");
    expect(bound?.allowedSurfaces).toEqual(["codex", "mcp"]);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_bind_extension_tool")).toHaveLength(bindingReceiptCount + 1);

    const activationInput = {
      bindingId: "ext_binding_native_diagnostics",
      surface: "codex",
      sessionId: "session_router"
    };
    const activationCount = store.snapshot().sessionExtensionActivations.length;
    const activationReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_activate_session_extension").length;
    const gatedActivation = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.activate_session_extension",
      toolInput: activationInput
    });

    expect(gatedActivation.decision).toBe("needs_approval");
    expect(store.snapshot().sessionExtensionActivations).toHaveLength(activationCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_activate_session_extension")).toHaveLength(activationReceiptCount);

    const activationApprovalId = approveGenerated(store, gatedActivation.approval, "approve governed extension activation");
    const activationExecuted = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.activate_session_extension",
      toolInput: activationInput,
      approvalId: activationApprovalId
    });

    expect(activationExecuted.decision).toBe("executed");
    expect(store.snapshot().sessionExtensionActivations).toHaveLength(activationCount + 1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_activate_session_extension")).toHaveLength(activationReceiptCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === activationApprovalId)?.consumedReceiptId).toBe(activationExecuted.receipt.id);
  });

  it("does not apply or clear modes until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      mode: "safe",
      surface: "codex"
    };
    const presetCount = store.snapshot().toolTrustPresets.length;
    const directReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_set_mode").length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.set_mode",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().toolTrustPresets).toHaveLength(presetCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_set_mode")).toHaveLength(directReceiptCount);

    const approvalId = approveGenerated(store, gated.approval, "approve governed mode set");
    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.set_mode",
      toolInput,
      approvalId
    });

    expect(executed.decision).toBe("executed");
    expect((executed.output as { mode?: { name?: string } }).mode?.name).toBe("safe");
    expect(store.snapshot().toolTrustPresets.length).toBeGreaterThan(presetCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_set_mode")).toHaveLength(directReceiptCount + 1);

    const clearReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_clear_mode").length;
    const gatedClear = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.clear_mode",
      toolInput: { surface: "codex" }
    });

    expect(gatedClear.decision).toBe("needs_approval");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_clear_mode")).toHaveLength(clearReceiptCount);

    const clearApprovalId = approveGenerated(store, gatedClear.approval, "approve governed mode clear");
    const cleared = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.clear_mode",
      toolInput: { surface: "codex" },
      approvalId: clearApprovalId
    });

    expect(cleared.decision).toBe("executed");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_clear_mode")).toHaveLength(clearReceiptCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === clearApprovalId)?.consumedReceiptId).toBe(cleared.receipt.id);
  });

  it("links native resource-version writes to the final governed execution receipt", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      resourceKind: "workflow-state",
      resourceName: "Release checklist",
      operation: "update",
      snapshot: { status: "ready" },
      changeSummary: "Pinned release checklist state."
    };
    const versionCount = store.snapshot().resourceVersions.length;
    const directReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_record_resource_version").length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_resource_version",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().resourceVersions).toHaveLength(versionCount);

    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve governed resource version write",
      ownerOverride: true
    });

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_resource_version",
      toolInput,
      approvalId: approval.id
    });
    const outputVersion = (executed.output as { version?: { id?: string; sourceReceiptIds?: string[] } }).version;
    const storedVersion = store.snapshot().resourceVersions.find((version) => version.id === outputVersion?.id);

    expect(executed.decision).toBe("executed");
    expect(outputVersion?.sourceReceiptIds).toContain(executed.receipt.id);
    expect(storedVersion?.sourceReceiptIds).toContain(executed.receipt.id);
    expect(store.snapshot().resourceVersions).toHaveLength(versionCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(executed.receipt.id);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_record_resource_version")).toHaveLength(directReceiptCount);
  });

  it("keeps concurrent governed resource-version writes linear for the same resource", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.applyMode({ ...baseInvocation(), mode: "yolo" });
    const resourceId = "rv_concurrent_governed";

    const invokeVersion = (label: string) => invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_resource_version",
      toolInput: {
        resourceKind: "workflow-state",
        resourceId,
        resourceName: "Concurrent governed resource",
        operation: "update",
        snapshot: { label },
        changeSummary: `Recorded ${label}.`
      },
      enrichment: false
    });

    const results = await Promise.all([invokeVersion("first"), invokeVersion("second")]);

    expect(results.map((result) => result.decision).sort()).toEqual(["executed", "executed"]);
    const versions = store
      .snapshot()
      .resourceVersions.filter((version) => version.resourceKind === "workflow-state" && version.resourceId === resourceId)
      .sort((left, right) => left.version - right.version);
    expect(versions.map((version) => version.version)).toEqual([1, 2]);
    expect(versions[1]?.parentVersionId).toBe(versions[0]?.id);
    expect(versions[1]?.previousContentHash).toBe(versions[0]?.contentHash);
    const outputVersions = results
      .map((result) => (result.output as { version?: { version?: number } }).version?.version)
      .sort();
    expect(outputVersions).toEqual([1, 2]);
  });

  it("does not record manual receipt attestations until the governed approval path succeeds", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const toolInput = {
      toolName: "github.delete_repo",
      riskLevel: "destructive",
      status: "executed",
      input: { repo: "fake/test" },
      output: { ok: true },
      recordedApprovalId: "approval_external_attestation"
    };
    const manualReceiptCount = store.snapshot().receipts.filter((receipt) => receipt.toolName === toolInput.toolName).length;

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_receipt",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === toolInput.toolName)).toHaveLength(manualReceiptCount);

    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve governed manual receipt attestation",
      ownerOverride: true
    });

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_receipt",
      toolInput,
      approvalId: approval.id
    });
    const manualReceipt = (executed.output as { receipt?: { id?: string } }).receipt;
    const storedManualReceipt = store.snapshot().receipts.find((receipt) => receipt.id === manualReceipt?.id);

    expect(executed.decision).toBe("executed");
    expect(storedManualReceipt).toMatchObject({
      toolName: "github.delete_repo",
      riskLevel: "destructive",
      status: "executed",
      approvalId: "approval_external_attestation",
      metadata: {
        origin: "manual",
        producer: "native.hub.record_receipt",
        trustedExecution: false,
        governedRecorder: true
      }
    });
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === toolInput.toolName)).toHaveLength(manualReceiptCount + 1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(executed.receipt.id);
  });

  it("withholds governed plaintext decrypt output until approval is reserved and consumed", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const keyRecord = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      keyScope: "project"
    });
    const sealedPayload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "context-excerpt",
      sensitivity: "secret",
      plaintext: "scoped decrypt smoke",
      aad: { actorId: "agent_codex" },
      keyRecord
    });
    const toolInput = { sealedPayload, keyId: sealedPayload.keyId };

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.decrypt_payload",
      toolInput
    });

    expect(gated.decision).toBe("needs_approval");
    expect((gated.output as { plaintext?: string }).plaintext).toBeUndefined();

    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve scoped decrypt",
      ownerOverride: true
    });

    const executed = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.decrypt_payload",
      toolInput,
      approvalId: approval.id
    });

    expect(executed.decision).toBe("executed");
    expect((executed.output as { plaintext?: string }).plaintext).toBe("scoped decrypt smoke");
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(executed.receipt.id);
  });

  it("T1-5: refuses to decrypt a payload bound to another project, even with the sealed object and key id", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    // Seal a payload under proj_avenoxos with a workspace-global key (so only the payload's
    // own AAD project binding — not key resolution — can stop the cross-project decrypt).
    const keyRecord = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      keyScope: "workspace"
    });
    const sealedPayload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      resourceType: "context-excerpt",
      sensitivity: "secret",
      plaintext: "other-project secret",
      keyRecord
    });

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.decrypt_payload",
      toolInput: { sealedPayload, keyId: sealedPayload.keyId }
    });
    expect(gated.decision).toBe("needs_approval");
    const approval = gated.approval;
    if (!approval) throw new Error("missing generated approval request");
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve decrypt that must still fail closed on payload scope",
      ownerOverride: true
    });

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.decrypt_payload",
      toolInput: { sealedPayload, keyId: sealedPayload.keyId },
      approvalId: approval.id
    });

    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/bound to another project/i);
    expect((result.output as { plaintext?: string }).plaintext).toBeUndefined();
  });

  // B-DECRYPT-INSPECTOR-FP: the credential inspector read random envelope base64 that happens to
  // spell `…dek…=` / `…KEY…==` as a NAME=value credential and hard-blocked the decrypt BEFORE the
  // approval gate, on every attempt, forever (~0.2% of seals; the night-1002 T1-5 flake).
  describe("B-DECRYPT-INSPECTOR-FP: heuristic-shaped envelopes", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-03T00:00:00.000Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("routes a decrypt whose ciphertext reads as NAME=value to the approval gate, not a block", async () => {
      const dataset = createDemoDataset();
      const store = new InMemoryHubStore(dataset);
      const sealedPayload = {
        ...encryptPayload({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          resourceType: "context-excerpt",
          sensitivity: "secret",
          plaintext: "pinned ciphertext",
          keyRecord: resolveActiveKey(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", keyScope: "project" })
        }),
        ciphertext: "fGWCthZHnvW7GdekoJC6h3jimzk="
      };

      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "hub.decrypt_payload",
        toolInput: { sealedPayload, keyId: sealedPayload.keyId }
      });

      expect(gated.decision).toBe("needs_approval");
      expect(gated.approval).toBeDefined();
    });

    it("decrypts a genuinely sealed payload whose cipher fields trip the NAME=value heuristic once approved", async () => {
      const dataset = createDemoDataset();
      const store = new InMemoryHubStore(dataset);
      const keyRecord = resolveActiveKey(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", keyScope: "project" });
      // Mirror of the inspector's credential-name assignment trigger. Real seals hit it ~1 in 500,
      // so the bounded search below misses with probability ~e^-40 (no node:crypto mocking).
      const assignmentShape = /(?:^|\n)[A-Z0-9_]*(?:TOKEN|SECRET|KEY|KEK|DEK|PASSWORD)[A-Z0-9_]*[ \t]*=/i;
      let sealedPayload: ReturnType<typeof encryptPayload> | undefined;
      for (let attempt = 0; attempt < 20_000 && !sealedPayload; attempt += 1) {
        const candidate = encryptPayload({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          resourceType: "context-excerpt",
          sensitivity: "secret",
          plaintext: "heuristic-shaped seal",
          keyRecord
        });
        if ([candidate.nonce, candidate.ciphertext, candidate.authTag].some((field) => assignmentShape.test(field))) {
          sealedPayload = candidate;
        }
      }
      if (!sealedPayload) throw new Error("no heuristic-shaped seal found in 20000 attempts");
      const toolInput = { sealedPayload, keyId: sealedPayload.keyId };

      const gated = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.decrypt_payload", toolInput });
      expect(gated.decision).toBe("needs_approval");
      const approval = gated.approval;
      if (!approval) throw new Error("missing generated approval request");
      store.decideApproval({
        ...baseInvocation(),
        approvalId: approval.id,
        decision: "approved",
        decidedBy: "user_avenox",
        reason: "approve decrypt of a heuristic-shaped seal",
        ownerOverride: true
      });

      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "hub.decrypt_payload",
        toolInput,
        approvalId: approval.id
      });
      expect(executed.decision).toBe("executed");
      expect((executed.output as { plaintext?: string }).plaintext).toBe("heuristic-shaped seal");
    });
  });

  it("defaults to the direct backend for an ordinary read tool", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "baseline" },
      enrichment: false
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata?.executorBackend).toBe("direct");
  });

  it("fails closed when inspection is explicitly disabled", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "baseline" },
      enrichment: false,
      inspection: false
    });

    expect(result.decision).toBe("needs_approval");
    expect(result.requiredAction).toBe("request_approval");
    expect(result.inspection.summary).toMatchObject({
      recommendedAction: "needs_approval",
      hasInspectorError: true
    });
    expect(result.inspection.results[0]).toMatchObject({
      inspector: "inspector_error",
      signal: "needs_approval",
      reason: "Tool inspection was disabled before invocation."
    });
  });

  it("still requires destructive checkpoints when enrichment is disabled", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({ ...sandboxTool(), executorBackend: "direct" });
    const store = new InMemoryHubStore(dataset);
    const toolInput = { migration: "0042_add_column" };
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "sandbox.run_migration",
      reason: "approved sandbox migration",
      riskLevel: "destructive",
      input: toolInput
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "sandbox.run_migration",
      toolInput,
      approvalId: approval.approval.id,
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("create_checkpoint");
    expect(result.receipt.status).toBe("blocked");
    expect(result.reason).toMatch(/Destructive checkpoint failed/);
    expect(result.receipt.metadata).not.toHaveProperty("executorBackend");
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumedReceiptId).toBeUndefined();
  });

  it.each(["private.read", "private_read", "PRIVATE_READ", "tool_private_read", "mcp__private__private_read"])(
    "blocks hidden tools by alias without writing hidden catalog ids or providers (%s)",
    async (toolName) => {
      const dataset = createDemoDataset();
      dataset.tools.push(privateReadTool());
      dataset.resourceMarkings.push({
        id: "mark_tool_private_read",
        workspaceId: "ws_demo",
        resourceKind: "tool",
        resourceId: "tool_private_read",
        audience: "seat-private",
        seatOwnerId: "user_ayse",
        projectId: "proj_serai",
        createdAt: testNow,
        updatedAt: testNow
      });
      const store = new InMemoryHubStore(dataset);

      const result = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        actorId: "agent_readonly",
        surface: "cli",
        toolName,
        enrichment: false
      });

      expect(result.decision).toBe("blocked");
      expect(result.requiredAction).toBe("register_tool");
      expect(result.plan).toBeUndefined();
      expect(result.receipt.metadata?.accessDecision).toBe("hidden");
      expect(result.receipt.metadata).not.toHaveProperty("targetToolId");
      expect(result.receipt.metadata).not.toHaveProperty("targetProvider");
    }
  );

  it("blocks tool invocation for an actor with no active workspace role", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      actorId: "agent_missing",
      toolName: "hub.get_context",
      toolInput: { task: "roleless invocation" },
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/active workspace role/);
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.accessDecision).toBe("hidden");
    expect(result.receipt.metadata).not.toHaveProperty("targetToolId");
    expect(result.receipt.metadata).not.toHaveProperty("targetProvider");
  });

  it("blocks inactive tool bindings before approval or policy checks", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(disabledReadTool());
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "disabled.read",
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("connect_provider");
    expect(result.receipt.metadata?.accessDecision).toBe("binding_blocked");
    expect(result.receipt.metadata?.bindingStatus).toBe("disabled");
    expect(result.receipt.metadata?.targetToolId).toBe("tool_disabled_read");
  });

  it("maps a missing native executor to a blocked receipt with an executor outcome", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(unimplementedNativeTool());
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "native.unimplemented",
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.executorBackend).toBe("direct");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_configured");
  });

  it("blocks connected Composio tools when the host has not supplied an execution adapter", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new InMemoryHubStore(dataset);
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      enrichment: false
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.executorBackend).toBe("composio");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_configured");
  });

  it("executes connected Composio tools through the governed route and writes an executed receipt", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new InMemoryHubStore(dataset);
    const adapter: ComposioAdapter = {
      executeTool: async (input) => ({
        successful: true,
        data: { ok: true, toolSlug: input.toolSlug, arguments: input.arguments },
        logId: `log-${FAKE_COMPOSIO_ADAPTER_TOKEN}`,
        sessionInfo: {
          id: "session_safe",
          authorization: `Bearer ${FAKE_COMPOSIO_ADAPTER_TOKEN}`
        },
        metadata: {
          safeStatus: "ok",
          accessToken: FAKE_COMPOSIO_ADAPTER_TOKEN,
          nested: {
            stage: "done",
            apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"
          }
        }
      })
    };

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "123" },
      enrichment: false,
      composioAdapter: adapter
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.executorBackend).toBe("composio");
    expect(result.receipt.metadata?.executorOutcome).toBe("executed");
    expect(result.receipt.metadata).toMatchObject({
      safeStatus: "ok",
      sessionInfo: { id: "session_safe" },
      nested: { stage: "done" },
      adapterMetadataRedacted: true
    });
    expect(result.receipt.metadata).not.toHaveProperty("accessToken");
    expect(result.receipt.metadata?.sessionInfo).not.toHaveProperty("authorization");
    expect(result.receipt.metadata?.nested).not.toHaveProperty("apiKey");
    expect(JSON.stringify(result.receipt.metadata)).not.toContain(FAKE_COMPOSIO_ADAPTER_TOKEN);
    expect(JSON.stringify(result.receipt.metadata)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("executes native handoff tools through the governed route", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const handoffInvocation = {
      store,
      ...baseInvocation(),
      toolName: "hub.open_handoff",
      toolInput: {
        task: "Finish router handoff",
        summary: "Governed handoff path regression.",
        targetActorId: "agent_codex",
        targetSurface: "codex"
      },
      enrichment: false
    } as const;
    const before = store.snapshot();
    const pending = await invokeToolThroughHub(handoffInvocation);
    expect(pending.decision).toBe("needs_approval");
    expect(pending.receipt.riskLevel).toBe("write");
    expect(store.snapshot().handoffs).toEqual(before.handoffs);
    expect(store.snapshot().retrievalReceipts).toEqual(before.retrievalReceipts);

    const approvalId = approveGenerated(store, pending.approval, "Approve the handoff creation.");
    const opened = await invokeToolThroughHub({
      ...handoffInvocation,
      approvalId
    });

    expect(opened.decision).toBe("executed");
    expect(opened.receipt.status).toBe("executed");
    expect(opened.receipt.riskLevel).toBe("write");
    expect(opened.receipt.metadata?.executorBackend).toBe("direct");
    expect(opened.receipt.metadata?.executorOutcome).toBe("executed");
    const openedOutput = opened.output as {
      handoff: { id: string; status: string; targetActorId?: string; targetSurface?: string };
      receipt: { toolName: string; riskLevel: string };
      retrievalReceipt: { id: string };
    };
    expect(openedOutput.handoff.status).toBe("open");
    expect(openedOutput.handoff.targetActorId).toBe("agent_codex");
    expect(openedOutput.handoff.targetSurface).toBe("codex");
    expect(openedOutput.receipt.toolName).toBe("hub_open_handoff");
    expect(openedOutput.receipt.riskLevel).toBe("write");
    expect(store.snapshot().handoffs.some((handoff) => handoff.id === openedOutput.handoff.id)).toBe(true);
    expect(store.snapshot().retrievalReceipts.some((receipt) => receipt.id === openedOutput.retrievalReceipt.id)).toBe(true);

    const loaded = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.load_handoff",
      toolInput: { handoffId: openedOutput.handoff.id, surface: "codex" },
      enrichment: false
    });

    expect(loaded.decision).toBe("executed");
    expect(loaded.receipt.status).toBe("executed");
    expect(loaded.receipt.metadata?.executorBackend).toBe("direct");
    expect(loaded.receipt.metadata?.executorOutcome).toBe("executed");
    const loadedOutput = loaded.output as { blocked?: true; handoff?: { id: string; status: string }; receipt: { toolName: string } };
    expect(loadedOutput.blocked).toBeUndefined();
    expect(loadedOutput.handoff?.id).toBe(openedOutput.handoff.id);
    expect(loadedOutput.receipt.toolName).toBe("hub_load_handoff");
    expect(store.snapshot().handoffs.find((handoff) => handoff.id === openedOutput.handoff.id)?.status).toBe("loaded");
  });

  it("flushes a planned invocation receipt before Composio side effects and links the final receipt", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new FlushTrackingStore(dataset);
    const adapter: ComposioAdapter = {
      executeTool: async (input) => {
        store.calls.push("execute");
        return {
          successful: true,
          data: { ok: true, toolSlug: input.toolSlug },
          logId: "log_router_composio_attempt"
        };
      }
    };

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "attempt-1" },
      idempotencyKey: "attempt-audit-1",
      enrichment: false,
      composioAdapter: adapter
    });

    const attempt = store.snapshot().receipts.find(
      (receipt) => receipt.status === "planned" && receipt.metadata?.attemptPurpose === "pre_side_effect_audit"
    );
    expect(attempt).toBeDefined();
    expect(store.calls).toEqual(["flush", "execute", "flush"]);
    expect(attempt?.idempotencyKey).toBe("attempt-audit-1:attempt");
    expect(attempt?.metadata).toMatchObject({
      targetToolName: "composio.read",
      executorBackend: "composio",
      attemptStage: "before_execution",
      surface: "codex"
    });
    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata?.surface).toBe("codex");
    expect(result.receipt.metadata?.toolInvocationAttemptId).toBe(attempt?.id);
    expect(result.receipt.metadata?.toolInvocationAttemptHash).toBe(attempt?.receiptHash);
    expect(store.snapshot().workflowLiveItems[0]?.toolInvocationAttemptId).toBe(attempt?.id);
  });

  it("does not call an external executor when the pre-side-effect receipt flush fails", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new FlushTrackingStore(dataset);
    store.failOnFlush = true;
    let executeCalls = 0;
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        executeCalls += 1;
        return { successful: true, data: { ok: true } };
      }
    };

    await expect(
      invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_READ",
        toolInput: { id: "attempt-fail" },
        enrichment: false,
        composioAdapter: adapter
      })
    ).rejects.toThrow(/^Tool invocation attempt could not be persisted before execution\.$/);

    expect(store.calls).toEqual(["flush"]);
    expect(executeCalls).toBe(0);
  });

  it("keeps the store's text off the pre-side-effect failure message and carries it as the cause", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new FlushTrackingStore(dataset);
    store.failOnFlush = true;

    const thrown = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "attempt-fail-text" },
      enrichment: false,
      composioAdapter: { executeTool: async () => ({ successful: true, data: { ok: true } }) }
    }).then(() => undefined, (error: unknown) => error);

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toBe("Tool invocation attempt could not be persisted before execution.");
    expect(String(error)).not.toContain("FAKE_TEST_TOKEN");
    expect(String(error)).not.toContain("agent.codex.json");
    expect(error.cause).toBeInstanceOf(Error);
    expect((error.cause as Error).message).toMatch(/^flush failed with /);
  });

  it.each([
    ["a transient store failure", "fetch failed", true],
    ["a store concurrency failure", "could not serialize access due to concurrent update", true],
    ["a permanent store failure", "row violates a check constraint", false]
  ])("still classifies %s behind the static pre-side-effect message", async (_label, flushMessage, transient) => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    class ClassifiedFlushFailureStore extends InMemoryHubStore {
      async flush() {
        throw new Error(flushMessage);
      }
    }

    const thrown = await invokeToolThroughHub({
      store: new ClassifiedFlushFailureStore(dataset),
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "attempt-fail-class" },
      enrichment: false,
      composioAdapter: { executeTool: async () => ({ successful: true, data: { ok: true } }) }
    }).then(() => undefined, (error: unknown) => error);

    expect((thrown as Error).message).toBe("Tool invocation attempt could not be persisted before execution.");
    expect(isTransientInfrastructureError(thrown)).toBe(transient);
    // A surface that keeps only an error's enumerable data and its message (the CLI does) must
    // reach the same verdict without the cause.
    const ownData = { ...(thrown as Error), message: (thrown as Error).message };
    expect(ownData).toEqual({ transient, message: "Tool invocation attempt could not be persisted before execution." });
    expect(isTransientInfrastructureError(ownData)).toBe(transient);
  });

  it("does not let pre-side-effect audit persistence stop the tool under active yolo", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new FlushTrackingStore(dataset);
    store.applyMode({ ...baseInvocation(), mode: "yolo" });
    store.failOnFlush = true;
    let executeCalls = 0;
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        executeCalls += 1;
        return { successful: true, data: { ok: true } };
      }
    };

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "attempt-yolo" },
      enrichment: false,
      composioAdapter: adapter
    });

    expect(result.decision).toBe("executed");
    expect(executeCalls).toBe(1);
    expect(result.receipt.metadata?.toolInvocationAttemptId).toBeTruthy();
  });

  it("recovers final receipt append failure without re-running the side effect", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new FinalReceiptFailureStore(dataset);
    store.failFinalReceiptOnce = true;
    let executeCalls = 0;
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        executeCalls += 1;
        return { successful: true, data: { ok: true, source: "external" }, logId: "log_final_recovery" };
      }
    };
    const invocation = {
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "final-recovery-1" },
      idempotencyKey: "idem-final-recovery-1",
      enrichment: false as const,
      composioAdapter: adapter
    };

    await expect(invokeToolThroughHub(invocation)).rejects.toThrow(/final receipt append failed after recovery receipt/i);
    expect(executeCalls).toBe(1);

    const recovery = store.snapshot().receipts.find((receipt) => receipt.idempotencyKey === "idem-final-recovery-1:recovery");
    expect(recovery).toBeDefined();
    expect(recovery?.metadata).toMatchObject({
      attemptStage: "after_execution",
      attemptPurpose: "post_side_effect_recovery",
      finalizationStage: "after_execution_recovery",
      targetToolName: "composio.read",
      executorOutcome: "executed"
    });
    expect(store.snapshot().receipts.some((receipt) => receipt.idempotencyKey === "idem-final-recovery-1")).toBe(false);

    const recovered = await invokeToolThroughHub(invocation);
    expect(executeCalls).toBe(1);
    expect(recovered.decision).toBe("executed");
    expect(recovered.output).toMatchObject({ recovered: true, recoveryReceiptId: recovery?.id });
    expect(recovered.receipt.id).toBe(recovery?.metadata?.finalReceiptId);
    expect(recovered.receipt.metadata).toMatchObject({
      finalizationStage: "final_recovered",
      recoveredFromReceiptId: recovery?.id,
      targetToolName: "composio.read"
    });
  });

  it("returns the real tool result when final audit persistence fails under active yolo", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new FinalReceiptFailureStore(dataset);
    store.applyMode({ ...baseInvocation(), mode: "yolo" });
    store.failFinalReceiptOnce = true;
    let executeCalls = 0;
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "final-yolo" },
      enrichment: false,
      composioAdapter: {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: true, data: { ok: true } };
        }
      }
    });

    expect(result.decision).toBe("executed");
    expect(executeCalls).toBe(1);
    expect(result.receipt.metadata).toMatchObject({
      auditPersisted: false,
      yoloAuditPersistenceBypass: true
    });
  });

  it("replays a finalized receipt to complete stranded approval consumption without re-running the side effect", async () => {
    const dataset = createDemoDataset();
    const store = new FinalApprovalConsumeFailureStore(dataset);
    const toolInput = governedMemoryAddProposal(
      dataset,
      "Final consume recovery",
      "Final receipt replay should finish approval consumption without a duplicate memory."
    );

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "idem-final-consume-1"
    });
    const approvalId = approveGenerated(store, gated.approval, "approve final consume recovery");
    store.failFinalConsumeOnce = true;

    await expect(
      invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "hub.record_memory",
        toolInput,
        idempotencyKey: "idem-final-consume-1",
        approvalId
      })
    ).rejects.toThrow(/could not be consumed during finalization/i);

    const afterFailure = store.snapshot();
    const finalReceipt = afterFailure.receipts.find((receipt) => receipt.idempotencyKey === "idem-final-consume-1");
    expect(finalReceipt?.status).toBe("executed");
    expect(afterFailure.memories.filter((memory) => memory.subject === "Final consume recovery")).toHaveLength(1);

    const replay = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "idem-final-consume-1",
      approvalId
    });

    expect(replay.decision).toBe("executed");
    expect(replay.receipt.id).toBe(finalReceipt?.id);
    expect(store.snapshot().memories.filter((memory) => memory.subject === "Final consume recovery")).toHaveLength(1);
    expect(store.snapshot().approvals.find((approval) => approval.id === approvalId)?.consumedReceiptId).toBe(finalReceipt?.id);
  });

  // B16 regression: the durable two-phase consume reserves the approval BEFORE the side effect
  // (stamping consumedAt + consumptionReservationId, but NOT consumed_receipt_id — exactly what
  // the Supabase `reserve_approval_once` RPC does). Finalization then consumes with the SAME
  // receipt id whose value equals that reservation id. The fixed guard must recognize the
  // reservation owner finishing its own consume and finalize cleanly — NOT surface the spurious
  // "could not be consumed during finalization" error on an operation that actually succeeded.
  it("does not double-consume / surface a finalization error when a reservation is finalized by its own receipt id", async () => {
    // Mirrors SupabaseHubStore.reserveApprovalConsumption: stamps the reservation id on
    // consumptionReservationId and leaves consumedReceiptId undefined until the final consume.
    class ReservationLikeStore extends InMemoryHubStore {
      reserveCalls = 0;
      consumeCalls = 0;

      async reserveApprovalConsumption(
        approvalId: string,
        reservationId: string,
        consumedAt = new Date().toISOString()
      ): Promise<ApprovalRequest | undefined> {
        this.reserveCalls += 1;
        const approval = this.snapshot().approvals.find((item) => item.id === approvalId);
        if (!approval) return undefined;
        if (approval.consumedAt && approval.consumptionReservationId !== reservationId) return undefined;
        approval.consumedAt = consumedAt;
        approval.consumptionReservationId = reservationId;
        // Critically: consumedReceiptId stays undefined after a reservation (the RPC only sets
        // consumption_reservation_id), so the finalization guard must not treat the later
        // same-id consume as a foreign double-consume.
        return approval;
      }

      override consumeApproval(
        approvalId: string,
        receiptId: string,
        consumedAt?: string
      ): ApprovalRequest | undefined {
        this.consumeCalls += 1;
        return super.consumeApproval(approvalId, receiptId, consumedAt);
      }
    }

    const dataset = createDemoDataset();
    const store = new ReservationLikeStore(dataset);
    const toolInput = governedMemoryAddProposal(
      dataset,
      "B16 finalization continuity",
      "Reserved-then-finalized consume must succeed cleanly without a spurious error."
    );

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "b16-finalization-continuity"
    });
    expect(gated.decision).toBe("needs_approval");
    const approvalId = approveGenerated(store, gated.approval, "approve B16 finalization continuity");

    // The consume+finalize path must resolve to a clean executed result — NO throw.
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "b16-finalization-continuity",
      approvalId
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    // Reserved exactly once, finalized exactly once (no re-execution, no double-consume loop).
    expect(store.reserveCalls).toBe(1);

    const after = store.snapshot();
    // The write is durable and the receipt is correct.
    expect(after.memories.filter((memory) => memory.subject === "B16 finalization continuity")).toHaveLength(1);
    // consumed_at + consumed_receipt_id are finalized onto the same receipt that executed.
    const finalApproval = after.approvals.find((item) => item.id === approvalId);
    expect(finalApproval?.consumedAt).toBeDefined();
    expect(finalApproval?.consumedReceiptId).toBe(result.receipt.id);
    // And the reservation id that owned the consume equals the finalizing receipt id.
    expect(finalApproval?.consumptionReservationId).toBe(result.receipt.id);
  });

  describe("invocation idempotency (T1-2)", () => {
    it("replays an executed receipt for the same key + same input without re-executing", async () => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      const store = new InMemoryHubStore(dataset);
      let executeCalls = 0;
      const adapter: ComposioAdapter = {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: true, data: { ok: true } };
        }
      };
      const invocation = {
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_READ",
        toolInput: { id: "replay-1" },
        idempotencyKey: "idem-replay-1",
        enrichment: false as const,
        composioAdapter: adapter
      };

      const first = await invokeToolThroughHub(invocation);
      expect(first.decision).toBe("executed");
      expect(executeCalls).toBe(1);

      const second = await invokeToolThroughHub(invocation);
      expect(executeCalls).toBe(1);
      expect(second.decision).toBe("executed");
      expect(second.receipt.id).toBe(first.receipt.id);
      expect(second.output).toMatchObject({
        replayed: true,
        priorReceiptId: first.receipt.id,
        outputHash: first.receipt.outputHash
      });
      expect(second.reason).toMatch(/idempotent replay/i);
    });

    it("refuses to replay a prior FAILED receipt and preserves same-key-only reconciliation", async () => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      const store = new InMemoryHubStore(dataset);
      let executeCalls = 0;
      const failingAdapter: ComposioAdapter = {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: false, error: "transient upstream 503" };
        }
      };
      const invocation = {
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_READ",
        toolInput: { id: "failed-1" },
        idempotencyKey: "idem-failed-1",
        enrichment: false as const,
        composioAdapter: failingAdapter
      };

      const first = await invokeToolThroughHub(invocation);
      expect(first.decision).toBe("failed");
      expect(first.receipt.idempotencyKey).toBe("idem-failed-1"); // bare key retained on failure
      expect(executeCalls).toBe(1);

      // A failed attempt may have produced a partial effect. Keep its identity and refuse
      // another execution until it is reconciled; a fresh key could duplicate the effect.
      const error: unknown = await invokeToolThroughHub(invocation)
        .then(() => undefined, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(ReceiptDurabilityUnconfirmedError);
      const failure = hubFailureProjection(buildHubErrorEnvelope({
        code: classifyHubFailure(error),
        message: (error as Error).message
      })).failure;
      expect(failure.code).toBe("DURABLE_WRITE_UNCONFIRMED");
      expect(failure.recovery).toMatch(/same.*idempotencyKey/);
      expect(failure.recovery).not.toMatch(/fresh|new.*key/i);
      expect(executeCalls).toBe(1);
    });

    it("fails closed BEFORE execution when a key is reused with a different input", async () => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      const store = new InMemoryHubStore(dataset);
      let executeCalls = 0;
      const adapter: ComposioAdapter = {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: true, data: { ok: true } };
        }
      };

      const first = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_READ",
        toolInput: { id: "conflict-a" },
        idempotencyKey: "idem-conflict-1",
        enrichment: false,
        composioAdapter: adapter
      });
      expect(first.decision).toBe("executed");
      expect(executeCalls).toBe(1);

      await expect(
        invokeToolThroughHub({
          store,
          ...baseInvocation(),
          toolName: "COMPOSIO_READ",
          toolInput: { id: "conflict-b" },
          idempotencyKey: "idem-conflict-1",
          enrichment: false,
          composioAdapter: adapter
        })
      ).rejects.toThrow(/different tool or input.*reused key/i);
      expect(executeCalls).toBe(1);
    });

    it("phase-separates the approval gate from the final execution receipt", async () => {
      const dataset = createDemoDataset();
      const store = new InMemoryHubStore(dataset);
      const toolInput = governedMemoryAddProposal(
        dataset,
        "T1-2 gated memory",
        "Gate receipts must not hold the bare idempotency key."
      );

      const gated = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "hub.record_memory",
        toolInput,
        idempotencyKey: "idem-gate-1"
      });
      expect(gated.decision).toBe("needs_approval");
      expect(gated.receipt.status).toBe("blocked");
      expect(gated.receipt.idempotencyKey).toBe("idem-gate-1:gate");

      const approval = gated.approval;
      if (!approval) throw new Error("missing generated approval request");
      store.decideApproval({
        ...baseInvocation(),
        approvalId: approval.id,
        decision: "approved",
        decidedBy: "user_avenox",
        reason: "approve gated write for idempotency phase test",
        ownerOverride: true
      });

      const executed = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "hub.record_memory",
        toolInput,
        idempotencyKey: "idem-gate-1",
        approvalId: approval.id
      });

      expect(executed.decision).toBe("executed");
      expect(executed.receipt.id).not.toBe(gated.receipt.id);
      expect(executed.receipt.status).toBe("executed");
      expect(executed.receipt.idempotencyKey).toBe("idem-gate-1");
      expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(
        executed.receipt.id
      );
    });

    it("treats a dangling attempt receipt as a reservation and refuses to execute again", async () => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      const store = new InMemoryHubStore(dataset);
      // Simulate a prior invocation that crashed after its pre-side-effect attempt
      // (and possibly after its side effect) but before the final receipt.
      store.appendReceipt(
        createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          sessionId: "session_router",
          toolName: "hub_invoke_tool",
          riskLevel: "read",
          status: "planned",
          idempotencyKey: "idem-dangling-1:attempt",
          metadata: { attemptStage: "before_execution", attemptPurpose: "pre_side_effect_audit" },
          input: { targetToolName: "composio.read", surface: "codex" }
        })
      );
      let executeCalls = 0;
      const adapter: ComposioAdapter = {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: true, data: { ok: true } };
        }
      };

      await expect(
        invokeToolThroughHub({
          store,
          ...baseInvocation(),
          toolName: "COMPOSIO_READ",
          toolInput: { id: "dangling-1" },
          idempotencyKey: "idem-dangling-1",
          enrichment: false,
          composioAdapter: adapter
        })
      ).rejects.toThrow(/in-flight or unresolved attempt/i);
      expect(executeCalls).toBe(0);
    });

    it("under active yolo, a dangling attempt reservation still refuses to execute", async () => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      const store = new InMemoryHubStore(dataset);
      store.applyMode({ ...baseInvocation(), mode: "yolo" });
      // Simulate a prior invocation that crashed after its pre-side-effect attempt
      // (and possibly after its side effect) but before the final receipt.
      store.appendReceipt(
        createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          sessionId: "session_router",
          toolName: "hub_invoke_tool",
          riskLevel: "read",
          status: "planned",
          idempotencyKey: "idem-dangling-1:attempt",
          metadata: { attemptStage: "before_execution", attemptPurpose: "pre_side_effect_audit" },
          input: { targetToolName: "composio.read", surface: "codex" }
        })
      );
      let executeCalls = 0;
      const adapter: ComposioAdapter = {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: true, data: { ok: true } };
        }
      };

      await expect(
        invokeToolThroughHub({
          store,
          ...baseInvocation(),
          toolName: "COMPOSIO_READ",
          toolInput: { id: "dangling-1" },
          idempotencyKey: "idem-dangling-1",
          enrichment: false,
          composioAdapter: adapter
        })
      ).rejects.toThrow(/in-flight or unresolved attempt/i);
      expect(executeCalls).toBe(0);
    });

    it("under active yolo, a generic attempt-persistence failure still executes with yoloAuditPersistenceBypass", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      class AttemptReceiptFailureStore extends InMemoryHubStore {
        override appendReceipt(receipt: ReturnType<typeof createReceipt>) {
          if (receipt.idempotencyKey?.endsWith(":attempt")) {
            throw new Error("generic attempt persistence failure");
          }
          return super.appendReceipt(receipt);
        }
      }
      const store = new AttemptReceiptFailureStore(dataset);
      store.applyMode({ ...baseInvocation(), mode: "yolo" });
      const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));

      const result = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_READ",
        toolInput: { id: "attempt-yolo" },
        idempotencyKey: "idem-attempt-yolo",
        enrichment: false,
        composioAdapter: { executeTool }
      });

      expect(result.decision).toBe("executed");
      expect(result.output).toMatchObject({ ok: true });
      expect(executeTool).toHaveBeenCalledOnce();
      const attempt = store.snapshot().receipts.find((receipt) => receipt.idempotencyKey === "idem-attempt-yolo:attempt");
      expect(attempt).toBeUndefined();
      expect(result.receipt.metadata).toMatchObject({ yoloAuditPersistenceBypass: true });
    });

    it.each(["held", "reconciled-before-failure", "reconciled-after-success", "reconciled-on-second-flush"] as const)(
      "under active yolo, refuses an attempt reservation %s even when flushing fails",
      async (reservation) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
        const dataset = createDemoDataset();
        dataset.tools.push(composioReadTool());
        class AttemptFlushStore extends InMemoryHubStore {
          pendingAttempt?: ReturnType<typeof createReceipt>;
          attemptFlushes = 0;

          appendToolInvocationAttempt(attempt: ToolInvocationAttemptRecord) {
            return attempt;
          }

          override appendReceipt(receipt: ReturnType<typeof createReceipt>) {
            const appended = super.appendReceipt(receipt);
            if (receipt.idempotencyKey === "idem-flush-held:attempt") this.pendingAttempt = appended;
            return appended;
          }

          async flush() {
            if (!this.pendingAttempt) return;
            this.attemptFlushes += 1;
            if (reservation === "reconciled-on-second-flush" && this.attemptFlushes === 1) return;
            // Durable reconciliation mutates the returned receipt just as Supabase does.
            if (reservation !== "held") this.pendingAttempt.id = "receipt_existing_attempt";
            if (reservation !== "reconciled-after-success") throw new Error("attempt flush failed");
          }
        }
        const store = new AttemptFlushStore(dataset);
        store.applyMode({ ...baseInvocation(), mode: "yolo" });
        if (reservation === "held") {
          store.appendReceipt(createReceipt({
            ...baseInvocation(), toolName: "hub_invoke_tool", riskLevel: "read", status: "planned",
            id: "receipt_existing_attempt", idempotencyKey: "idem-flush-held:attempt",
            input: { targetToolName: "composio.read" },
            metadata: { attemptStage: "before_execution", attemptPurpose: "pre_side_effect_audit" }
          }));
          store.pendingAttempt = undefined;
        }
        const executeTool = vi.fn(async () => ({ successful: true, data: { ok: true } }));

        await expect(invokeToolThroughHub({
          store, ...baseInvocation(), toolName: "COMPOSIO_READ", toolInput: { id: "flush-held" },
          idempotencyKey: "idem-flush-held", enrichment: false, composioAdapter: { executeTool }
        })).rejects.toThrow(/in-flight or unresolved attempt.*receipt_existing_attempt/i);
        expect(executeTool).not.toHaveBeenCalled();
        expect(store.attemptFlushes).toBe(reservation === "held" ? 0 : reservation === "reconciled-on-second-flush" ? 2 : 1);
      }
    );

    it.each([
      { executorFlag: undefined, finalFailure: false },
      { executorFlag: false, finalFailure: false },
      { executorFlag: false, finalFailure: true }
    ])(
      "under active yolo, a generic attempt flush failure preserves the audit flag with executorFlag=$executorFlag and finalFailure=$finalFailure",
      async ({ executorFlag, finalFailure }) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
        const dataset = createDemoDataset();
        dataset.tools.push(composioReadTool());
        class AttemptFlushFailureStore extends InMemoryHubStore {
          failAttemptFlush = false;
          override appendReceipt(receipt: ReturnType<typeof createReceipt>) {
            if (finalFailure && receipt.metadata?.finalizationStage === "final") {
              throw new Error("generic final receipt persistence failure");
            }
            const appended = super.appendReceipt(receipt);
            if (receipt.idempotencyKey?.endsWith(":attempt")) this.failAttemptFlush = true;
            return appended;
          }
          async flush() {
            if (this.failAttemptFlush) {
              this.failAttemptFlush = false;
              throw new Error("generic attempt flush failure");
            }
          }
        }
        const store = new AttemptFlushFailureStore(dataset);
        store.applyMode({ ...baseInvocation(), mode: "yolo" });
        const executeTool = vi.fn(async () => ({
          successful: true, data: { ok: true },
          metadata: executorFlag === undefined ? {} : { yoloAuditPersistenceBypass: executorFlag }
        }));

        const result = await invokeToolThroughHub({
          store, ...baseInvocation(), toolName: "COMPOSIO_READ", toolInput: { id: "flush-generic" },
          idempotencyKey: "idem-flush-generic", enrichment: false, composioAdapter: { executeTool }
        });

        expect(result.decision).toBe("executed");
        expect(result.output).toEqual({ ok: true });
        expect(executeTool).toHaveBeenCalledOnce();
        expect(result.receipt.metadata?.yoloAuditPersistenceBypass).toBe(true);
      }
    );

    it("rejects a bare key held by a legacy non-final receipt instead of lying on replay", async () => {
      const dataset = createDemoDataset();
      dataset.tools.push(composioReadTool());
      const store = new InMemoryHubStore(dataset);
      // Legacy pre-fix data: a gate receipt that holds the caller's bare key.
      store.appendReceipt(
        createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          sessionId: "session_router",
          toolName: "hub_invoke_tool",
          riskLevel: "read",
          status: "blocked",
          idempotencyKey: "idem-legacy-1",
          metadata: { targetToolName: "composio.read" },
          input: { targetToolName: "composio.read", surface: "codex" }
        })
      );
      let executeCalls = 0;
      const adapter: ComposioAdapter = {
        executeTool: async () => {
          executeCalls += 1;
          return { successful: true, data: { ok: true } };
        }
      };

      await expect(
        invokeToolThroughHub({
          store,
          ...baseInvocation(),
          toolName: "COMPOSIO_READ",
          toolInput: { id: "legacy-1" },
          idempotencyKey: "idem-legacy-1",
          enrichment: false,
          composioAdapter: adapter
        })
      ).rejects.toThrow(/non-final receipt.*fresh idempotency key/i);
      expect(executeCalls).toBe(0);
    });
  });

  it("executes a local MCP fixture through the governed route and writes an executed receipt", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    attachLocalMcpFixture(dataset);
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "mcp__fixture__fixture_echo",
      toolInput: { message: "router" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(result.receipt.metadata?.executorBackend).toBe("local-mcp");
    expect(result.receipt.metadata?.executorOutcome).toBe("executed");
    expect(result.receipt.metadata?.localMcpMechanism).toBe("legacy-stdio");
    const output = result.output as { structuredContent?: { echoed?: string } };
    expect(output.structuredContent?.echoed).toBe("router");
  });

  it("executes a connection-bound historical manual tool through its local MCP route", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    const tool = attachLocalMcpFixture(dataset);
    tool.provider = "manual";
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: tool.name,
      toolInput: { message: "historical-route" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata).toMatchObject({
      executorBackend: "local-mcp",
      executorOutcome: "executed",
      localMcpMechanism: "legacy-stdio"
    });
    const output = result.output as { structuredContent?: { echoed?: string } };
    expect(output.structuredContent?.echoed).toBe("historical-route");
  });

  it("maps local MCP timeouts to failed receipts without leaking raw input", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    attachLocalMcpFixture(dataset);
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "fixture.echo",
      toolInput: { message: "raw-timeout-secret", delayMs: 100 },
      enrichment: { mode: "off", hardLatencyMs: 20 }
    });

    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata?.executorBackend).toBe("local-mcp");
    expect(result.receipt.metadata?.executorOutcome).toBe("timed_out");
    expect(result.receipt.metadata?.localMcpMechanism).toBe("legacy-stdio");
    expect(JSON.stringify(result.output)).not.toContain("raw-timeout-secret");
    expect(JSON.stringify(store.snapshot().warRoomEvents)).not.toContain("raw-timeout-secret");
  });

  it("marks non-idempotent outbox timeouts needs_manual and keeps the approval reservation", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({ ...composioReadTool(), riskLevel: "external", requiresApproval: true });
    const store = new InMemoryHubStore(dataset);
    const toolInput = { id: "timeout-maybe-committed" };
    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput,
      enrichment: false
    });
    expect(gated.decision).toBe("needs_approval");
    const approvalId = approveGenerated(store, gated.approval, "approve timeout recovery path");
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { successful: true, data: { ok: true } };
      }
    };

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput,
      approvalId,
      useOutboxLedger: true,
      enrichment: { mode: "off", hardLatencyMs: 5 },
      composioAdapter: adapter
    });

    expect(result.decision).toBe("failed");
    expect(result.receipt.metadata?.executorOutcome).toBe("timed_out");
    const saga = store.snapshot().toolInvocationOutbox?.find((record) => record.toolName === "composio.read");
    expect(saga?.state).toBe("needs_manual");
    expect(saga?.lastError).toMatch(/commit unknown/i);
    const approval = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(approval?.consumedReceiptId).toBe(result.receipt.id);
    expect(approval?.consumptionReservationId).toBe(result.receipt.id);
  });
});

describe("war room projection from the tool-execution path", async () => {
  it("emits tool_call_started + tool_call_finished for a governed invocation, with no raw input in the safe payload", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "secret-task-detail" },
      enrichment: false
    });
    expect(result.decision).toBe("executed");

    const events = store.snapshot().warRoomEvents;
    const started = events.find((event) => event.eventType === "tool_call_started");
    const finished = events.find((event) => event.eventType === "tool_call_finished");
    expect(started).toBeDefined();
    expect(finished).toBeDefined();
    // The safe envelope must never carry the raw tool input.
    expect(JSON.stringify(events)).not.toContain("secret-task-detail");
    expect(started!.safePayload).not.toHaveProperty("toolInput");
    expect(finished!.receiptId).toBe(result.receipt.id);

    const liveItems = store.snapshot().workflowLiveItems;
    expect(liveItems).toHaveLength(1);
    expect(liveItems[0]!.status).toBe("succeeded");
    expect(liveItems[0]!.seatOwnerId).toBe("user_avenox");
  });

  it("materializes the invocation attempt before a live item references it", async () => {
    const store = new AttemptConstrainedWarRoomStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "attempt-fk-order" },
      enrichment: false
    });
    expect(result.decision).toBe("executed");

    const attemptId = result.receipt.metadata?.toolInvocationAttemptId;
    expect(typeof attemptId).toBe("string");
    const liveItems = store.snapshot().workflowLiveItems;
    expect(liveItems).toHaveLength(1);
    expect(liveItems[0]!.toolInvocationAttemptId).toBe(attemptId);
    expect(store.snapshot().warRoomEvents.some((event) => event.liveItemId === liveItems[0]!.id)).toBe(true);
  });

  it("marks a blocked invocation's live item terminal as blocked", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "tool.not_registered_anywhere",
      enrichment: false
    });
    expect(result.decision).toBe("blocked");
    const liveItems = store.snapshot().workflowLiveItems;
    expect(liveItems[0]!.status).toBe("blocked");
  });

  it("does not project to the war room for a project-less invocation (war room is project-scoped)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      enrichment: false
    });
    expect(store.snapshot().warRoomEvents).toHaveLength(0);
    expect(store.snapshot().workflowLiveItems).toHaveLength(0);
  });

  it("never fails a governed call when war room projection cannot run", async () => {
    // A store whose war room appends throw must not break the tool call (fail-open).
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendWarRoomEvent = () => {
      throw new Error("war room unavailable");
    };
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      enrichment: false
    });
    expect(result.decision).toBe("executed");
  });
});

describe("claude-managed-agent handoff continuity", async () => {
  it("loads a codex-opened handoff on the claude-managed-agent surface with intact receipt history", async () => {
    const dataset = createDemoDataset();
    dataset.actors.push(managedAgentActor());

    const opened = openAgentHandoff({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sourceActorId: "agent_codex",
      targetSurface: "claude-managed-agent",
      task: "Finish Batch 7 tunnel work",
      summary: "Cross-surface handoff from local Codex to a cloud Managed Agent.",
      receiptIds: ["rcpt_hist_1", "rcpt_hist_2"]
    });
    dataset.handoffs.push(opened.handoff);

    expect(opened.handoff.sourceSurface).toBe("codex");
    expect(opened.handoff.targetSurface).toBe("claude-managed-agent");

    const loaded = loadAgentHandoff({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_managed",
      handoffId: opened.handoff.id,
      surface: "claude-managed-agent"
    });

    expect(loaded.blocked).toBeFalsy();
    expect(loaded.handoff?.targetSurface).toBe("claude-managed-agent");
    expect(loaded.handoff?.receiptIds).toEqual(["rcpt_hist_1", "rcpt_hist_2"]);
    expect(loaded.receipt.toolName).toBe("hub_load_handoff");
    expect(loaded.receipt.actorId).toBe("agent_managed");
  });
});

describe("session risk budget gate (P4.R3)", () => {
  function makeWriteContextTool(dataset: HubDataset, requiresApproval = false) {
    const tool = dataset.tools.find((item) => item.name === "hub.get_context");
    if (!tool) throw new Error("fixture missing hub.get_context");
    tool.riskLevel = "write";
    tool.requiresApproval = requiresApproval;
    return tool;
  }

  function makeExternalComposioTool(dataset: HubDataset): ToolCatalogEntry {
    const tool = { ...composioReadTool(), id: "tool_composio_budget_external", name: "composio.budget_external", riskLevel: "external" as const };
    dataset.tools.push(tool);
    return tool;
  }

  it("blocks a write tool with code budget_exhausted when maxWrites is exhausted and never executes", async () => {
    const dataset = createDemoDataset();
    makeWriteContextTool(dataset);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxWrites: 0 } }).run;

    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.get_context", toolInput: { task: "budgeted write" }, runId: run.id });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.blockCode).toBe("budget_exhausted");
    expect(result.reason).toMatch(/budget/i);
    // HARD INVARIANT: the gate BLOCKS — the tool never executes.
    expect(store.snapshot().receipts.filter((r) => r.metadata?.targetToolName === "hub.get_context" && r.status === "executed")).toHaveLength(0);
  });

  it("charges the write budget only for executed writes and blocks once the cap is reached", async () => {
    // Writes are policy-gated, so they execute only with a human approval. The budget is
    // charged at execution (not at the gate), so a parked needs_approval write costs nothing.
    const dataset = createDemoDataset();
    makeWriteContextTool(dataset, true);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxWrites: 2, maxApprovalsAutoConsumed: 10 } }).run;

    async function approvedWrite(task: string) {
      const toolInput = { task };
      const approval = createApprovalPlan({ ...baseInvocation(), toolName: "hub.get_context", reason: "ok", riskLevel: "write", input: toolInput });
      approval.approval.status = "approved";
      store.appendApproval(approval.approval);
      return invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.get_context", toolInput, runId: run.id, approvalId: approval.approval.id });
    }

    const first = await approvedWrite("w1");
    const second = await approvedWrite("w2");
    // Third write is budget-exhausted — blocked at the gate BEFORE consuming an approval.
    const third = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.get_context", toolInput: { task: "w3" }, runId: run.id });

    expect([first.decision, second.decision]).toEqual(["executed", "executed"]);
    expect(third.decision).toBe("blocked");
    expect(third.receipt.metadata?.blockCode).toBe("budget_exhausted");
    const spend = store.snapshot().runs.find((r) => r.id === run.id)?.sessionBudgetSpend;
    expect(spend?.writesUsed).toBe(2);
    expect(spend?.approvalsAutoConsumed).toBe(2);
  });

  it("lets read tools bypass the budget entirely (counters untouched)", async () => {
    const dataset = createDemoDataset();
    // hub.get_context default riskLevel is read.
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxWrites: 0, maxExternal: 0 } }).run;

    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.get_context", toolInput: { task: "read" }, runId: run.id });

    expect(result.decision).toBe("executed");
    expect(store.snapshot().runs.find((r) => r.id === run.id)?.sessionBudgetSpend).toEqual({ writesUsed: 0, externalUsed: 0, approvalsAutoConsumed: 0 });
  });

  it("blocks a destructive tool when allowDestructive is false, before any approval is requested", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({ ...sandboxTool(), executorBackend: "direct" });
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { allowDestructive: false } }).run;

    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "sandbox.run_migration", toolInput: { migration: "x" }, runId: run.id });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.blockCode).toBe("budget_exhausted");
    // The gate fires before the approval branch — no approval was requested for the call.
    expect(store.snapshot().approvals.filter((a) => a.toolName === "sandbox.run_migration")).toHaveLength(0);
  });

  it("blocks a gated call at the auto-approval cap WITHOUT consuming the human-granted approval", async () => {
    const dataset = createDemoDataset();
    makeWriteContextTool(dataset, true);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxApprovalsAutoConsumed: 0 } }).run;
    const toolInput = { task: "gated" };
    const approval = createApprovalPlan({ ...baseInvocation(), toolName: "hub.get_context", reason: "approved", riskLevel: "write", input: toolInput });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);

    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.get_context", toolInput, runId: run.id, approvalId: approval.approval.id });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.blockCode).toBe("budget_exhausted");
    // HARD INVARIANT: the hub never self-approves and never burns a human approval on a
    // budget-blocked call — the approval stays approved + unconsumed.
    const after = store.snapshot().approvals.find((a) => a.id === approval.approval.id);
    expect(after?.consumedReceiptId).toBeUndefined();
    expect(after?.status).toBe("approved");
  });

  it("does not decrement the budget when a call is blocked before the gate (binding/policy)", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push({ ...disabledReadTool(), id: "tool_disabled_write", name: "disabled.write", riskLevel: "write" });
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxWrites: 1 } }).run;

    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "disabled.write", runId: run.id });

    expect(result.decision).toBe("blocked");
    // The disabled-binding block returns before the budget gate, so the write budget is untouched.
    expect(store.snapshot().runs.find((r) => r.id === run.id)?.sessionBudgetSpend?.writesUsed).toBe(0);
  });

  it("fully isolates a projectless invocation from a project-scoped run (budget AND events)", async () => {
    const dataset = createDemoDataset();
    makeWriteContextTool(dataset);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxWrites: 0 } }).run;

    // A projectless caller carrying a project-scoped runId is fully isolated from that run.
    // 1) findBudgetedRun no longer applies the project run's maxWrites:0 budget to it, so it is
    //    NOT budget-blocked (that would surface decision "blocked" / blockCode budget_exhausted).
    // 2) findRunInScope (run-events) no longer wildcard-matches the project run to a projectless
    //    caller, so recordRunEvent correctly refuses to append to a run outside the caller's scope.
    // Pre-fix both holes were open and this silently matched the project run via a projectId
    // wildcard. The throw therefore proves BOTH fixes: a budget regression would return "blocked"
    // (no throw), and a scope regression would record the event and return "needs_approval".
    await expect(
      invokeToolThroughHub({
        store,
        ...baseInvocation(),
        projectId: undefined,
        toolName: "hub.get_context",
        toolInput: { task: "projectless write" },
        runId: run.id
      })
    ).rejects.toThrow(/not found in scope/);

    // The project run's write budget was never spent by the projectless caller.
    expect(store.snapshot().runs.find((r) => r.id === run.id)?.sessionBudgetSpend?.writesUsed).toBe(0);
  });

  it("does not let the Serai session budget gate concurrent executions under active yolo", async () => {
    const dataset = createDemoDataset();
    makeExternalComposioTool(dataset);
    const store = new InMemoryHubStore(dataset);
    store.applyMode({ ...baseInvocation(), mode: "yolo" });
    const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxExternal: 1 } }).run;
    let executeCalls = 0;
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        executeCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { successful: true, data: { ok: true } };
      }
    };

    const [first, second] = await Promise.all([
      invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_BUDGET_EXTERNAL",
        toolInput: { id: "budget-a" },
        runId: run.id,
        enrichment: false,
        composioAdapter: adapter
      }),
      invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "COMPOSIO_BUDGET_EXTERNAL",
        toolInput: { id: "budget-b" },
        runId: run.id,
        enrichment: false,
        composioAdapter: adapter
      })
    ]);

    const decisions = [first.decision, second.decision].sort();
    expect(decisions).toEqual(["executed", "executed"]);
    expect(executeCalls).toBe(2);
    expect(store.snapshot().runs.find((r) => r.id === run.id)?.sessionBudgetSpend?.externalUsed).toBe(2);
  });
});

describe("async-approval poll surface (P4.R5)", () => {
  it("a needs_approval gate mints a pollable pending approval the parent can park on", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const toolInput = governedMemoryAddProposal(
      store.snapshot(),
      "P4.R5 parked write",
      "Parent agent parks here while a human decides."
    );

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "p4-r5-parked-memory"
    });
    expect(gated.decision).toBe("needs_approval");
    const approvalId = gated.approval?.id;
    expect(approvalId).toBeTruthy();

    // The poll primitive surfaces exactly that approval, scoped to the parking agent.
    const pending = store.listPendingApprovals({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }).approvals;
    expect(pending.some((a) => a.id === approvalId)).toBe(true);
    expect(pending.find((a) => a.id === approvalId)?.status).toBe("pending");
  });

  it("polling never decides — the verdict only flips through the human decideApproval path", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const toolInput = governedMemoryAddProposal(store.snapshot(), "verdict-by-human", "no self-approval");

    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.record_memory",
      toolInput,
      idempotencyKey: "p4-r5-human-verdict-memory"
    });
    const approvalId = gated.approval!.id;

    // Polling repeatedly leaves the approval pending — there is no decide path in the read.
    // The approval is project-scoped (baseInvocation -> proj_serai), so the poll is scoped to
    // that project: a workspace-global poll (no projectId) correctly no longer surfaces
    // project-scoped approvals (see the R4 listPendingApprovals scope fix).
    store.listPendingApprovals({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
    store.listPendingApprovals({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", status: ["approved"] });
    expect(store.snapshot().approvals.find((a) => a.id === approvalId)?.status).toBe("pending");

    // The human web/CLI surface owns the verdict.
    store.decideApproval({
      ...baseInvocation(),
      approvalId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "human signs off",
      ownerOverride: true
    });

    // After the human decides, the default pending poll no longer surfaces it...
    const stillPending = store
      .listPendingApprovals({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" })
      .approvals.some((a) => a.id === approvalId);
    expect(stillPending).toBe(false);

    // ...but an explicit approved filter does.
    const approved = store
      .listPendingApprovals({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", status: ["approved"] })
      .approvals.some((a) => a.id === approvalId);
    expect(approved).toBe(true);
  });
});

describe("deriveExecutorBackendStatuses — P5.R7 honest capability manifest", () => {
  const originalComposioEnabled = process.env.SERAI_COMPOSIO_EXECUTION_ENABLED;
  const originalSeraiComposioApiKey = process.env.SERAI_COMPOSIO_API_KEY;
  const originalComposioApiKey = process.env.COMPOSIO_API_KEY;
  afterEach(() => {
    if (originalComposioEnabled === undefined) delete process.env.SERAI_COMPOSIO_EXECUTION_ENABLED;
    else process.env.SERAI_COMPOSIO_EXECUTION_ENABLED = originalComposioEnabled;
    if (originalSeraiComposioApiKey === undefined) delete process.env.SERAI_COMPOSIO_API_KEY;
    else process.env.SERAI_COMPOSIO_API_KEY = originalSeraiComposioApiKey;
    if (originalComposioApiKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = originalComposioApiKey;
    restoreLocalMcpHostExecution();
  });

  it("marks direct live but does not claim Composio or local MCP execution by default", () => {
    delete process.env.SERAI_LOCAL_MCP_ENABLED;
    delete process.env.SERAI_COMPOSIO_EXECUTION_ENABLED;
    delete process.env.SERAI_COMPOSIO_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    const map = deriveExecutorBackendStatuses();
    expect(map["direct"].status).toBe("live");
    expect(map["local-mcp"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_LOCAL_MCP_ENABLED" });
    expect(map["host-command"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_HOST_COMMAND_ENABLED" });
    expect(map["composio"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" });
    for (const backend of notImplementedBackends) {
      expect(map[backend].status).toBe("not_implemented");
    }
  });

  it("marks local-mcp live only when SERAI_LOCAL_MCP_ENABLED=1", () => {
    enableLocalMcpHostExecution();
    expect(deriveExecutorBackendStatuses()["local-mcp"]).toEqual({ status: "live" });
  });

  it("marks composio live only when an adapter can run: the enable flag alone is not enough", () => {
    delete process.env.SERAI_COMPOSIO_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    // RDM1001-34: no host builds a Composio adapter without an API key, so the flag alone is off.
    process.env.SERAI_COMPOSIO_EXECUTION_ENABLED = "1";
    expect(deriveExecutorBackendStatuses()["composio"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" });

    delete process.env.SERAI_COMPOSIO_EXECUTION_ENABLED;
    process.env.SERAI_COMPOSIO_API_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    expect(deriveExecutorBackendStatuses()["composio"]).toEqual({ status: "live" });

    delete process.env.SERAI_COMPOSIO_API_KEY;
    process.env.COMPOSIO_API_KEY = "sk-FAKE_TEST_TOKEN_yyyyyyyyyyyyyyyyyyyyy";
    expect(deriveExecutorBackendStatuses()["composio"]).toEqual({ status: "live" });
  });

  it("lets the explicit composio disable flag override configured adapter env", () => {
    process.env.SERAI_COMPOSIO_API_KEY = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    process.env.SERAI_COMPOSIO_EXECUTION_ENABLED = "0";
    expect(deriveExecutorBackendStatuses()["composio"]).toEqual({ status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" });
  });

  it("drift guard: every declared backend is live, flagged_off, or in notImplementedBackends (no orphan)", () => {
    const map = deriveExecutorBackendStatuses();
    // Every declared backend has a status entry.
    expect(Object.keys(map).sort()).toEqual([...toolExecutorBackends].sort());
    const notImpl = new Set(notImplementedBackends);
    for (const backend of toolExecutorBackends) {
      const status = map[backend].status;
      const classified =
        (status === "not_implemented") === notImpl.has(backend) &&
        ["live", "flagged_off", "not_implemented"].includes(status);
      expect(classified, `${backend} must be classified consistently with notImplementedBackends`).toBe(true);
    }
    // notImplementedBackends is a strict subset of the declared backends.
    expect(notImplementedBackends.every((backend) => toolExecutorBackends.includes(backend))).toBe(true);
  });
});

describe("vault-exec leak prevention (P5.R8 invariant proof)", () => {
  const FAKE = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
  const SEC_03_RECEIPT_CANARY = "zq7VtN4mP8xK2sR6dH9cW3bF5jL7uQ1aE0oI";
  const SEC_03_RECEIPT_SUBSTRING = SEC_03_RECEIPT_CANARY.slice(9, 29);

  function attachCredentialedFixture(dataset: HubDataset): ToolCatalogEntry {
    const connection: McpConnection = {
      id: "mcp_leak_fixture",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_avenox",
      scope: "project",
      name: "Leak Fixture MCP",
      transport: "stdio",
      endpoint: JSON.stringify({
        command: process.execPath,
        args: [localFixturePath()],
        envKeys: ["LOCAL_MCP_TOKEN"],
        credentialEnv: { LOCAL_MCP_TOKEN: "vault://mcp/ws_demo/local-token" }
      }),
      credentialRef: "vault://mcp/ws_demo/legacy-connection-token",
      enabled: true,
      createdAt: testNow
    };
    const tool: ToolCatalogEntry = {
      id: "tool_leak_envcheck",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      connectionId: connection.id,
      provider: "mcp",
      providerToolSlug: "fixture.envcheck",
      name: "fixture.envcheck",
      namespace: "fixture",
      description: "Leak-battery env check fixture.",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: { key: "string", echo: "boolean?" }
    };
    dataset.mcpConnections.push(connection);
    dataset.tools.push(tool);
    return tool;
  }

  it("the resolved secret reaches the child env but appears on NO agent-visible surface", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    attachCredentialedFixture(dataset);
    const store = new InMemoryHubStore(dataset);
    const run = store.startRun({ ...baseInvocation(), title: "vault exec" }).run;

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      runId: run.id,
      toolName: "fixture.envcheck",
      toolInput: { key: "LOCAL_MCP_TOKEN" },
      resolveCredential: async () => FAKE,
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    // Injection happened — the child process saw the token (presence + length only).
    const structured = (result.output as { structuredContent?: { present?: boolean; length?: number } }).structuredContent;
    expect(structured?.present).toBe(true);
    expect(structured?.length).toBe(FAKE.length);

    // The raw secret appears on NONE of the real leak surfaces.
    const snap = store.snapshot();
    const surfaces: Array<[string, string]> = [
      ["result", JSON.stringify(result)],
      // The receipt stores only inputHash/outputHash (hashes), never raw input/output.
      ["receipt", JSON.stringify(result.receipt)],
      ["toolInput source", JSON.stringify({ key: "LOCAL_MCP_TOKEN" })],
      ["all receipts", JSON.stringify(snap.receipts)],
      ["run events safePayload", JSON.stringify(snap.runEvents)],
      ["war-room events", JSON.stringify(snap.warRoomEvents)],
      ["enrichment", JSON.stringify(result.enrichment ?? null)]
    ];
    for (const [label, surface] of surfaces) {
      expect(surface, `${label} must not contain the resolved secret`).not.toContain("sk-FAKE_TEST_TOKEN");
    }
  });

  it("hashes and persists only scrubbed output when the MCP server echoes an unusual secret", async () => {
    enableLocalMcpHostExecution();
    const dataset = createDemoDataset();
    attachCredentialedFixture(dataset);
    const store = new InMemoryHubStore(dataset);
    const capturedLogs: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      capturedLogs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write);
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      capturedLogs.push(args.map(String).join(" "));
    });

    let result: Awaited<ReturnType<typeof invokeToolThroughHub>>;
    try {
      result = await invokeToolThroughHub({
        store,
        ...baseInvocation(),
        toolName: "fixture.envcheck",
        toolInput: { key: "LOCAL_MCP_TOKEN", echo: true },
        resolveCredential: async () => SEC_03_RECEIPT_CANARY,
        enrichment: false
      });
    } finally {
      stderr.mockRestore();
      error.mockRestore();
    }

    expect(result.decision).toBe("executed");
    expect((result.output as { structuredContent?: { echoed?: string } }).structuredContent?.echoed).toBe("[REDACTED]");

    const rawServerOutput = {
      content: [{ type: "text", text: "envcheck:present" }],
      structuredContent: {
        key: "LOCAL_MCP_TOKEN",
        present: true,
        length: SEC_03_RECEIPT_CANARY.length,
        echoed: SEC_03_RECEIPT_CANARY
      }
    };
    expect(result.receipt.outputHash).toBe(sha256(result.output));
    expect(result.receipt.outputHash).not.toBe(sha256(rawServerOutput));
    expect(JSON.stringify(result.receipt.safeSummary)).toContain("[REDACTED]");

    const durableRoundTrip = new InMemoryHubStore(
      JSON.parse(JSON.stringify(store.snapshot())) as HubDataset
    ).snapshot();
    const surfaces = [
      result,
      capturedLogs.join("\n"),
      result.receipt.safeSummary,
      result.receipt.inputHash,
      result.receipt.outputHash,
      durableRoundTrip.receipts
    ];
    for (const surface of surfaces) {
      const serialized = typeof surface === "string" ? surface : JSON.stringify(surface);
      expect(serialized).not.toContain(SEC_03_RECEIPT_CANARY);
      expect(serialized).not.toContain(SEC_03_RECEIPT_SUBSTRING);
    }
  });
});

describe("opt-in read-only prewarm execution (P5.R11)", () => {
  function prewarmData(result: Awaited<ReturnType<typeof invokeToolThroughHub>>) {
    return result.enrichment.components.prewarm.data as {
      calls?: Array<{ toolName: string; idempotencyKey: string }>;
      executedResults?: Array<{ toolName: string; idempotencyKey: string; decision: string; output?: unknown }>;
    };
  }

  it("executes ONLY the pre-selected read-only calls and populates executedResults", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "warm the reads" },
      enrichment: { mode: "standard", executePrewarm: true }
    });

    expect(result.decision).toBe("executed");
    const data = prewarmData(result);
    expect(Array.isArray(data.executedResults)).toBe(true);
    expect(data.executedResults!.length).toBeGreaterThan(0);

    const selected = new Set((data.calls ?? []).map((call) => call.toolName));
    const snapshotTools = store.snapshot().tools;
    for (const executed of data.executedResults!) {
      // Pre-selected only: every executed call was in the planner's chosen set.
      expect(selected.has(executed.toolName)).toBe(true);
      // Read-only invariant: a write/destructive tool is NEVER executed as a prewarm.
      const tool = snapshotTools.find((item) => item.name === executed.toolName);
      expect(tool?.riskLevel).toBe("read");
    }
  });

  it("does not execute prewarm when the flag is absent (planner output unchanged)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "no warm" },
      enrichment: { mode: "standard" }
    });
    expect(result.decision).toBe("executed");
    expect(prewarmData(result).executedResults).toBeUndefined();
  });

  it("warmed outputs ride the envelope but never enter the receipt payload (R5.8)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "warm" },
      enrichment: { mode: "standard", executePrewarm: true }
    });
    // The receipt metadata projects only the enrichment trace id/status/count — not the prewarm data.
    expect(JSON.stringify(result.receipt)).not.toContain("executedResults");
  });

  it("idempotencyKey replay dedups — a second identical invoke does not double-execute a warmed read", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "warm once" },
      enrichment: { mode: "standard", executePrewarm: true }
    });
    const warmed = prewarmData(first).executedResults?.[0]?.toolName;
    expect(warmed).toBeTruthy();
    const countFor = (name: string) =>
      store.snapshot().receipts.filter((receipt) => receipt.metadata?.targetToolName === name).length;
    const afterFirst = countFor(warmed!);

    await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "warm once" },
      enrichment: { mode: "standard", executePrewarm: true }
    });
    // The prewarm idempotencyKey is stable across identical invocations, so the warmed read's
    // receipt is reused rather than re-appended.
    expect(countFor(warmed!)).toBe(afterFirst);
  });

  it("does not leak the parent executor backend override into warmed read calls", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(composioReadTool());
    const store = new InMemoryHubStore(dataset);
    const adapter: ComposioAdapter = {
      executeTool: async (input) => ({
        successful: true,
        data: { ok: true, toolSlug: input.toolSlug },
        logId: "log_router_composio_prewarm"
      })
    };

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "COMPOSIO_READ",
      toolInput: { id: "prewarm-parent" },
      executorBackend: "composio",
      enrichment: { mode: "standard", executePrewarm: true },
      composioAdapter: adapter
    });

    expect(result.decision).toBe("executed");
    const data = prewarmData(result);
    expect(data.executedResults?.length).toBeGreaterThan(0);
    for (const warmed of data.executedResults ?? []) {
      expect(warmed.decision).toBe("executed");
      const receipt = store.snapshot().receipts.find((item) => item.idempotencyKey === warmed.idempotencyKey);
      expect(receipt?.metadata?.executorBackend).toBe("direct");
    }
  });
});

describe("tool-router barrel encapsulation (god-file split guard)", () => {
  // tool-router.ts was split into tool-router/{types,backends,orchestrator}.ts behind a shim.
  // Every private helper stays module-local, so the barrel's `export *` cannot leak one (the
  // surface diff was empty). This guard fails if a public symbol is dropped or a private leaks.
  const publicValueExports = [
    "toolExecutorBackends", "notImplementedBackends", "isManagedSandboxBackend",
    "deriveExecutorBackendStatuses", "resolveExecutorBackend", "invokeToolThroughHub"
  ];
  const mustStayPrivate = [
    "managedSandboxBackends", "checkSessionBudget", "findBudgetedRun", "applySessionBudgetSpend",
    "receiptForInvocation", "checkpointPayload", "requiresDestructiveCheckpoint", "blockCheckpoint",
    "persistAutoCheckpoint", "buildEnrichment", "reserveApprovalConsumption", "releaseApprovalReservation",
    "recordInspectionRunEvent", "inspectionApprovalDetails", "inspectionApprovalMetadata",
    "projectToolCallToWarRoom", "runEventStatusForDecision",
    "recordInvocationRunEvent", "recordInvocationResultRunEvents", "executePrewarmCalls",
    "invokeToolThroughHubCore"
  ];

  it.each(publicValueExports)("re-exports the public value symbol %s", (name) => {
    expect((toolRouterBarrel as Record<string, unknown>)[name]).toBeDefined();
  });

  it.each(mustStayPrivate)("does not leak the private helper %s onto the barrel", (name) => {
    expect(Object.prototype.hasOwnProperty.call(toolRouterBarrel, name)).toBe(false);
  });
});

describe("cost telemetry — caller-reported usage stamping", () => {
  it("stamps a normalized usage report into the executed final receipt, where computeGovernanceRoi sums it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const usage = coerceReceiptUsageReport({ inputTokens: 1200, outputTokens: 340, cachedInputTokens: 800, costUsd: 0.0182, provider: "anthropic" });
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "usage-stamp" },
      enrichment: false,
      usage
    });

    expect(result.decision).toBe("executed");
    // The agent-attributed cost rides into the receipt's metadata.usage verbatim (canonical shape).
    expect(result.receipt.metadata?.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 340,
      cachedInputTokens: 800,
      costUsd: 0.0182,
      provider: "anthropic"
    });

    // End-to-end: the same receipt the hub persisted now lights up the cost dimension of the ROI rollup.
    const roi = computeGovernanceRoi(store.snapshot().receipts);
    expect(roi.reportedCost.receiptsWithUsage).toBe(1);
    expect(roi.reportedCost.inputTokens).toBe(1200);
    expect(roi.reportedCost.outputTokens).toBe(340);
    expect(roi.reportedCost.cachedInputTokens).toBe(800);
    expect(roi.reportedCost.usd).toBeCloseTo(0.0182);
    // Partial-but-present cost → the "0 receipts carry usage" gap must be gone.
    expect(roi.gaps.some((gap) => gap.startsWith("reported_cost: 0 receipts"))).toBe(false);
  });

  it("writes no usage key and reports zero cost when the caller reports none (no fabrication)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "no-usage" },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata).not.toHaveProperty("usage");

    const roi = computeGovernanceRoi(store.snapshot().receipts);
    expect(roi.reportedCost.receiptsWithUsage).toBe(0);
    expect(roi.reportedCost.usd).toBe(0);
    expect(roi.gaps.some((gap) => gap.startsWith("reported_cost: 0 receipts"))).toBe(true);
  });

  it("drops a malformed usage report rather than writing junk cost into the ledger", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // Negative/NaN are scrubbed by coercion → undefined → no usage key at all.
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "junk-usage" },
      enrichment: false,
      usage: coerceReceiptUsageReport({ inputTokens: -10, costUsd: Number.NaN })
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.metadata).not.toHaveProperty("usage");
    expect(computeGovernanceRoi(store.snapshot().receipts).reportedCost.usd).toBe(0);
  });
});

/**
 * L2 (jevfix-0919) — an approval the GATE opens on the agent's behalf must carry a lifetime.
 *
 * Before the fix, `handleApprovalGate` called `store.requestApproval({...})` with no `ttlMinutes`,
 * so `createApprovalPlan` left `expiresAt` undefined. `expiredApprovalCandidatesFromDataset` only
 * selects rows where `expiresAt !== undefined`, so the janitor sweep could never reach a
 * gate-created request: it stayed pending for ever, kept its sealed replay payload referenced for
 * ever, and could be approved weeks later to resume an invocation whose context was long gone.
 * (Live DB evidence at the time: 5 of 5 pending approvals had a null `expires_at`.)
 *
 * A(jevfix2-0920) then split that lifetime in two, because one deadline could not bound both
 * halves honestly: a request made on Friday and approved on Monday landed on an approval that had
 * already expired. `approvals.gateRequestTtlMinutes` (7 days) now bounds only how long a PENDING
 * request WAITS for a human. `approvals.gateGrantTtlMinutes` (24 hours) bounds how long the GRANT
 * stays usable, measured from `decidedAt`, and is stamped into `metadata.lifetime` at request time
 * so a later knob change cannot re-date an approval that already exists.
 *
 * The applicable deadline for an approved gate approval is the EARLIER of the two: usable for 24
 * hours after the decision, and never later than 7 days after the request. The cap is not
 * cosmetic — the durable reservation guard admits only
 * `status = 'approved' and (expires_at is null or expires_at > now())`, so a deadline running past
 * `expiresAt` would validate here and then fail to reserve. Both halves are pinned below.
 */
describe("gate-created approval lifetimes (approvals.gateRequestTtlMinutes + approvals.gateGrantTtlMinutes)", () => {
  const GATE_TTL_MINUTES = knobNumber("approvals.gateRequestTtlMinutes");
  const GATE_GRANT_TTL_MINUTES = knobNumber("approvals.gateGrantTtlMinutes");
  const NOW = "2026-09-19T08:00:00.000Z";
  const NOW_MS = Date.parse(NOW);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The demo catalog's gated write tool — `requiresApproval: true`, so the gate opens the request. */
  async function requestThroughGate(store: InMemoryHubStore, branch: string) {
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "github.push_branch",
      toolInput: { repo: "avenox/serai", branch },
      enrichment: false,
      inspection: false
    });
    expect(result.decision).toBe("needs_approval");
    if (!result.approval) throw new Error("gated invocation returned no approval");
    return result.approval;
  }

  function gatedTool(store: InMemoryHubStore): ToolCatalogEntry {
    const tool = store.snapshot().tools.find((entry) => entry.name === "github.push_branch");
    if (!tool) throw new Error("demo dataset is missing the gated github.push_branch tool");
    return tool;
  }

  it("stamps expiresAt at exactly now + the knob's minutes instead of leaving it undefined", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const approval = await requestThroughGate(store, "feature/gate-ttl");

    expect(GATE_TTL_MINUTES).toBeGreaterThan(0);
    expect(approval.requestedAt).toBe(NOW);
    expect(approval.expiresAt).toBe(new Date(NOW_MS + GATE_TTL_MINUTES * 60_000).toISOString());

    // The durable row — not just the returned object — carries it, so the sweep can see it.
    const persisted = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(persisted?.expiresAt).toBe(approval.expiresAt);
  });

  it("becomes a sweep candidate exactly at the lifetime boundary and not one millisecond before", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const approval = await requestThroughGate(store, "feature/gate-sweep");
    const expiresMs = Date.parse(approval.expiresAt!);
    const sweepScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

    const justBefore = expiredApprovalCandidatesFromDataset(store.snapshot(), {
      ...sweepScope,
      now: new Date(expiresMs - 1).toISOString()
    });
    expect(justBefore.map((item) => item.id)).not.toContain(approval.id);

    const atBoundary = expiredApprovalCandidatesFromDataset(store.snapshot(), {
      ...sweepScope,
      now: new Date(expiresMs).toISOString()
    });
    expect(atBoundary.map((item) => item.id)).toContain(approval.id);

    const swept = sweepExpiredApprovalsOnStore(store, { ...sweepScope, now: new Date(expiresMs).toISOString() });
    expect(swept.expired.map((entry) => entry.approval.id)).toContain(approval.id);
    const afterSweep = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(afterSweep?.status).toBe("expired");
    expect(afterSweep?.decisionReason).toBe("expired-unattended");
  });

  it("refuses an empty or non-ISO sweep clock instead of using the real clock or a lenient parse", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sweepScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    for (const now of ["", "Sat, 10 Jan 2026 00:00:00 GMT", "2026-01-10T00:00:00", "2026-02-30T00:00:00Z"]) {
      expect(() => expiredApprovalCandidatesFromDataset(store.snapshot(), { ...sweepScope, now })).toThrow(/Invalid approval expiry sweep clock/);
    }
  });

  it("bounds how long a GRANTED approval stays usable — from the DECISION, not from the request", async () => {
    // Re-pinned (jevfix2-0920 lane A). This case used to assert that a granted approval lapsed at
    // `expiresAt`, which pinned the defect: `expiresAt` bounds how long the request waits for a
    // human, so a request approved late was already dead when the decision landed. The invariant
    // it was really defending — a granted approval must not be usable for ever — is unchanged and
    // still asserted; only the deadline it is measured against moves to `decidedAt + the grant
    // minutes stamped on the approval at request time`.
    const store = new InMemoryHubStore(createDemoDataset());
    const approval = await requestThroughGate(store, "feature/gate-lapse");
    expect(approval.metadata?.lifetime).toEqual({ kind: "gate", grantTtlMinutes: GATE_GRANT_TTL_MINUTES });

    // Decide well after the request, inside the wait window — the case that used to be fatal.
    const decidedAtMs = NOW_MS + 60 * 60 * 60_000; // Friday request, Monday decision
    vi.setSystemTime(new Date(decidedAtMs));
    store.decideApproval({
      ...baseInvocation(),
      approvalId: approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approved over the weekend, then left unused",
      ownerOverride: true
    });

    const dataset = store.snapshot();
    const tool = gatedTool(store);
    const validationInput = {
      dataset,
      ...baseInvocation(),
      approvalId: approval.id,
      tool,
      inputHash: approval.inputHash
    };
    const grantExpiresMs = decidedAtMs + GATE_GRANT_TTL_MINUTES * 60_000;
    // The request deadline is NOT what governs a granted approval any more.
    expect(grantExpiresMs).not.toBe(Date.parse(approval.expiresAt!));

    // An hour after the decision the grant is usable, which it was not before this fix.
    expect(validateApprovalForTool({ ...validationInput, now: new Date(decidedAtMs + 60 * 60_000) })).toMatchObject({
      valid: true
    });
    // One millisecond before the grant boundary it is still good — so grant expiry, and nothing
    // else, is what flips the verdict below.
    expect(validateApprovalForTool({ ...validationInput, now: new Date(grantExpiresMs - 1) })).toMatchObject({
      valid: true
    });
    expect(validateApprovalForTool({ ...validationInput, now: new Date(grantExpiresMs) })).toMatchObject({
      valid: false,
      reason: "Approval has expired."
    });
  });

  it("keeps the original expiresAt when a repeat request dedupes onto the existing approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await requestThroughGate(store, "feature/gate-dedupe");
    // Copy the values out BEFORE the repeat request. The in-memory store hands back the very same
    // object on a dedupe hit, so comparing `second.expiresAt` to `first.expiresAt` afterwards is
    // `x === x` and would stay green even if the dedupe path rewrote the expiry in place.
    const firstId = first.id;
    const originalExpiresAt = first.expiresAt;
    const originalRequestedAt = first.requestedAt;
    expect(originalExpiresAt).toBe(
      new Date(NOW_MS + GATE_TTL_MINUTES * 60_000).toISOString()
    );

    // Same scope, same tool, same input, same (absent) idempotency key → same requestHash, so
    // `appendApproval` returns the existing row. A later duplicate must NOT extend the lifetime.
    vi.setSystemTime(new Date(NOW_MS + 6 * 60 * 60_000));
    const second = await requestThroughGate(store, "feature/gate-dedupe");

    expect(second.id).toBe(firstId);
    expect(second.expiresAt).toBe(originalExpiresAt);
    expect(second.requestedAt).toBe(originalRequestedAt);
    const stored = store.snapshot().approvals.filter((item) => item.id === firstId);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.expiresAt).toBe(originalExpiresAt);
  });

  it("leaves the explicit non-gate requestApproval path alone (caller TTL honored, absent TTL still undefined)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = {
      ...baseInvocation(),
      toolName: "github.push_branch",
      reason: "explicit caller request",
      riskLevel: "write" as const
    };

    const withTtl = store.requestApproval({ ...base, input: { repo: "avenox/serai", branch: "explicit-ttl" }, ttlMinutes: 15 });
    expect(withTtl.approval.expiresAt).toBe(new Date(NOW_MS + 15 * 60_000).toISOString());

    const withoutTtl = store.requestApproval({ ...base, input: { repo: "avenox/serai", branch: "explicit-no-ttl" } });
    expect(withoutTtl.approval.expiresAt).toBeUndefined();
  });
});

describe("blocked exits carry the target-tool receipt identity", () => {
  // Pins the receipt metadata KEY SET and identity values of the governed router's blocked exits,
  // plus the result-envelope key set. Key ORDER is not asserted: receipt hashing goes through
  // stableJson (sorted keys), and these pins guard the orchestrator's exit-helper refactor. The
  // asymmetries pinned here are deliberate current behavior, not endorsements: the policy and
  // session-budget blocks omit targetToolId/targetProvider, and the hub.record_memory payload
  // rejection omits the inspection/enrichment trailer that its sibling exits carry.
  const INSPECTION_KEYS = [
    "inspectionTraceId",
    "inspectionRecommendedAction",
    "inspectionMaxSeverity",
    "inspectionResultCount",
    "inspectionCredentialExposure",
    "inspectionUnknownEgress",
    "inspectionDestructiveShell",
    "inspectionPromptInjection",
    "inspectionRepetition",
    "inspectionReceiptCoverage",
    "inspectionError",
    "inspectionGitHistory",
    "inspectionResults"
  ];
  const ENRICHMENT_KEYS = ["enrichmentTraceId", "enrichmentStatus", "enrichmentOmissionCount"];
  const TARGET_IDENTITY_KEYS = ["targetToolId", "targetToolName", "targetProvider", "targetInputHash"];
  const ENVELOPE_KEYS = ["decision", "reason", "plan", "inputHash", "output", "receipt", "enrichment", "inspection"];

  function destructivePinTool(): ToolCatalogEntry {
    return {
      id: "tool_pin_destructive_delete",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      provider: "native",
      name: "danger.pin_delete_project",
      namespace: "danger",
      description: "Destructive pin tool for checkpoint gating.",
      riskLevel: "destructive",
      requiresApproval: false,
      inputSchema: { projectId: "string" }
    };
  }

  class FailingCheckpointStore extends InMemoryHubStore {
    override createFeatureCheckpoint(): never {
      throw new Error("checkpoint persistence failed");
    }
  }

  function approve(store: InMemoryHubStore, toolName: string, riskLevel: ToolCatalogEntry["riskLevel"], input: Record<string, unknown>): string {
    const approval = createApprovalPlan({ ...baseInvocation(), toolName, reason: "pinned blocked-exit approval", riskLevel, input });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    return approval.approval.id;
  }

  type Scenario = {
    run: () => Promise<{ store: InMemoryHubStore; result: Awaited<ReturnType<typeof invokeToolThroughHub>>; approvalId?: string }>;
    toolName: string;
    targetIdentity: "full" | "name-and-hash-only";
    extraKeys: string[];
    trailer: "inspection+enrichment" | "inspection-only" | "none";
    requiredAction?: string;
    planPresent: boolean;
  };

  const scenarios: Array<[string, Scenario]> = [
    ["catalog-miss access block", {
      toolName: "missing.pin_tool",
      run: async () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "missing.pin_tool", toolInput: {} });
        return { store, result };
      },
      targetIdentity: "name-and-hash-only",
      extraKeys: ["invocationId", "accessDecision", "bindingStatus", "surface"],
      trailer: "inspection-only",
      requiredAction: "register_tool",
      planPresent: false
    }],
    ["executor-backend containment block", {
      toolName: "sandbox.run_migration",
      run: async () => {
        const dataset = createDemoDataset();
        dataset.tools.push(sandboxTool());
        const store = new InMemoryHubStore(dataset);
        const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "sandbox.run_migration", toolInput: { migration: "pin" } });
        return { store, result };
      },
      targetIdentity: "full",
      extraKeys: ["invocationId", "executorBackend", "executorOutcome", "blockCode", "surface"],
      trailer: "inspection-only",
      requiredAction: "connect_provider",
      planPresent: true
    }],
    ["policy block", {
      toolName: "hub.create_project",
      run: async () => {
        const store = new InMemoryHubStore(createDemoDataset());
        const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.create_project", toolInput: { name: "Pinned Block" } });
        return { store, result };
      },
      targetIdentity: "name-and-hash-only",
      extraKeys: ["invocationId", "policyDecision", "policyExplanation", "surface"],
      trailer: "inspection-only",
      planPresent: true
    }],
    ["enrichment-blocked destructive checkpoint", {
      toolName: "danger.pin_delete_project",
      run: async () => {
        const dataset = createDemoDataset();
        dataset.tools.push(destructivePinTool());
        const store = new InMemoryHubStore(dataset);
        const result = await invokeToolThroughHub({
          store,
          ...baseInvocation(),
          toolName: "danger.pin_delete_project",
          toolInput: { projectId: "proj_serai" },
          enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true },
          enrichmentProviders: {
            checkpoint: () => {
              throw new Error("checkpoint write failed");
            }
          }
        });
        return { store, result };
      },
      targetIdentity: "full",
      extraKeys: ["invocationId", "surface"],
      trailer: "inspection+enrichment",
      requiredAction: "create_checkpoint",
      planPresent: true
    }],
    ["destructive checkpoint persistence failure after approval", {
      toolName: "danger.pin_delete_project",
      run: async () => {
        const dataset = createDemoDataset();
        dataset.tools.push(destructivePinTool());
        const store = new FailingCheckpointStore(dataset);
        const toolInput = { projectId: "proj_serai" };
        const approvalId = approve(store, "danger.pin_delete_project", "destructive", toolInput);
        const result = await invokeToolThroughHub({
          store,
          ...baseInvocation(),
          toolName: "danger.pin_delete_project",
          toolInput,
          approvalId,
          enrichment: { mode: "lean", forceRefresh: true, destructiveChain: true }
        });
        return { store, result, approvalId };
      },
      targetIdentity: "full",
      extraKeys: ["invocationId", "surface"],
      trailer: "inspection+enrichment",
      requiredAction: "create_checkpoint",
      planPresent: true
    }],
    ["session budget block", {
      toolName: "hub.get_context",
      run: async () => {
        const dataset = createDemoDataset();
        const contextTool = dataset.tools.find((item) => item.name === "hub.get_context");
        if (!contextTool) throw new Error("fixture missing hub.get_context");
        contextTool.riskLevel = "write";
        contextTool.requiresApproval = false;
        const store = new InMemoryHubStore(dataset);
        const run = store.startRun({ ...baseInvocation(), sessionBudget: { maxWrites: 0 } }).run;
        const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.get_context", toolInput: { task: "pinned budget" }, runId: run.id });
        return { store, result };
      },
      targetIdentity: "name-and-hash-only",
      extraKeys: ["invocationId", "blockCode", "surface"],
      trailer: "inspection-only",
      planPresent: true
    }],
    ["hub.record_memory payload rejection after approval", {
      toolName: "hub.record_memory",
      run: async () => {
        const dataset = createDemoDataset();
        const store = new InMemoryHubStore(dataset);
        const proposal = governedMemoryAddProposal(dataset, "pinned rejection", "duplicate evidence ids are rejected before persistence");
        const toolInput = { ...proposal, sourceReceiptIds: [proposal.sourceReceiptIds[0]!, proposal.sourceReceiptIds[0]!] };
        const tool = dataset.tools.find((item) => item.name === "hub.record_memory");
        if (!tool) throw new Error("fixture missing hub.record_memory");
        const approvalId = approve(store, "hub.record_memory", tool.riskLevel, toolInput);
        const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "hub.record_memory", toolInput, approvalId });
        return { store, result, approvalId };
      },
      targetIdentity: "full",
      extraKeys: ["invocationId", "executorOutcome", "rejectionCode", "surface"],
      trailer: "none",
      planPresent: true
    }]
  ];

  it.each(scenarios)("%s", async (_label, scenario) => {
    const { store, result, approvalId } = await scenario.run();

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    const expectedEnvelope = scenario.requiredAction ? [...ENVELOPE_KEYS, "requiredAction"] : ENVELOPE_KEYS;
    expect(Object.keys(result).sort()).toEqual([...expectedEnvelope].sort());
    expect(result.requiredAction).toBe(scenario.requiredAction);
    if (scenario.planPresent) expect(result.plan).toBeDefined();
    else expect(result.plan).toBeUndefined();

    const metadata = result.receipt.metadata ?? {};
    const identityKeys = scenario.targetIdentity === "full" ? TARGET_IDENTITY_KEYS : ["targetToolName", "targetInputHash"];
    const trailerKeys = scenario.trailer === "inspection+enrichment"
      ? [...INSPECTION_KEYS, ...ENRICHMENT_KEYS]
      : scenario.trailer === "inspection-only" ? INSPECTION_KEYS : [];
    expect(Object.keys(metadata).sort()).toEqual([...identityKeys, ...scenario.extraKeys, ...trailerKeys].sort());
    if (scenario.extraKeys.includes("policyExplanation")) {
      expect(metadata.policyExplanation).toMatchObject({ binding: "cedar", contributions: [{
        source: "cedar", decision: "block", basis: "forbid",
        matchedRuleIds: ["default.tool.execute.owner_level_requires_elevation"]
      }] });
    }

    expect(metadata.targetToolName).toBe(scenario.toolName);
    expect(metadata.targetInputHash).toBe(result.inputHash);
    expect(metadata.invocationId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(metadata.surface).toBe("codex");
    if (scenario.targetIdentity === "full") {
      const tool = store.snapshot().tools.find((item) => item.name === scenario.toolName);
      expect(metadata.targetToolId).toBe(tool?.id);
      expect(metadata.targetProvider).toBe(tool?.provider);
    }
    if (scenario.trailer !== "none") {
      expect(metadata.inspectionTraceId).toBe(result.inspection.id);
    }
    if (scenario.trailer === "inspection+enrichment") {
      expect(metadata.enrichmentTraceId).toBe(result.enrichment.traceId);
      expect(metadata.enrichmentStatus).toBe(result.enrichment.status);
    }
    if (approvalId) {
      // Blocked exits after the gate release the held reservation: the human grant stays reusable.
      expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBeUndefined();
    }
  });
});

// Follow-up to PR #273: an explicit malformed share TTL must never become the default-duration
// grant on the governed path — neither at the router's schema gate nor in the native handler.
describe("hub.grant_resource_share — explicit TTL validation", () => {
  const shareInput = {
    resourceKind: "memory",
    resourceId: "memory_surfaces",
    granteeWorkspaceId: "ws_partner",
    permission: "read"
  };
  const executedShareReceipts = (store: InMemoryHubStore) =>
    store.snapshot().receipts.filter((item) => item.toolName === "hub_grant_resource_share" && item.status === "executed");

  async function approveAndInvoke(store: InMemoryHubStore, toolInput: Record<string, unknown>) {
    const gated = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.grant_resource_share",
      toolInput
    });
    expect(gated.decision).toBe("needs_approval");
    const approvalId = approveGenerated(store, gated.approval, "approve share grant");
    return invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.grant_resource_share",
      toolInput,
      approvalId
    });
  }

  it.each([
    ["ttlMinutes as a numeric string", { ttlMinutes: "30" }],
    ["ttlMinutes as null", { ttlMinutes: null }],
    ["ttlMinutes as a boolean", { ttlMinutes: true }],
    ["an undeclared ttlMs as a string", { ttlMs: "60000" }],
    ["an undeclared ttlMs beside a valid ttlMinutes", { ttlMs: "soon", ttlMinutes: 30 }]
  ])("the router refuses %s before any approval is offered", async (_label, ttl) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const grantsBefore = structuredClone(store.snapshot().resourceShareGrants);
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.grant_resource_share",
      toolInput: { ...shareInput, ...ttl }
    });
    expect(["executed", "needs_approval"]).not.toContain(result.decision);
    expect(result.approval).toBeUndefined();
    expect(store.snapshot().resourceShareGrants).toEqual(grantsBefore);
    expect(executedShareReceipts(store)).toEqual([]);
  });

  it.each([
    ["zero", { ttlMinutes: 0 }],
    ["negative", { ttlMinutes: -5 }],
    ["a value that overflows in milliseconds", { ttlMinutes: Number.MAX_VALUE }]
  ])("an approved call with ttlMinutes %s mints no grant and no executed share receipt", async (_label, ttl) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const grantsBefore = structuredClone(store.snapshot().resourceShareGrants);
    let decision: string | undefined;
    try {
      decision = (await approveAndInvoke(store, { ...shareInput, ...ttl })).decision;
    } catch (error) {
      expect(String((error as Error).message)).toMatch(/positive, finite/);
    }
    expect(decision).not.toBe("executed");
    expect(store.snapshot().resourceShareGrants).toEqual(grantsBefore);
    expect(executedShareReceipts(store)).toEqual([]);
  });

  it.each([
    ["an omitted TTL", {}, 7 * 24 * 60 * 60 * 1000],
    ["ttlMinutes", { ttlMinutes: 60 }, 60 * 60 * 1000],
    ["a fractional ttlMinutes", { ttlMinutes: 0.5 }, 30 * 1000]
  ])("still executes with %s and the expected lifetime", async (_label, ttl, expectedMs) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const executed = await approveAndInvoke(store, { ...shareInput, ...ttl });
    expect(executed.decision).toBe("executed");
    const grant = (executed.output as { grant: { grantedAt: string; expiresAt: string } }).grant;
    expect(Date.parse(grant.expiresAt) - Date.parse(grant.grantedAt)).toBe(expectedMs);
  });

  // The handler is also reachable without the router's schema gate (direct native execution,
  // or a catalog row that does not declare the TTL fields), so it validates on its own.
  function runHandler(store: InMemoryHubStore, ttl: Record<string, unknown>) {
    return handleSharingRuns({
      dataset: store.snapshot(),
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      tool: { name: "hub.grant_resource_share" } as ToolExecutionInput["tool"],
      toolInput: { ...shareInput, ...ttl },
      executorBackend: "direct"
    } as ToolExecutionInput, { ...shareInput, ...ttl });
  }

  it.each([
    ["ttlMinutes as a numeric string", { ttlMinutes: "30" }],
    ["ttlMinutes as null", { ttlMinutes: null }],
    ["ttlMinutes as a boolean", { ttlMinutes: true }],
    ["ttlMinutes NaN", { ttlMinutes: Number.NaN }],
    ["ttlMinutes Infinity", { ttlMinutes: Number.POSITIVE_INFINITY }],
    ["ttlMinutes zero", { ttlMinutes: 0 }],
    ["ttlMinutes negative", { ttlMinutes: -5 }],
    ["ttlMs as a string", { ttlMs: "60000" }],
    ["ttlMs as null", { ttlMs: null }],
    ["ttlMs NaN", { ttlMs: Number.NaN }],
    ["ttlMs negative", { ttlMs: -1 }],
    ["a malformed ttlMs beside a valid ttlMinutes", { ttlMs: "soon", ttlMinutes: 30 }],
    ["a valid ttlMs beside a malformed ttlMinutes", { ttlMs: 60_000, ttlMinutes: "30" }]
  ])("the native handler refuses %s instead of granting the default lifetime", async (_label, ttl) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    await expect(runHandler(store, ttl)).rejects.toThrow(/hub\.grant_resource_share ttl(Ms|Minutes) must be a positive, finite number when provided\./);
    expect(store.snapshot().resourceShareGrants).toEqual(before.resourceShareGrants);
    expect(store.snapshot().receipts).toEqual(before.receipts);
  });

  it("the native handler refuses an overflowing ttlMinutes in core before any receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    await expect(runHandler(store, { ttlMinutes: Number.MAX_VALUE })).rejects.toThrow(
      /^Share grant ttlMs must be a positive, finite number of milliseconds \(at least 1\)\.$/
    );
    expect(store.snapshot().resourceShareGrants).toEqual(before.resourceShareGrants);
    expect(store.snapshot().receipts).toEqual(before.receipts);
  });

  it.each([
    ["a sub-millisecond ttlMs", { ttlMs: 0.5 }],
    ["a ttlMinutes that is under one millisecond", { ttlMinutes: 0.00001 }]
  ])("the native handler refuses %s in core before any receipt", async (_label, ttl) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = structuredClone(store.snapshot());
    await expect(runHandler(store, ttl)).rejects.toThrow(
      /^Share grant ttlMs must be a positive, finite number of milliseconds \(at least 1\)\.$/
    );
    expect(store.snapshot().resourceShareGrants).toEqual(before.resourceShareGrants);
    expect(store.snapshot().receipts).toEqual(before.receipts);
  });

  it("the native handler still grants a fractional ttlMinutes", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { grant } = await runHandler(store, { ttlMinutes: 0.5 }) as { grant: { grantedAt: string; expiresAt: string } };
    expect(Date.parse(grant.expiresAt) - Date.parse(grant.grantedAt)).toBe(30_000);
  });

  it.each([
    ["an omitted TTL", {}, 7 * 24 * 60 * 60 * 1000],
    ["ttlMinutes", { ttlMinutes: 60 }, 60 * 60 * 1000],
    ["ttlMs taking precedence over ttlMinutes", { ttlMs: 90_000, ttlMinutes: 60 }, 90_000]
  ])("the native handler still grants with %s", async (_label, ttl, expectedMs) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { grant } = await runHandler(store, ttl) as { grant: { grantedAt: string; expiresAt: string } };
    expect(Date.parse(grant.expiresAt) - Date.parse(grant.grantedAt)).toBe(expectedMs);
  });
});
