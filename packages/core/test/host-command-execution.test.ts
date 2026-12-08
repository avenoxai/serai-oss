import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  executeHostCommandTicketV0,
  InMemoryHubStore,
  invokeToolThroughHub,
  sha256,
  stableJson,
  type HostCommandExecutionTicketV0,
  type HostCommandRuntimeAdapterV0,
  type NormalizedHostCommandDescriptorV0
} from "../src/index.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_host_execution"
};
const originalHostCommandEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;

function adapter(result = { durationMs: 2, exitCode: 0, stdout: "sanitized" }) {
  const argv = ["api", "repos/example/demo"];
  const descriptor: NormalizedHostCommandDescriptorV0 = {
    version: 0,
    resolverId: "gh-v1",
    hostId: "host-test",
    executablePath: "/opt/gh",
    executableSha256: "a".repeat(64),
    argv,
    argvHash: sha256(argv),
    boundFiles: [],
    credentials: [{
      slot: "token",
      targetEnv: "GH_TOKEN",
      sourceKind: "vault",
      sourceRefHash: sha256({ kind: "vault", source: "vault://github/test" })
    }],
    timeoutMs: 20_000,
    outputLimitBytes: 65_536,
    riskLevel: "read",
    inspection: { readOnly: true }
  };
  const executeClaimed = vi.fn(async () => result);
  const value: HostCommandRuntimeAdapterV0 = {
    hostId: async () => descriptor.hostId,
    normalize: async () => ({ descriptor, descriptorHash: sha256(descriptor), canonicalJson: stableJson(descriptor) }),
    executeClaimed
  };
  return { value, executeClaimed };
}

async function approvedTicket(
  store: InMemoryHubStore,
  runtime: ReturnType<typeof adapter>["value"]
) {
  const request = {
    version: 0 as const,
    command: "gh",
    argv: ["api", "repos/example/demo"],
    credentialRefs: { token: { kind: "vault" as const, ref: "vault://github/test" as const } }
  };
  const pending = await invokeToolThroughHub({ store, ...scope, hostCommand: request }, { hostCommandAdapter: runtime });
  store.decideApproval({ ...scope, approvalId: pending.approval!.id, decision: "approved", decidedBy: "user_avenox", reason: "test", ownerOverride: true });
  const resumed = await invokeToolThroughHub({ store, ...scope, resumeHandle: pending.resumeHandle! }, { hostCommandAdapter: runtime });
  if (!("decision" in resumed) || !resumed.hostCommandTicket) throw new Error("expected ticket");
  return resumed.hostCommandTicket as HostCommandExecutionTicketV0;
}

beforeEach(() => {
  process.env.SERAI_HOST_COMMAND_ENABLED = "1";
});

afterEach(() => {
  if (originalHostCommandEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
  else process.env.SERAI_HOST_COMMAND_ENABLED = originalHostCommandEnabled;
});

describe("executeHostCommandTicketV0", () => {
  it("claims, executes once, finalizes, and returns no claim or credential material", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter();
    const ticket = await approvedTicket(store, runtime.value);
    const result = await executeHostCommandTicketV0({ store, scope, ticket, adapter: runtime.value });
    expect(result).toMatchObject({ decision: "executed", output: { stdout: "sanitized" } });
    expect(runtime.executeClaimed).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("claimSecret");
    expect(serialized).not.toContain("vault://github/test");
    expect(serialized).not.toContain("GH_TOKEN");
  });

  it("hands the caller's abort signal to the adapter and finalizes a cancelled run as failed", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter({ durationMs: 3, error: "cancelled" } as never);
    const ticket = await approvedTicket(store, runtime.value);
    const controller = new AbortController();

    const result = await executeHostCommandTicketV0({ store, scope, ticket, adapter: runtime.value, signal: controller.signal });

    expect(runtime.executeClaimed).toHaveBeenCalledTimes(1);
    expect(runtime.executeClaimed.mock.calls[0]).toHaveLength(2);
    expect((runtime.executeClaimed.mock.calls[0] as unknown[])[1]).toEqual({ signal: controller.signal });
    expect(result.decision).toBe("failed");
    expect(result.output).toMatchObject({ error: "cancelled" });
    expect(result.receipt.status).toBe("failed");
  });

  it("classifies an approved read's TLS failure without dropping its sanitized output", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter({ durationMs: 2, exitCode: 1, stderr: "net/http: TLS handshake timeout", stdout: "partial" } as never);
    const ticket = await approvedTicket(store, runtime.value);
    const result = await executeHostCommandTicketV0({ store, scope, ticket, adapter: runtime.value });
    expect(result).toMatchObject({ decision: "failed", receipt: { status: "failed" }, output: {
      exitCode: 1, stdout: "partial", stderr: "net/http: TLS handshake timeout",
      code: "DEADLINE_EXCEEDED", retryable: true, doNotRetrySameRoute: false
    } });
    expect(runtime.executeClaimed).toHaveBeenCalledOnce();
  });

  it("calls the adapter with the claim alone when the caller passes no signal", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter();
    const ticket = await approvedTicket(store, runtime.value);

    await executeHostCommandTicketV0({ store, scope, ticket, adapter: runtime.value });

    expect(runtime.executeClaimed.mock.calls[0]).toHaveLength(1);
  });

  it("keeps post-claim execution throws ambiguous without fabricating failure evidence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter();
    runtime.value.executeClaimed = vi.fn(async () => { throw new Error("adapter failed"); });
    const ticket = await approvedTicket(store, runtime.value);
    await expect(executeHostCommandTicketV0({
      store,
      scope,
      ticket,
      adapter: runtime.value
    })).rejects.toThrow("host_command_execution_ambiguous");
    expect(store.snapshot().receipts).not.toContainEqual(expect.objectContaining({
      toolName: "hub_invoke_host_command",
      status: "failed"
    }));
  });

  it("reports a terminal pre-spawn claim failure as failed and preserves attempt links", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter();
    const ticket = await approvedTicket(store, runtime.value);
    store.snapshot().encryptedPayloads.splice(0);

    const result = await executeHostCommandTicketV0({ store, scope, ticket, adapter: runtime.value });

    expect(result).toMatchObject({
      decision: "failed",
      receipt: {
        status: "failed",
        metadata: {
          preSpawnFailure: true,
          toolInvocationAttemptId: expect.any(String),
          toolInvocationAttemptHash: expect.any(String),
          invocationId: expect.any(String),
          approvalId: expect.any(String)
        }
      }
    });
    expect(runtime.executeClaimed).not.toHaveBeenCalled();
  });

  it("retains blocked for a pre-claim scope rejection", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const runtime = adapter();
    const ticket = await approvedTicket(store, runtime.value);

    const result = await executeHostCommandTicketV0({
      store,
      scope,
      ticket: { ...ticket, inputHash: "0".repeat(64) },
      adapter: runtime.value
    });

    expect(result).toMatchObject({ decision: "blocked", receipt: { status: "blocked" } });
    expect(runtime.executeClaimed).not.toHaveBeenCalled();
  });
});
