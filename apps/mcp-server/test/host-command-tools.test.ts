import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";
import {
  FLEET_REMOTE_SSH_BASE_ARGS_V0,
  createDemoDataset,
  fleetSshScriptRequestArgvV1,
  InMemoryHubStore,
  normalizeHostCommandV0,
  renderFleetSshScriptV1,
  sha256,
  sha256HostFile,
  stableJson,
  type HostCommandRequestV0,
  type HostCommandRuntimeAdapterV0,
  type NormalizedHostCommandDescriptorV0
} from "@serai/core";
import { z } from "zod";
import {
  configureStdioHostCommandAdapter,
  dispatchActiveToolCall,
  resolveStdioHostCommandAdapter,
  getRuntimeStore,
  jsonResponse,
  mcpToolError,
  toolLoader
} from "../src/server-context.js";
import {
  hostCommandRequestSchema,
  HOST_COMMAND_SCHEMA_PARITY,
  parseHostCommandInvocationInput,
  registerInvocationsTools
} from "../src/tools/invocations.js";
import { invokeGovernedHostCommand } from "../src/tools/public-invocation.js";
import { HostCommandRuntimeUnavailableError, buildMcpFailureEnvelope } from "../src/errors.js";
import { createProductionMcpHostCommandAdapters } from "../src/host-command-runtime.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" as const };
const originalHostCommandEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;

function throwingAdapter(): HostCommandRuntimeAdapterV0 {
  const argv = ["api", "repos/example/demo"];
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId: "gh-v1",
    hostId: "host-mcp-test",
    executablePath: "/opt/gh",
    executableSha256: "a".repeat(64),
    argv,
    argvHash: sha256(argv),
    boundFiles: [],
    credentials: [],
    timeoutMs: 20_000,
    outputLimitBytes: 65_536,
    riskLevel: "read",
    inspection: { readOnly: true }
  };
  return {
    hostId: async () => descriptor.hostId,
    normalize: async () => ({ descriptor, descriptorHash: sha256(descriptor), canonicalJson: stableJson(descriptor) }),
    executeClaimed: vi.fn(async () => { throw new Error("adapter failed after claim"); })
  };
}

function truncatedAdapter(outputCanary: string): HostCommandRuntimeAdapterV0 {
  const adapter = throwingAdapter();
  return {
    ...adapter,
    executeClaimed: vi.fn(async () => ({
      durationMs: 1,
      exitCode: 0,
      stdout: outputCanary,
      truncated: true
    }))
  };
}

function dbCostAdapter(stdout = "[]\n"): HostCommandRuntimeAdapterV0 {
  const argv = ["/repo/scripts/db-q.mjs", "SELECT 'Q00_ANCHOR_START' AS statement_id"];
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId: "db-cost-snapshot-v1",
    hostId: "host-mcp-db-cost-test",
    executablePath: "/usr/bin/node",
    executableSha256: "a".repeat(64),
    argv,
    argvHash: sha256(argv),
    boundFiles: [{ path: "/repo/scripts/db-q.mjs", sha256: "b".repeat(64) }],
    credentials: [],
    timeoutMs: 5_000,
    outputLimitBytes: 65_536,
    riskLevel: "read",
    inspection: { family: "database-cost-snapshot", statementId: "Q00_ANCHOR_START" }
  };
  return {
    hostId: async () => descriptor.hostId,
    normalize: async () => ({ descriptor, descriptorHash: sha256(descriptor), canonicalJson: stableJson(descriptor) }),
    executeClaimed: vi.fn(async () => ({ durationMs: 1, exitCode: 0, stdout }))
  };
}

function fleetAdapter(resolverId: "git-v1" | "ssh-script-v1"): HostCommandRuntimeAdapterV0 {
  const script = {
    rendererId: "probe" as const,
    params: {
      repoPath: "/opt/serai-fleet",
      envFile: "/opt/serai-fleet/.env",
      providers: ["codex" as const]
    }
  };
  const argv = resolverId === "ssh-script-v1"
    ? [...FLEET_REMOTE_SSH_BASE_ARGS_V0, "fleet@example.test", renderFleetSshScriptV1(script)]
    : ["fetch", "origin", "main"];
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId,
    hostId: "host-mcp-fleet-test",
    executablePath: resolverId === "ssh-script-v1" ? "/usr/bin/ssh" : "/usr/bin/git",
    executableSha256: "a".repeat(64),
    argv,
    argvHash: sha256(argv),
    boundFiles: resolverId === "git-v1"
      ? [{ path: "/usr/bin/ssh", sha256: "b".repeat(64) }]
      : [],
    credentials: [],
    timeoutMs: 120_000,
    outputLimitBytes: 4 * 1024 * 1024,
    riskLevel: "external",
    inspection: { family: resolverId === "ssh-script-v1" ? "fleet-remote-ssh-probe" : "fleet-git" },
    ...(resolverId === "git-v1" ? {
      workingDirectory: "/repo",
      environment: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: "'/usr/bin/ssh' -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -T"
      }
    } : {})
  };
  return {
    hostId: async () => descriptor.hostId,
    normalize: async () => ({ descriptor, descriptorHash: sha256(descriptor), canonicalJson: stableJson(descriptor) }),
    executeClaimed: vi.fn(async () => ({ durationMs: 1, exitCode: 0, stdout: "ok\n" }))
  };
}

function artifactFleetAdapter(artifactRoot: string): HostCommandRuntimeAdapterV0 {
  return {
    hostId: async () => "host-mcp-artifact-test",
    normalize: async (request, normalizedScope) => await normalizeHostCommandV0({
      request,
      scope: normalizedScope,
      runtime: {
        hostId: () => "host-mcp-artifact-test",
        profiles: () => [{
          resolverId: "ssh-script-v1",
          executablePath: "/usr/bin/ssh",
          executableSha256: "a".repeat(64),
          allowedDestinations: ["fleet@example.test"],
          allowedArtifactRoots: [artifactRoot]
        }],
        realpath: (path) => path,
        sha256File: () => "a".repeat(64)
      }
    }),
    executeClaimed: vi.fn(async () => ({ durationMs: 1, exitCode: 0, stdout: "ok\n" }))
  };
}

const fleetHostCommandRequests: Array<{
  resolverId: "git-v1" | "ssh-script-v1";
  request: HostCommandRequestV0;
}> = [
  {
    resolverId: "ssh-script-v1",
    request: {
      version: 0,
      command: "fleet-ssh-script",
      argv: fleetSshScriptRequestArgvV1("fleet@example.test", {
        rendererId: "probe",
        params: {
          repoPath: "/opt/serai-fleet",
          envFile: "/opt/serai-fleet/.env",
          providers: ["codex"]
        }
      })
    }
  },
  {
    resolverId: "git-v1",
    request: { version: 0, command: "fleet-git", argv: ["fetch", "origin", "main"] }
  }
];

beforeEach(() => {
  process.env.SERAI_HOST_COMMAND_ENABLED = "1";
});

beforeAll(() => {
  registerInvocationsTools();
  toolLoader.loadDomain("invocations");
});

afterEach(() => {
  configureStdioHostCommandAdapter(undefined);
  if (originalHostCommandEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
  else process.env.SERAI_HOST_COMMAND_ENABLED = originalHostCommandEnabled;
});


describe("hub_invoke_host_command surface", () => {
  it("carries a safe approved-artifact identity through the MCP approval surface", async () => {
    const artifactRoot = "/opt/serai-fleet/.serai/cache/fleets";
    const targetPath = `${artifactRoot}/group/manifest.json`;
    const adapter = artifactFleetAdapter(artifactRoot);
    const store = new InMemoryHubStore(createDemoDataset());
    const pending = await invokeGovernedHostCommand({
      store,
      scope,
      adapter,
      request: {
        version: 0,
        command: "fleet-ssh-script",
        argv: fleetSshScriptRequestArgvV1("fleet@example.test", {
          rendererId: "read-file",
          params: { artifactRoot, path: targetPath }
        })
      }
    });

    expect(pending).toMatchObject({
      decision: "needs_approval",
      approval: {
        metadata: {
          hostCommandArtifactRootHash: sha256(artifactRoot),
          hostCommandArtifactRelativePath: "group/manifest.json",
          hostCommandArtifactTargetHash: sha256(targetPath)
        }
      }
    });
    expect(JSON.stringify(pending)).not.toContain(artifactRoot);

    await expect(invokeGovernedHostCommand({
      store,
      scope,
      adapter,
      request: {
        version: 0,
        command: "fleet-ssh-script",
        argv: [
          "fleet@example.test",
          "read-file",
          JSON.stringify({ artifactRoot, path: "/opt/serai-fleet/unapproved/result.json" })
        ]
      }
    })).rejects.toThrow(/artifact root|path|allowlisted/i);
  });

  it("rejects unknown fields through the production stdio dispatcher before execution", async () => {
    const adapter = throwingAdapter();
    const normalize = vi.spyOn(adapter, "normalize");
    configureStdioHostCommandAdapter(adapter);
    const receiptCount = getRuntimeStore().snapshot().receipts.length;

    // A schema rejection resolves as the structured invalid_tool_input result that names the
    // offending field, instead of a thrown ZodError the agent only ever saw as a generic failure.
    const rejected = await dispatchActiveToolCall("hub_invoke_host_command", {
      version: 0,
      command: "gh",
      argv: [],
      surprise: true
    }) as { isError?: boolean; content: Array<{ text: string }> };

    expect(rejected.isError).toBe(true);
    const payload = JSON.parse(rejected.content[0]!.text) as {
      error: string;
      requestedTool: string;
      rejectedFields: Array<{ field: string; code: string; message: string }>;
    };
    expect(payload).toMatchObject({ error: "invalid_tool_input", requestedTool: "hub_invoke_host_command" });
    expect(payload.rejectedFields).toContainEqual({
      field: "surprise",
      code: "unsupported_field",
      message: 'Field "surprise" is not supported by hub_invoke_host_command.'
    });
    expect(rejected.content[0]!.text).not.toMatch(/ZodError|unrecognized_keys|"issues"/);
    expect(normalize).not.toHaveBeenCalled();
    expect(adapter.executeClaimed).not.toHaveBeenCalled();
    expect(getRuntimeStore().snapshot().receipts).toHaveLength(receiptCount);
  });

  it("accepts a resume-only invocation without reconstructing the sealed command", () => {
    const entry = toolLoader.getEntry("hub_invoke_host_command");
    expect(entry).toBeDefined();
    const surfaceSchema = z.object(entry!.inputSchema as z.ZodRawShape).strict();

    expect(surfaceSchema.safeParse({ resumeHandle: "resume-host-command" }).success).toBe(true);
    expect(parseHostCommandInvocationInput({ resumeHandle: " resume-host-command " })).toEqual({
      resumeHandle: "resume-host-command"
    });
    expect(() => parseHostCommandInvocationInput({
      resumeHandle: "resume-host-command",
      version: 0,
      command: "gh",
      argv: []
    })).toThrow(/resumeHandle combined with version, command, argv is not accepted/i);
  });

  it("keeps the request schema aligned and closed at request and credential-reference levels", () => {
    expect(HOST_COMMAND_SCHEMA_PARITY).toBe(true);
    const base = { version: 0, command: "gh", argv: ["api", "repos/example/demo"] };
    expect(hostCommandRequestSchema.safeParse({ ...base, extra: true }).success).toBe(false);
    expect(hostCommandRequestSchema.safeParse({
      ...base,
      credentialRefs: { token: { kind: "vault", ref: "vault://github/test", extra: true } }
    }).success).toBe(false);
    expect(hostCommandRequestSchema.safeParse(base).success).toBe(true);
  });

  it("reports the tool unavailable when no host adapter is injected", async () => {
    const seed = createDemoDataset();
    const workspace = seed.workspaces.find((row) => row.id === scope.workspaceId)!;
    const request = { version: 0 as const, command: "gh", argv: ["api", "repos/example/demo"] };
    for (const [enabled, allowed, gate] of [
      [false, true, "process-env"],
      [true, false, "workspace.allowHostExecution"],
      [true, true, "secure-config"]
    ] as const) {
      process.env.SERAI_HOST_COMMAND_ENABLED = enabled ? "1" : "0";
      workspace.settings = { ...workspace.settings, allowHostExecution: allowed };
      const error = await invokeGovernedHostCommand({
        store: new InMemoryHubStore(seed), scope, request
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostCommandRuntimeUnavailableError);
      if (!(error instanceof HostCommandRuntimeUnavailableError)) throw new Error("expected a host runtime gate");
      expect(error).toMatchObject({ gate, code: "host_command_runtime_unavailable" });
      expect(error.guidance).toMatch(/per-call approval cannot/i);
      expect(buildMcpFailureEnvelope(error).code).toBe("HOST_RUNTIME_UNAVAILABLE");
    }
  });

  it("renders a workspace gate even when a host adapter is present", async () => {
    const seed = createDemoDataset();
    const workspace = seed.workspaces.find((row) => row.id === scope.workspaceId)!;
    workspace.settings = { ...workspace.settings, allowHostExecution: false };
    const adapter = throwingAdapter();
    const normalize = vi.spyOn(adapter, "normalize");
    const error = await invokeGovernedHostCommand({
      store: new InMemoryHubStore(seed),
      scope,
      request: { version: 0, command: "gh", argv: ["api", "repos/example/demo"] },
      adapter
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(HostCommandRuntimeUnavailableError);
    const rendered = mcpToolError(error, "hub_invoke_host_command");
    expect(rendered.structuredContent).toMatchObject({
      code: "HOST_RUNTIME_UNAVAILABLE",
      gate: "workspace.allowHostExecution",
      recovery: expect.stringMatching(/allowHostExecution.*approval cannot override/i)
    });
    expect(rendered.content[0]?.text).toMatch(/allowHostExecution.*approval cannot override/i);
    expect(normalize).not.toHaveBeenCalled();
  });

  it("preserves ambiguity when the adapter throws after MCP claims the ticket", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter = throwingAdapter();
    const resumeScope = { sessionId: "session_skeleton", runId: "run_approval_demo" };
    const pending = await invokeGovernedHostCommand({
      store,
      scope,
      ...resumeScope,
      request: { version: 0, command: "gh", argv: ["api", "repos/example/demo"] },
      adapter
    });
    if (!("decision" in pending) || pending.decision !== "needs_approval" || !pending.approval || !pending.resumeHandle) {
      throw new Error("expected host command approval");
    }
    const waiting = await invokeGovernedHostCommand({ store, scope, ...resumeScope, resumeHandle: pending.resumeHandle, adapter });
    if (!("requestReceiptId" in waiting)) throw new Error("expected the persisted request receipt reference");
    expect(store.snapshot().receipts.some((receipt) => receipt.id === waiting.requestReceiptId)).toBe(true);
    const waitingResponse = jsonResponse(waiting);
    expect(waitingResponse.isError).toBe(true);
    expect(JSON.parse(waitingResponse.content[0]!.text)).toMatchObject({
      status: "resume_pending", resumeHandle: pending.resumeHandle,
      requestReceiptId: waiting.requestReceiptId,
      failure: { code: "APPROVAL_REQUIRED", receiptId: waiting.requestReceiptId }
    });
    store.decideApproval({
      ...scope,
      ...resumeScope,
      approvalId: pending.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve MCP ambiguity fixture",
      ownerOverride: true
    });
    const attempt = invokeGovernedHostCommand({
      store,
      scope,
      ...resumeScope,
      resumeHandle: pending.resumeHandle,
      adapter
    });
    await expect(attempt).rejects.toThrow("host_command_execution_ambiguous");
    const error = await attempt.catch((cause: unknown) => cause);
    const rendered = mcpToolError(error);
    expect(rendered.structuredContent.failure).toMatchObject({
      code: "DURABLE_WRITE_UNCONFIRMED", retryable: false, doNotRetrySameRoute: true,
      recovery: expect.stringMatching(/host.*reconcile.*invocation.*execution evidence.*reservation.*before any new attempt/i)
    });
  });

  it("keeps pending and claim-rejected envelopes bound to the authored session and run", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter = throwingAdapter();
    const authoredScope = { sessionId: "session_skeleton", runId: "run_approval_demo" };
    const pending = await invokeGovernedHostCommand({
      store,
      scope,
      ...authoredScope,
      request: { version: 0, command: "gh", argv: ["api", "repos/example/demo"] },
      adapter
    });
    if (!("decision" in pending) || pending.decision !== "needs_approval" || !pending.approval || !pending.resumeHandle) {
      throw new Error("expected scoped host command approval");
    }
    expect(pending.approval).toMatchObject(authoredScope);
    expect(adapter.executeClaimed).not.toHaveBeenCalled();

    store.decideApproval({
      ...scope,
      ...authoredScope,
      approvalId: pending.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve scoped MCP claim-rejection fixture",
      ownerOverride: true
    });
    const rejected = await invokeGovernedHostCommand({
      store,
      scope,
      sessionId: "session_host_command_wrong",
      runId: authoredScope.runId,
      resumeHandle: pending.resumeHandle,
      adapter
    });

    expect(rejected).toMatchObject({
      decision: "blocked",
      reason: "Host command ticket scope does not match the caller.",
      receipt: {
        status: "blocked",
        metadata: { outcomeCode: "scope_mismatch" }
      }
    });
    expect(adapter.executeClaimed).not.toHaveBeenCalled();
  });

  it("returns a failed MCP decision for truncated output without exposing stdout", async () => {
    const outputCanary = "MCP_TRUNCATED_STDOUT_MUST_NOT_ESCAPE";
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter = truncatedAdapter(outputCanary);
    const pending = await invokeGovernedHostCommand({
      store,
      scope,
      request: { version: 0, command: "gh", argv: ["api", "repos/example/demo"] },
      adapter
    });
    if (!("decision" in pending) || pending.decision !== "needs_approval" || !pending.approval || !pending.resumeHandle) {
      throw new Error("expected host command approval");
    }
    store.decideApproval({
      ...scope,
      approvalId: pending.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve truncated MCP fixture",
      ownerOverride: true
    });

    const result = await invokeGovernedHostCommand({ store, scope, resumeHandle: pending.resumeHandle, adapter });
    expect(result).toMatchObject({ decision: "failed", receipt: { status: "failed" } });
    const response = jsonResponse(result);
    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0]!.text)).toMatchObject({
      decision: "failed", failure: { code: "CONNECTOR_CALL_FAILED", receiptId: "receipt" in result ? result.receipt.id : undefined }
    });
    expect(JSON.stringify(result)).not.toContain(outputCanary);
    expect(JSON.stringify(store.snapshot().receipts)).not.toContain(outputCanary);
  });

  it("keeps the closed db-cost resolver id bound across the MCP ticket round-trip", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter = dbCostAdapter();
    const pending = await invokeGovernedHostCommand({
      store,
      scope,
      request: { version: 0, command: "db-cost-snapshot", argv: ["Q00_ANCHOR_START"] },
      adapter
    });
    if (!("decision" in pending) || pending.decision !== "needs_approval" || !pending.approval || !pending.resumeHandle) {
      throw new Error("expected db-cost host command approval");
    }
    store.decideApproval({
      ...scope,
      approvalId: pending.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve MCP db-cost resolver binding fixture",
      ownerOverride: true
    });

    await expect(invokeGovernedHostCommand({
      store,
      scope,
      resumeHandle: pending.resumeHandle,
      adapter
    })).resolves.toMatchObject({ decision: "executed", receipt: { metadata: { resolverId: "db-cost-snapshot-v1" } } });
  });

  it.each(fleetHostCommandRequests)(
    "executes the closed $resolverId resolver through MCP approval and one-time ticket claim",
    async ({ resolverId, request }) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const adapter = fleetAdapter(resolverId);
      const pending = await invokeGovernedHostCommand({ store, scope, request, adapter });
      if (!(
        "decision" in pending &&
        pending.decision === "needs_approval" &&
        pending.approval &&
        pending.resumeHandle
      )) {
        throw new Error(`expected ${resolverId} host command approval`);
      }
      expect(adapter.executeClaimed).not.toHaveBeenCalled();
      expect(pending.approval).toMatchObject({
        reusable: false,
        metadata: expect.objectContaining({ reasonCode: "host_command_v0_mandatory_approval" })
      });
      store.decideApproval({
        ...scope,
        approvalId: pending.approval.id,
        decision: "approved",
        decidedBy: "user_avenox",
        reason: `approve MCP ${resolverId} fixture`,
        ownerOverride: true
      });

      const executed = await invokeGovernedHostCommand({
        store,
        scope,
        resumeHandle: pending.resumeHandle,
        adapter
      });
      expect(executed).toMatchObject({
        decision: "executed",
        receipt: {
          status: "executed",
          metadata: { resolverId, exitCategory: "exit_0" }
        }
      });
      expect(adapter.executeClaimed).toHaveBeenCalledTimes(1);
      expect(store.snapshot().receipts).toContainEqual(expect.objectContaining({
        toolName: "hub_claim_host_execution_ticket",
        status: "executed"
      }));
      // Hoisted: the guard above narrows pending.approval, but that narrowing does not
      // survive into the find() callback below.
      const approvalId = pending.approval.id;
      expect(store.snapshot().approvals.find((approval) => approval.id === approvalId)?.consumedReceiptId)
        .toBe("receipt" in executed ? executed.receipt.id : undefined);
    }
  );

  it("fails malformed db-cost JSON without exposing the captured stdout", async () => {
    const outputCanary = "MCP_DB_COST_MALFORMED_JSON_CANARY";
    const store = new InMemoryHubStore(createDemoDataset());
    const adapter = dbCostAdapter(outputCanary);
    const pending = await invokeGovernedHostCommand({
      store,
      scope,
      request: { version: 0, command: "db-cost-snapshot", argv: ["Q00_ANCHOR_START"] },
      adapter
    });
    if (!("decision" in pending) || pending.decision !== "needs_approval" || !pending.approval || !pending.resumeHandle) {
      throw new Error("expected db-cost host command approval");
    }
    store.decideApproval({
      ...scope,
      approvalId: pending.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve malformed db-cost result fixture",
      ownerOverride: true
    });

    const result = await invokeGovernedHostCommand({ store, scope, resumeHandle: pending.resumeHandle, adapter });
    expect(result).toMatchObject({ decision: "failed", receipt: { status: "failed" } });
    expect(JSON.stringify(result)).not.toContain(outputCanary);
    expect(JSON.stringify(store.snapshot().receipts)).not.toContain(outputCanary);
  });

  it("loads the secure host adapter into both production MCP transports", async () => {
    const root = mkdtempSync(join(secureFixtureBase(), "mcp-runtime-"));

    // Everything after mkdtemp sits inside the try: the fixture is outside the checkout now, so a
    // directory stranded by a failed setup step would no longer show up in `git status`.
    try {
      chmodSync(root, 0o700);
      const configPath = join(root, "host-command.json");
      writeFileSync(configPath, JSON.stringify({
        version: 0,
        hostId: "host-mcp-production",
        profiles: [{
          resolverId: "gh-v1",
          executablePath: process.execPath,
          executableSha256: await sha256HostFile(process.execPath)
        }]
      }), { mode: 0o600 });
      chmodSync(configPath, 0o600);
      const store = new InMemoryHubStore(createDemoDataset());
      const adapters = await createProductionMcpHostCommandAdapters({
        store,
        env: {
          SERAI_HOST_COMMAND_ENABLED: "1",
          SERAI_HOST_COMMAND_CONFIG_PATH: configPath
        }
      });
      expect(adapters.stdio).toBeDefined();
      expect(adapters.http).toBe(adapters.stdio);
      expect(resolveStdioHostCommandAdapter()).toBe(adapters.stdio);
      await expect(adapters.stdio?.hostId()).resolves.toBe("host-mcp-production");
    } finally {
      configureStdioHostCommandAdapter(undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
