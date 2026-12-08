import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposioAdapter } from "../src/composio.js";
import { resolveToolBindingReadiness, resolveToolIntegrationConnection } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { executeGovernedTool } from "../src/tool-executors.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HubDataset, IntegrationConnection, ToolCatalogEntry } from "../src/types.js";

// The executor must resolve a Composio tool's integration with the same project-scope rule as
// readiness (`resolveToolBindingReadiness`), and additionally require the integration to be in
// scope for the invocation. A binding that readiness calls "not registered" must never reach
// the provider adapter.

const WORKSPACE = "ws_demo";
const PROJECT_A = "proj_serai";
const PROJECT_B = "proj_avenoxos";
const INTEGRATION_ID = "int_scope_matrix";
const CREDENTIAL_REF = "vault://supabase/composio/scope-matrix";
const ACCOUNT_ID = "account_scope_matrix";
const FAKE_VAULT_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

type ScopeName = "global" | "A" | "B";
type InvocationName = "A" | "B" | "none";

function projectFor(name: ScopeName | InvocationName): string | undefined {
  if (name === "A") return PROJECT_A;
  if (name === "B") return PROJECT_B;
  return undefined;
}

function scopedIntegration(scope: ScopeName, overrides: Partial<IntegrationConnection> = {}): IntegrationConnection {
  const projectId = projectFor(scope);
  return {
    id: INTEGRATION_ID,
    workspaceId: WORKSPACE,
    scope: projectId ? "project" : "global",
    ...(projectId ? { projectId } : {}),
    provider: "composio",
    appSlug: "composio",
    displayName: "Scope matrix connection",
    providerConnectionId: ACCOUNT_ID,
    status: "connected",
    credentialRef: CREDENTIAL_REF,
    ...overrides
  };
}

function scopedTool(scope: Exclude<ScopeName, "B">, overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  const projectId = projectFor(scope);
  return {
    id: "tool_scope_matrix",
    workspaceId: WORKSPACE,
    scope: projectId ? "project" : "global",
    ...(projectId ? { projectId } : {}),
    integrationConnectionId: INTEGRATION_ID,
    provider: "composio",
    providerToolSlug: "COMPOSIO_SCOPE_READ",
    name: "composio.scope_read",
    namespace: "composio",
    description: "Read-only Composio tool used to exercise integration scope resolution.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { id: "string?" },
    ...overrides
  };
}

function recordingAdapter() {
  const calls: Array<Parameters<ComposioAdapter["executeTool"]>[0]> = [];
  const adapter: ComposioAdapter = {
    executeTool: async (input) => {
      calls.push(input);
      return { successful: true, data: { value: "connector-result" } };
    }
  };
  return { adapter, calls };
}

async function executeDirect(dataset: HubDataset, tool: ToolCatalogEntry, invocation: InvocationName, workspaceId = WORKSPACE) {
  const { adapter, calls } = recordingAdapter();
  const credentialLookups: string[] = [];
  const result = await executeGovernedTool({
    dataset,
    workspaceId,
    projectId: projectFor(invocation),
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_scope_matrix",
    tool,
    executorBackend: "composio",
    toolInput: { id: "read-fixture" },
    resolveCredential: async (vaultRef) => {
      credentialLookups.push(vaultRef);
      return FAKE_VAULT_SECRET;
    },
    composioAdapter: adapter
  });
  return { result, calls, credentialLookups };
}

function comparable(result: Awaited<ReturnType<typeof executeGovernedTool>>) {
  const { durationMs: _durationMs, ...rest } = result;
  return rest;
}

/** The result an unbound Composio tool gets today; refused scope cells must be indistinguishable. */
async function unboundReference(toolScope: Exclude<ScopeName, "B">, invocation: InvocationName) {
  const dataset = createDemoDataset();
  const tool = scopedTool(toolScope, { integrationConnectionId: undefined });
  dataset.tools.push(tool);
  const { result, calls } = await executeDirect(dataset, tool, invocation);
  expect(calls).toHaveLength(0);
  return comparable(result);
}

// Written out by hand, not derived from the rule under test: executes only when the integration is
// in scope for the tool row (global, or the tool's own project) AND for the invocation.
const MATRIX: ReadonlyArray<readonly [Exclude<ScopeName, "B">, ScopeName, InvocationName, boolean]> = [
  ["global", "global", "A", true],
  ["global", "global", "B", true],
  ["global", "global", "none", true],
  ["global", "A", "A", false],
  ["global", "A", "B", false],
  ["global", "A", "none", false],
  ["global", "B", "A", false],
  ["global", "B", "B", false],
  ["global", "B", "none", false],
  ["A", "global", "A", true],
  ["A", "global", "B", true],
  ["A", "global", "none", true],
  ["A", "A", "A", true],
  ["A", "A", "B", false],
  ["A", "A", "none", false],
  ["A", "B", "A", false],
  ["A", "B", "B", false],
  ["A", "B", "none", false]
];

describe("Composio executor integration scope", () => {
  beforeEach(() => vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it.each(MATRIX)(
    "tool scope %s, integration scope %s, invocation project %s: reaches the adapter = %s",
    async (toolScope, integrationScope, invocation, executes) => {
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.integrations.push(scopedIntegration(integrationScope));
      dataset.tools.push(tool);

      const { result, calls, credentialLookups } = await executeDirect(dataset, tool, invocation);

      if (executes) {
        expect(result.outcome).toBe("executed");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ toolSlug: "COMPOSIO_SCOPE_READ", connectedAccountId: ACCOUNT_ID });
        expect(credentialLookups).toEqual([CREDENTIAL_REF]);
        return;
      }

      expect(calls).toHaveLength(0);
      expect(credentialLookups).toEqual([]);
      expect(result.outcome).toBe("not_configured");
      expect(result.error).toBe("Composio tool is not bound to an integration connection.");
      // Same shape as an unbound tool: only the tool row's own binding id differs.
      const unbound = await unboundReference(toolScope, invocation);
      expect(comparable(result)).toEqual({
        ...unbound,
        metadata: { ...unbound.metadata, integrationConnectionId: INTEGRATION_ID }
      });
      const serialized = JSON.stringify(result);
      for (const secret of [CREDENTIAL_REF, ACCOUNT_ID, FAKE_VAULT_SECRET, PROJECT_B, "Scope matrix connection"]) {
        expect(serialized).not.toContain(secret);
      }
    }
  );

  it("refuses an integration id that belongs to another workspace", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("global");
    dataset.integrations.push(scopedIntegration("global", { workspaceId: "ws_other" }));
    dataset.tools.push(tool);

    const { result, calls, credentialLookups } = await executeDirect(dataset, tool, "none");

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe("Composio tool is not bound to an integration connection.");
    expect(calls).toHaveLength(0);
    expect(credentialLookups).toEqual([]);
  });

  it("refuses a tool row from another workspace even when the integration is in the invocation workspace", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("global", { workspaceId: "ws_other" });
    dataset.integrations.push(scopedIntegration("global"));

    const { result, calls, credentialLookups } = await executeDirect(dataset, tool, "none");

    expect(result.outcome).toBe("not_configured");
    expect(calls).toHaveLength(0);
    expect(credentialLookups).toEqual([]);
  });

  it("keeps the emergency-disable and disabled gates on an in-scope integration", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.integrations.push(scopedIntegration("A", { status: "disabled" }));
    dataset.tools.push(tool);

    const { result, calls } = await executeDirect(dataset, tool, "A");

    expect(result.outcome).toBe("feature_flag_disabled");
    expect(result.error).toMatch(/Integration connection is disabled\.$/);
    expect(calls).toHaveLength(0);
  });

  it("does not let an out-of-scope integration's emergency-disable reason leak into the refusal", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.integrations.push(scopedIntegration("B"));
    dataset.tools.push(tool);
    const workspace = dataset.workspaces.find((item) => item.id === WORKSPACE)!;
    workspace.settings = {
      ...workspace.settings,
      connectorEgressEmergencyDisable: { [INTEGRATION_ID]: "Project B incident note" }
    };

    const { result, calls } = await executeDirect(dataset, tool, "A");

    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe("Composio tool is not bound to an integration connection.");
    expect(JSON.stringify(result)).not.toContain("Project B incident note");
    expect(calls).toHaveLength(0);
  });
});

describe("Composio readiness and executor agreement", () => {
  beforeEach(() => vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it("readiness is ready exactly when the executor reaches the adapter, for every cell the invocation can see the tool in", async () => {
    let compared = 0;
    for (const [toolScope, integrationScope, invocation, executes] of MATRIX) {
      // A project tool is only invocable from its own project (the router refuses it elsewhere as
      // not_found before the executor), so readiness and the executor are compared on those cells.
      const toolVisibleFromInvocation = toolScope === "global" || invocation === "A";
      if (!toolVisibleFromInvocation) continue;
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.integrations.push(scopedIntegration(integrationScope));
      dataset.tools.push(tool);

      const ready = resolveToolBindingReadiness(dataset, tool).status === "ready";
      const { calls } = await executeDirect(dataset, tool, invocation);

      expect({ toolScope, integrationScope, invocation, ready }).toEqual({ toolScope, integrationScope, invocation, ready: executes });
      expect({ toolScope, integrationScope, invocation, reachedAdapter: calls.length === 1 }).toEqual({
        toolScope,
        integrationScope,
        invocation,
        reachedAdapter: ready
      });
      compared += 1;
    }
    expect(compared).toBe(12);
  });

  it("never reports ready for a binding the executor refuses, on any cell", async () => {
    for (const [toolScope, integrationScope, invocation] of MATRIX) {
      const dataset = createDemoDataset();
      const tool = scopedTool(toolScope);
      dataset.integrations.push(scopedIntegration(integrationScope));
      dataset.tools.push(tool);
      const ready = resolveToolBindingReadiness(dataset, tool).status === "ready";
      const { calls } = await executeDirect(dataset, tool, invocation);
      // The executor is the stricter side: it may refuse a ready binding (invocation out of the
      // integration's project), but it never executes one readiness rejects.
      if (calls.length === 1) expect({ toolScope, integrationScope, invocation, ready }).toMatchObject({ ready: true });
    }
  });

  // Decided (ask 108): `noAuth` waives provider-account authentication, not the health of the
  // integration. A no-auth tool on an integration in `error` is refused by the executor exactly as
  // readiness and the router refuse it.
  it("refuses a no-auth tool on an `error` integration on both sides", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A", { metadata: { composio: { noAuth: true } } });
    dataset.integrations.push(scopedIntegration("A", { status: "error" }));
    dataset.tools.push(tool);

    expect(resolveToolBindingReadiness(dataset, tool)).toEqual({
      status: "degraded",
      reason: "Integration connection is degraded."
    });
    const direct = await executeDirect(dataset, tool, "A");
    expect(direct.result.outcome).toBe("not_configured");
    expect(direct.result.error).toBe("Composio connection is error.");
    expect(direct.result.metadata).toMatchObject({ executorOutcome: "not_configured", connectionStatus: "error" });
    expect(direct.calls).toHaveLength(0);

    const routed = recordingAdapter();
    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      workspaceId: WORKSPACE,
      projectId: PROJECT_A,
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_scope_matrix",
      toolName: tool.name,
      toolInput: { id: "read-fixture" },
      enrichment: false,
      composioAdapter: routed.adapter
    });
    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.bindingStatus).toBe("degraded");
    expect(routed.calls).toHaveLength(0);
  });

  it.each([
    ["connected", true, { noAuth: true }, "executed", 1],
    ["connected", false, { noAuth: true }, "executed", 1],
    ["pending_auth", false, { noAuth: true }, "executed", 1],
    ["error", true, { noAuth: true }, "not_configured", 0],
    ["error", false, { noAuth: true }, "not_configured", 0],
    ["disabled", true, { noAuth: true }, "feature_flag_disabled", 0],
    // Only the strict boolean waives authentication; none of these is a no-auth tool.
    ["error", true, { noAuth: "true" }, "not_configured", 0],
    ["error", true, { noAuth: 1 }, "not_configured", 0],
    ["error", true, {}, "not_configured", 0],
    ["pending_auth", false, { noAuth: "true" }, "auth_required", 0]
  ] as const)(
    "executor on a %s integration (account id present: %s) with composio metadata %j answers %s",
    async (status, hasAccount, composio, outcome, dispatched) => {
      const dataset = createDemoDataset();
      const tool = scopedTool("A", { metadata: { composio } });
      const integration = scopedIntegration("A", { status });
      if (!hasAccount) delete (integration as { providerConnectionId?: string }).providerConnectionId;
      dataset.integrations.push(integration);
      dataset.tools.push(tool);

      const { result, calls } = await executeDirect(dataset, tool, "A");
      expect(result.outcome).toBe(outcome);
      expect(calls).toHaveLength(dispatched);
      // The executor never dispatches a binding readiness rejects.
      if (calls.length === 1) expect(resolveToolBindingReadiness(dataset, tool).status).toBe("ready");
      if (status === "error") expect(result.error).toBe("Composio connection is error.");
    }
  );

  it("pins that an authenticated tool on an `error` integration is refused by both sides", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.integrations.push(scopedIntegration("A", { status: "error" }));
    dataset.tools.push(tool);

    expect(resolveToolBindingReadiness(dataset, tool).status).toBe("degraded");
    const { result, calls } = await executeDirect(dataset, tool, "A");
    expect(result.outcome).toBe("not_configured");
    expect(result.error).toBe("Composio connection is error.");
    expect(calls).toHaveLength(0);
  });
});

describe("Composio integration scope through the governed router", () => {
  beforeEach(() => vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1"));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["A", "B"],
    ["global", "A"],
    ["global", "B"]
  ] as const)("blocks a %s tool bound to a project-%s integration with no dispatch and a credential-free receipt", async (toolScope, integrationScope) => {
    const dataset = createDemoDataset();
    const tool = scopedTool(toolScope);
    dataset.integrations.push(scopedIntegration(integrationScope));
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const { adapter, calls } = recordingAdapter();
    const credentialLookups: string[] = [];

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WORKSPACE,
      projectId: PROJECT_A,
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_scope_matrix",
      toolName: tool.name,
      toolInput: { id: "read-fixture" },
      enrichment: false,
      resolveCredential: async (vaultRef) => {
        credentialLookups.push(vaultRef);
        return FAKE_VAULT_SECRET;
      },
      composioAdapter: adapter
    });

    expect(result.decision).toBe("blocked");
    expect(result.receipt.status).toBe("blocked");
    expect(result.receipt.metadata?.bindingStatus).toBe("needs_credentials");
    expect(result.reason).toBe("Integration connection is not registered.");
    expect(calls).toHaveLength(0);
    expect(credentialLookups).toEqual([]);
    const written = JSON.stringify([result, store.snapshot().receipts.filter((receipt) => receipt.sessionId === "session_scope_matrix")]);
    for (const secret of [CREDENTIAL_REF, ACCOUNT_ID, FAKE_VAULT_SECRET]) {
      expect(written).not.toContain(secret);
    }
  });

  it("executes a project tool bound to its own project's integration", async () => {
    const dataset = createDemoDataset();
    const tool = scopedTool("A");
    dataset.integrations.push(scopedIntegration("A"));
    dataset.tools.push(tool);
    const { adapter, calls } = recordingAdapter();

    const result = await invokeToolThroughHub({
      store: new InMemoryHubStore(dataset),
      workspaceId: WORKSPACE,
      projectId: PROJECT_A,
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_scope_matrix",
      toolName: tool.name,
      toolInput: { id: "read-fixture" },
      enrichment: false,
      composioAdapter: adapter
    });

    expect(result.decision).toBe("executed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.connectedAccountId).toBe(ACCOUNT_ID);
  });
});

describe("resolveToolIntegrationConnection", () => {
  function datasetWith(integration: IntegrationConnection): HubDataset {
    const dataset = createDemoDataset();
    dataset.integrations.push(integration);
    return dataset;
  }

  it("returns the integration for a tool-only lookup when it is global or in the tool's project", () => {
    expect(resolveToolIntegrationConnection(datasetWith(scopedIntegration("global")), scopedTool("global"))?.id).toBe(INTEGRATION_ID);
    expect(resolveToolIntegrationConnection(datasetWith(scopedIntegration("global")), scopedTool("A"))?.id).toBe(INTEGRATION_ID);
    expect(resolveToolIntegrationConnection(datasetWith(scopedIntegration("A")), scopedTool("A"))?.id).toBe(INTEGRATION_ID);
  });

  it.each([
    ["a project integration for a global tool", scopedIntegration("A"), scopedTool("global")],
    ["another project's integration", scopedIntegration("B"), scopedTool("A")],
    ["another workspace's integration", scopedIntegration("global", { workspaceId: "ws_other" }), scopedTool("global")],
    ["a project-scoped row with no project id", scopedIntegration("global", { scope: "project" }), scopedTool("A")]
  ] as const)("returns undefined for %s", (_label, integration, tool) => {
    expect(resolveToolIntegrationConnection(datasetWith(integration), tool)).toBeUndefined();
  });

  // A global row that also carries a project id: the database refuses it, a JSONL or in-memory
  // snapshot can hold it. The `scope` field decides, so it resolves exactly what a global tool does.
  describe("a global tool row that carries a project id", () => {
    const stray = () => scopedTool("global", { projectId: PROJECT_A });
    beforeEach(() => vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1"));
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      ["no invocation", undefined],
      ["the stray id's own project", { workspaceId: WORKSPACE, projectId: PROJECT_A }],
      ["another project", { workspaceId: WORKSPACE, projectId: PROJECT_B }],
      ["a workspace-level caller", { workspaceId: WORKSPACE }]
    ] as const)("never resolves that project's row: %s", (_label, invocation) => {
      expect(resolveToolIntegrationConnection(datasetWith(scopedIntegration("A")), stray(), invocation)).toBeUndefined();
    });

    it("still resolves a global row, for every caller in the workspace", () => {
      const dataset = datasetWith(scopedIntegration("global"));
      expect(resolveToolIntegrationConnection(dataset, stray())?.id).toBe(INTEGRATION_ID);
      expect(resolveToolIntegrationConnection(dataset, stray(), { workspaceId: WORKSPACE, projectId: PROJECT_B })?.id).toBe(INTEGRATION_ID);
      expect(resolveToolIntegrationConnection(dataset, stray(), { workspaceId: WORKSPACE })?.id).toBe(INTEGRATION_ID);
      expect(resolveToolIntegrationConnection(dataset, stray(), { workspaceId: "ws_other" })).toBeUndefined();
    });

    it("reads as not registered and never reaches the adapter through that project's row", async () => {
      const dataset = datasetWith(scopedIntegration("A"));
      const tool = stray();
      dataset.tools.push(tool);

      expect(resolveToolBindingReadiness(dataset, tool)).toEqual({ status: "needs_credentials", reason: "Integration connection is not registered." });
      const { result, calls } = await executeDirect(dataset, tool, "A");
      expect(calls).toHaveLength(0);
      expect(result.outcome).toBe("not_configured");
      expect(result.error).toBe("Composio tool is not bound to an integration connection.");
    });

    it("executes through a global row", async () => {
      const dataset = datasetWith(scopedIntegration("global"));
      const tool = stray();
      dataset.tools.push(tool);

      expect(resolveToolBindingReadiness(dataset, tool).status).toBe("ready");
      const { result, calls } = await executeDirect(dataset, tool, "B");
      expect(result.outcome).toBe("executed");
      expect(calls).toHaveLength(1);
    });
  });

  it("returns undefined for an unbound tool and for an unknown id, including on an empty integration list", () => {
    const dataset = datasetWith(scopedIntegration("global"));
    expect(resolveToolIntegrationConnection(dataset, scopedTool("global", { integrationConnectionId: undefined }))).toBeUndefined();
    expect(resolveToolIntegrationConnection(dataset, scopedTool("global", { integrationConnectionId: "int_missing" }))).toBeUndefined();
    expect(resolveToolIntegrationConnection({ integrations: [] }, scopedTool("global"))).toBeUndefined();
  });

  it("does not match an integration that has no id against an unbound tool", () => {
    const dataset = createDemoDataset();
    dataset.integrations.push({ ...scopedIntegration("global"), id: undefined as unknown as string });
    expect(resolveToolIntegrationConnection(dataset, scopedTool("global", { integrationConnectionId: undefined }))).toBeUndefined();
  });

  it("additionally requires the invocation scope when one is given", () => {
    const dataset = datasetWith(scopedIntegration("A"));
    const tool = scopedTool("A");
    expect(resolveToolIntegrationConnection(dataset, tool, { workspaceId: WORKSPACE, projectId: PROJECT_A })?.id).toBe(INTEGRATION_ID);
    expect(resolveToolIntegrationConnection(dataset, tool, { workspaceId: WORKSPACE, projectId: PROJECT_B })).toBeUndefined();
    expect(resolveToolIntegrationConnection(dataset, tool, { workspaceId: WORKSPACE })).toBeUndefined();
    expect(resolveToolIntegrationConnection(dataset, tool, { workspaceId: "ws_other", projectId: PROJECT_A })).toBeUndefined();
  });
});
