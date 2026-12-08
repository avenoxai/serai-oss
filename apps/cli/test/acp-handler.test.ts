import { describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore, type AcpDescriptor, type McpConnection } from "@serai/core";
import { invocationEnvelopeExitStatus } from "../src/dispatch/helpers.js";
import { handleAcpCommand } from "../src/handlers/acp.js";
import { handleExtensionsCommand } from "../src/handlers/extensions.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

const extensionDeps = {
  invokeGovernedCliTool: async () => ({}),
  composioAdapterFromEnv: () => undefined,
  composioToolManifestItems: () => [],
  projectCliMcpConnection: (connection: McpConnection | undefined) => connection
};

function freshStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

async function runAcp(store: InMemoryHubStore, command: string, flags: Record<string, unknown> = {}) {
  return await handleAcpCommand({
    command,
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR
  });
}

async function runExtension(store: InMemoryHubStore, command: string, flags: Record<string, unknown> = {}) {
  return await handleExtensionsCommand({
    command,
    argv: [],
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    ...extensionDeps
  });
}

async function activateRemoteSearch(store: InMemoryHubStore) {
  const catalog = await runExtension(store, "extensions:catalog") as {
    catalog: Array<{ id: string; slug: string }>;
  };
  const remote = catalog.catalog.find((entry) => entry.slug === "remote-mcp-http");
  expect(remote).toBeDefined();

  const installed = await runExtension(store, "extensions:install", {
    catalogEntryId: remote!.id,
    credentialRefs: "{\"authorization\":\"vault://supabase/mcp/remote-http\"}"
  }) as { resource: { id: string } };

  const bound = await runExtension(store, "extensions:bind", {
    installId: installed.resource.id,
    toolSlug: "search",
    allowedSurfaces: "codex"
  }) as { resource: { binding: { id: string } } };

  return await runExtension(store, "extensions:activate", {
    bindingId: bound.resource.binding.id,
    session: "acp-handler-session"
  });
}

describe("handleAcpCommand", () => {
  it("renders a descriptor, creates a session, and invokes an advertised tool", async () => {
    const store = freshStore();
    await activateRemoteSearch(store);

    const descriptor = await runAcp(store, "acp:descriptor", {
      session: "acp-handler-session"
    }) as {
      descriptor: { tools: Array<{ name: string }> };
      receipt: { toolName: string };
    };
    expect(descriptor.descriptor.tools.map((tool) => tool.name)).toContain("remote.search");
    expect(descriptor.receipt.toolName).toBe("hub_acp_render_descriptor");
    expect(JSON.stringify(descriptor)).not.toContain("vault://");

    const session = await runAcp(store, "acp:session", {
      session: "acp-handler-session",
      providerAdapter: "zed"
    }) as {
      acpSession: { id: string; providerAdapter?: string };
      receipt: { toolName: string };
    };
    expect(session.acpSession.providerAdapter).toBe("zed");
    expect(session.receipt.toolName).toBe("hub_acp_create_session");

    const invoked = await runAcp(store, "acp:invoke", {
      acpSessionId: session.acpSession.id,
      tool: "remote.search",
      input: "{\"query\":\"goose\"}"
    }) as {
      invocation: {
        decision: string;
        approval?: { toolName: string; status: string };
        receipt?: { toolName: string };
      };
    };
    expect(invoked.invocation).toMatchObject({
      decision: "needs_approval",
      approval: { toolName: "remote.search", status: "pending" },
      receipt: { toolName: "hub_invoke_tool" }
    });
  });

  it("rejects a tool that the ACP session did not advertise", async () => {
    const store = freshStore();
    await activateRemoteSearch(store);
    const session = await runAcp(store, "acp:session", {
      session: "acp-handler-session"
    }) as { acpSession: { id: string } };

    await expect(runAcp(store, "acp:invoke", {
      acpSessionId: session.acpSession.id,
      tool: "remote.missing",
      input: "{}"
    })).rejects.toThrow(/did not advertise tool remote\.missing/);
  });
});

/**
 * An active ACP session whose snapshot advertises exactly one route. Built through the store's own
 * append seams so the invoke below runs the real router against a tool the session may call.
 */
function advertiseRoute(store: InMemoryHubStore, input: { toolName: string; actorId?: string }): string {
  const actorId = input.actorId ?? ACTOR;
  const generatedAt = "2026-05-25T10:00:00.000Z";
  const descriptor: AcpDescriptor = {
    schemaVersion: "serai.acp.descriptor.v1",
    generatedAt,
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: "codex",
    sessionId: "acp-handler-session",
    tools: [{
      name: input.toolName,
      namespace: input.toolName.split(".")[0]!,
      description: "exit-status fixture route",
      riskLevel: "read",
      requiresApproval: false,
      inputSchema: { type: "object" },
      route: { toolName: input.toolName, through: "hub_invoke_tool" },
      source: { toolId: `fixture_${input.toolName}` }
    }],
    mcpServers: [],
    diagnostics: [],
    policy: {
      adapterOnly: true,
      toolCallsRouteThrough: "hub_invoke_tool",
      providerClaimsGrantPermissions: false,
      credentialsExposed: false
    }
  };
  const snapshot = store.appendAcpCapabilitySnapshot({
    id: `acp_snapshot_${input.toolName}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId,
    surface: "codex",
    sessionId: "acp-handler-session",
    descriptorHash: `fixture-hash-${input.toolName}`,
    descriptor,
    providerClaims: [],
    diagnostics: [],
    createdAt: generatedAt
  });
  return store.appendAcpSession({
    id: `acp_session_${input.toolName}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId,
    surface: "codex",
    agentSessionId: "acp-handler-session",
    status: "active",
    capabilitySnapshotId: snapshot.id,
    startedAt: generatedAt
  }).id;
}

describe("acp invoke exit status", () => {
  // The dispatcher derives the shell exit status from the payload the handler returns
  // (index.ts, `invocationEnvelopeExitStatus`), so these run the real handler and router and
  // read the status off the real payload.
  it("exits 1 when the routed call only requested approval, with the envelope intact", async () => {
    const store = freshStore();
    await activateRemoteSearch(store);
    const session = await runAcp(store, "acp:session", { session: "acp-handler-session" }) as { acpSession: { id: string } };

    const payload = await runAcp(store, "acp:invoke", {
      acpSessionId: session.acpSession.id,
      tool: "remote.search",
      input: "{\"query\":\"goose\"}"
    }) as { acpSession: { id: string }; invocation: { decision: string; approval?: { id: string } } };

    expect(payload.invocation.decision).toBe("needs_approval");
    expect(payload.invocation.approval?.id).toEqual(expect.any(String));
    expect(payload.acpSession.id).toBe(session.acpSession.id);
    expect(invocationEnvelopeExitStatus("acp:invoke", payload)).toBe(1);
    expect(invocationEnvelopeExitStatus("acp-invoke", payload)).toBe(1);
  });

  it("exits 0 when the routed call executed", async () => {
    const store = freshStore();
    const acpSessionId = advertiseRoute(store, { toolName: "hub.get_context" });

    const payload = await runAcp(store, "acp:invoke", {
      acpSessionId,
      tool: "hub.get_context",
      input: "{\"task\":\"acp exit status\"}"
    }) as { invocation: { decision: string; receipt: { status: string } } };

    expect(payload.invocation.decision).toBe("executed");
    expect(payload.invocation.receipt.status).toBe("executed");
    expect(invocationEnvelopeExitStatus("acp:invoke", payload)).toBe(0);
    expect(invocationEnvelopeExitStatus("acp-invoke", payload)).toBe(0);
  });

  it("exits 1 when the router blocked the call", async () => {
    const store = freshStore();
    const acpSessionId = advertiseRoute(store, { toolName: "fixture.unregistered_route" });

    const payload = await runAcp(store, "acp:invoke", {
      acpSessionId,
      tool: "fixture.unregistered_route",
      input: "{}"
    }) as { invocation: { decision: string; receipt: { status: string } } };

    expect(payload.invocation.decision).toBe("blocked");
    expect(payload.invocation.receipt.status).toBe("blocked");
    expect(invocationEnvelopeExitStatus("acp:invoke", payload)).toBe(1);
  });

  it.each([
    ["no invocation key", (payload: Record<string, unknown>) => { delete payload.invocation; }],
    ["an invocation without a decision", (payload: Record<string, unknown>) => { delete (payload.invocation as Record<string, unknown>).decision; }],
    ["an unrecognised decision", (payload: Record<string, unknown>) => { (payload.invocation as Record<string, unknown>).decision = "queued_for_review"; }],
    ["an invocation flattened to a string", (payload: Record<string, unknown>) => { payload.invocation = "executed"; }]
  ])("fails closed with exit 1 for an executed payload reshaped to carry %s", async (_label, reshape) => {
    const store = freshStore();
    const acpSessionId = advertiseRoute(store, { toolName: "hub.get_context" });
    const payload = structuredClone(await runAcp(store, "acp:invoke", {
      acpSessionId,
      tool: "hub.get_context",
      input: "{\"task\":\"acp exit status\"}"
    })) as Record<string, unknown>;
    expect(invocationEnvelopeExitStatus("acp:invoke", payload)).toBe(0);

    reshape(payload);

    expect(invocationEnvelopeExitStatus("acp:invoke", payload)).toBe(1);
  });
});
