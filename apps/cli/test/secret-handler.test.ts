import { createDemoDataset, InMemoryHubStore, setWorkspaceSecretOnStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSecretCommand } from "../src/handlers/secret.js";

describe("handleSecretCommand", () => {
  it("refuses plaintext reveal and records a receipt for hash-only secret reads", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "API_TOKEN",
      value: "super-secret-test-value"
    });
    const receiptsBefore = store.snapshot().receipts.length;

    expect(() => handleSecretCommand({
      argv: ["secret", "get"],
      flags: { name: "API_TOKEN", reveal: true },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    })).toThrow(/governed decrypt workflow/);
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);

    const result = handleSecretCommand({
      argv: ["secret", "get"],
      flags: { name: "API_TOKEN" },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }) as { name: string; value?: string; contentHash: string; receipt?: { id: string; toolName: string; status: string } };

    expect(result.value).toBeUndefined();
    expect(result.receipt).toMatchObject({ toolName: "hub_secret_get", status: "executed" });
    const readReceipts = store.snapshot().receipts.slice(receiptsBefore);
    expect(readReceipts).toHaveLength(1);
    expect(readReceipts[0]).toMatchObject({
      id: result.receipt?.id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub_secret_get",
      status: "executed",
      metadata: { name: "API_TOKEN", revealed: false }
    });
    expect(JSON.stringify(readReceipts[0])).not.toContain("super-secret-test-value");
  });

  it("does not decrypt plaintext for hash-only secret reads", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const set = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "API_TOKEN",
      value: "super-secret-test-value"
    });
    store.snapshot().encryptedPayloads.find((payload) => payload.id === set.payload.id)!.keyId = "missing_hash_read_key";

    const result = handleSecretCommand({
      argv: ["secret", "get"],
      flags: { name: "API_TOKEN" },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex"
    }) as { name: string; value?: string; contentHash: string; receipt?: { id: string; toolName: string; status: string } };

    expect(result).toMatchObject({
      name: "API_TOKEN",
      contentHash: set.contentHash,
      receipt: { toolName: "hub_secret_get", status: "executed" }
    });
    expect(result.value).toBeUndefined();
  });
});

describe("secret mutation authority", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-09-08T00:00:00Z"); });
  afterEach(() => vi.useRealTimers());
  it.each(["viewer", "operator", "editor"] as const)("rejects %s delete and rotation before any state or receipt changes", role => {
    for (const subverb of ["delete", "rotate-key"]) {
      const dataset = createDemoDataset();
      const owner = dataset.actors.find(a => a.id === "agent_codex")!;
      dataset.actors.push({ ...owner, id: "non-admin", ownerId: "non-admin-user" });
      dataset.members.push({ id: "non-admin-member", workspaceId: owner.workspaceId, userId: "non-admin-user",
        role, status: "active", createdAt: "2026-09-08T00:00:00.000Z" });
      const store = new InMemoryHubStore(dataset);
      setWorkspaceSecretOnStore(store, { workspaceId: owner.workspaceId, projectId: owner.projectId,
        actorId: owner.id, name: "BOUNDARY_TEST", value: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" });
      const before = structuredClone(store.snapshot());
      expect(() => handleSecretCommand({ argv: ["secret", subverb], flags: { name: "BOUNDARY_TEST" },
        runtimeStore: store, workspaceId: owner.workspaceId, projectId: owner.projectId, actorId: "non-admin" }))
        .toThrow(/requires? a workspace owner or admin identity/i);
      expect(store.snapshot()).toEqual(before);
    }
  });
});
