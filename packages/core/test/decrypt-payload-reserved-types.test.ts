import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptPayload, resolveActiveKey } from "../src/encryption.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { setWorkspaceSecretOnStore } from "../src/secrets.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { handleIdentityConfig } from "../src/tool-executors/native-handlers/identity-config.js";
import { issueHostCommandExecutionTicket } from "../src/transport-tickets.js";
import type { EncryptedPayload } from "../src/types.js";
import type { NormalizedHostCommandDescriptorV0 } from "../src/host-commands.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};
const reservedTypes = ["workspace-secret", "tool-invocation-replay", "host-command-ticket-v0", "host-command-result-v0"];

function exactMessage(message: string): RegExp {
  return new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

function nativeCall(store: InMemoryHubStore, name: string, toolInput: Record<string, unknown>) {
  const dataset = store.snapshot();
  const tool = dataset.tools.find((entry) => entry.name === name)!;
  expect(tool).toBeDefined();
  return handleIdentityConfig({ dataset, store, ...scope, tool, executorBackend: "direct" }, toolInput);
}

function seal(store: InMemoryHubStore, resourceType: string): EncryptedPayload {
  return encryptPayload({
    ...scope,
    resourceType,
    sensitivity: "secret",
    plaintext: "internal payload contents",
    keyRecord: resolveActiveKey(store.snapshot(), scope)
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("hub.decrypt_payload reserved resource types", () => {
  it.each([undefined, null, [], "malformed", 42, true])(
    "already refuses malformed deserialized AAD (%j) at the governed scope boundary",
    async (aad) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const payload = seal(store, "context-excerpt");
      const sealedPayload = JSON.parse(JSON.stringify({ ...payload, aad })) as EncryptedPayload;
      await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload })).rejects.toThrow(
        exactMessage(`Encrypted payload ${payload.id} is not bound to workspace ${scope.workspaceId}.`)
      );
    }
  );

  it.each(reservedTypes)("refuses authenticated %s payloads", async (resourceType) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sealedPayload = seal(store, resourceType);
    await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload })).rejects.toThrow(
      exactMessage(`Encrypted payload ${sealedPayload.id} is a hub-internal ${resourceType} payload and cannot be decrypted through hub.decrypt_payload.`)
    );
  });

  it("withholds a real workspace secret after decrypt approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { payload } = setWorkspaceSecretOnStore(store, {
      ...scope, name: "TEST_CUSTODY_KEY", value: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")
    });
    await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload: payload })).rejects.toThrow(
      exactMessage(`Encrypted payload ${payload.id} is a hub-internal workspace-secret payload and cannot be decrypted through hub.decrypt_payload.`)
    );
    const invocation = { store, ...scope, toolName: "hub.decrypt_payload", toolInput: { sealedPayload: payload } };
    const gated = await invokeToolThroughHub(invocation);
    expect(gated.decision).toBe("needs_approval");
    store.decideApproval({
      ...scope, approvalId: gated.approval!.id, decision: "approved", decidedBy: "user_avenox",
      reason: "test reserved payload refusal after approval", ownerOverride: true
    });
    const result = await invokeToolThroughHub({ ...invocation, approvalId: gated.approval!.id });
    expect(result.decision).toBe("failed");
    expect(result.reason).toBe(`Encrypted payload ${payload.id} is a hub-internal workspace-secret payload and cannot be decrypted through hub.decrypt_payload.`);
    expect(result.output ?? {}).not.toHaveProperty("plaintext");
  });

  it("refuses a sealed payload issued by the host-command ticket custody path", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const descriptor: NormalizedHostCommandDescriptorV0 = {
      version: 0, resolverId: "gh-v1", hostId: "host-test", executablePath: "/usr/local/bin/gh",
      executableSha256: "a".repeat(64), argv: ["repo", "view", "owner/repo"],
      argvHash: sha256(["repo", "view", "owner/repo"]), boundFiles: [], credentials: [],
      timeoutMs: 30_000, outputLimitBytes: 65_536, riskLevel: "read",
      inspection: { family: "gh-repo", readOnly: true }
    };
    const ticketScope = { ...scope, sessionId: "session_test", runId: "run_test" };
    const descriptorHash = sha256(descriptor);
    const approval = store.requestApproval({
      ...ticketScope, toolName: "host.command.gh-v1", reason: "test ticket custody",
      riskLevel: "read", inputHash: descriptorHash
    }).approval;
    approval.status = "approved";
    const attemptReceipt = store.appendReceipt(createReceipt({
      ...scope, toolName: "hub_invoke_host_command", riskLevel: "read", status: "planned",
      input: { descriptorHash }
    }));
    issueHostCommandExecutionTicket({
      store, scope: ticketScope, descriptor, descriptorHash, inputHash: descriptorHash,
      credentialRefs: {}, attemptReceipt, finalReceiptId: "receipt_final", invocationId: "invocation_test",
      approvalId: approval.id
    });
    const payload = store.snapshot().encryptedPayloads.find((item) => item.resourceType === "host-command-ticket-v0")!;
    expect(payload).toBeDefined();
    await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload: payload })).rejects.toThrow(
      exactMessage(`Encrypted payload ${payload.id} is a hub-internal host-command-ticket-v0 payload and cannot be decrypted through hub.decrypt_payload.`)
    );
  });

  it("round-trips the default context-excerpt from hub.encrypt_payload", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await nativeCall(store, "hub.encrypt_payload", { plaintext: "ordinary scoped excerpt" });
    const payload = store.snapshot().encryptedPayloads.at(-1)!;
    expect(payload.resourceType).toBe("context-excerpt");
    await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload: payload })).resolves.toEqual({
      plaintext: "ordinary scoped excerpt", sensitivity: "sensitive",
      policy: "Agents receive scoped plaintext only; keys stay in the hub."
    });
  });

  it("cannot evade refusal by tampering with the envelope and authenticated resource type", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const payload = seal(store, "workspace-secret");
    const sealedPayload = { ...payload, resourceType: "context-excerpt", aad: { ...payload.aad, resourceType: "context-excerpt" } };
    await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload })).rejects.toThrow(/^Unsupported state or unable to authenticate data$/);
  });

  it.each([undefined, null, 7, {}])("fails closed for a missing or malformed AAD resourceType: %j", async (resourceType) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const payload = seal(store, "context-excerpt");
    const aad = { ...payload.aad, resourceType };
    if (resourceType === undefined) delete aad.resourceType;
    await expect(nativeCall(store, "hub.decrypt_payload", { sealedPayload: { ...payload, aad } })).rejects.toThrow(
      exactMessage(`Encrypted payload ${payload.id} has no valid authenticated resourceType and cannot be decrypted through hub.decrypt_payload.`)
    );
  });
});

describe("hub.encrypt_payload reserved resource types", () => {
  it.each(reservedTypes)("refuses caller-supplied %s without persisting an envelope", async (resourceType) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().encryptedPayloads.length;
    await expect(nativeCall(store, "hub.encrypt_payload", { resourceType, plaintext: "caller input" })).rejects.toThrow(
      exactMessage(`Resource type ${resourceType} is hub-internal and cannot be encrypted through hub.encrypt_payload.`)
    );
    expect(store.snapshot().encryptedPayloads).toHaveLength(before);
  });
});
