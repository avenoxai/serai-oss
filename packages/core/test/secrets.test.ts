import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectSecretPlaceholderNames,
  createDemoDataset,
  deleteWorkspaceSecretOnStore,
  extractSecretsFromSkillBody,
  findSecretPlaceholders,
  getWorkspaceSecretOnStore,
  getWorkspaceSecretSummaryOnStore,
  listWorkspaceSecretsOnStore,
  resolveVaultCredentialReference,
  resolveWorkspaceSecretValues,
  rotateWorkspaceSecretsKeyOnStore,
  type SecretMutableStore,
  setWorkspaceSecretOnStore,
  stableJson,
  substituteSecretPlaceholders,
  substituteSecretPlaceholdersDeep,
  type EncryptedPayload,
  type KeyRecord,
  type ToolCallReceipt,
  type UUID
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";
import { createKeyRecord, decryptPayload, encryptPayload } from "../src/encryption.js";

const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function freshStore() {
  const dataset = createDemoDataset();
  dataset.keyRecords = [];
  dataset.encryptedPayloads = [];
  dataset.receipts = [];
  return new InMemoryHubStore(dataset);
}

class ReceiptFailingSecretStore implements SecretMutableStore {
  constructor(private readonly inner: InMemoryHubStore) {}

  snapshot(): ReturnType<InMemoryHubStore["snapshot"]> {
    return this.inner.snapshot();
  }

  appendKeyRecord(key: KeyRecord): KeyRecord {
    return this.inner.appendKeyRecord(key);
  }

  deleteKeyRecord(keyId: UUID): KeyRecord | undefined {
    return this.inner.deleteKeyRecord(keyId);
  }

  appendEncryptedPayload(payload: EncryptedPayload): EncryptedPayload {
    return this.inner.appendEncryptedPayload(payload);
  }

  replaceEncryptedPayload(previousId: UUID, payload: EncryptedPayload): EncryptedPayload {
    return this.inner.replaceEncryptedPayload(previousId, payload);
  }

  deleteEncryptedPayload(payloadId: UUID): EncryptedPayload | undefined {
    return this.inner.deleteEncryptedPayload(payloadId);
  }

  appendReceipt(_receipt: ToolCallReceipt): ToolCallReceipt {
    throw new Error("receipt append failed");
  }
}

describe("workspace secrets", () => {
  it("rejects viewer writes before creating custody state or receipts", () => {
    const store = freshStore();
    const before = {
      keyRecords: stableJson(store.snapshot().keyRecords),
      encryptedPayloads: stableJson(store.snapshot().encryptedPayloads),
      receipts: stableJson(store.snapshot().receipts)
    };

    expect(() => setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      name: "SERAI_MEM0_API_KEY",
      value: fakeSecret
    })).toThrow(/workspace owner or admin/);

    expect(stableJson(store.snapshot().keyRecords)).toBe(before.keyRecords);
    expect(stableJson(store.snapshot().encryptedPayloads)).toBe(before.encryptedPayloads);
    expect(stableJson(store.snapshot().receipts)).toBe(before.receipts);
  });

  it("round-trips a secret without writing plaintext into receipts", () => {
    const store = freshStore();

    const set = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    });
    const revealed = getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    });

    expect(revealed.value).toBe(fakeSecret);
    expect(set.contentHash).toBe(revealed.contentHash);
    expect(stableJson(store.snapshot().receipts)).not.toContain(fakeSecret);
  });

  it("reads hash-only secret metadata without decrypting plaintext", () => {
    const store = freshStore();
    const set = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    });
    store.snapshot().encryptedPayloads[0]!.keyId = "missing_key_for_hash_only_read";

    expect(getWorkspaceSecretSummaryOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    })).toEqual({
      name: "OPENAI_API_KEY",
      contentHash: set.contentHash,
      createdAt: set.createdAt
    });
    expect(() => getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    })).toThrow(/Missing encryption key missing_key_for_hash_only_read/);
  });

  it("rolls back a newly-written encrypted payload when the set receipt cannot be appended", () => {
    const inner = freshStore();
    const failing = new ReceiptFailingSecretStore(inner);

    expect(() => setWorkspaceSecretOnStore(failing, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    })).toThrow(/receipt append failed/);

    expect(listWorkspaceSecretsOnStore(inner, { workspaceId: "ws_demo", projectId: "proj_serai" })).toEqual([]);
    expect(inner.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === "workspace-secret")).toEqual([]);
  });

  it("restores the prior encrypted payload when a replacement set receipt cannot be appended", () => {
    const inner = freshStore();
    const first = setWorkspaceSecretOnStore(inner, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: "sk-FAKE_TEST_TOKEN_firstxxxxxxxxxxxxxxx"
    });
    const failing = new ReceiptFailingSecretStore(inner);

    expect(() => setWorkspaceSecretOnStore(failing, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: "sk-FAKE_TEST_TOKEN_secondxxxxxxxxxxxxxx"
    })).toThrow(/receipt append failed/);

    expect(listWorkspaceSecretsOnStore(inner, { workspaceId: "ws_demo", projectId: "proj_serai" })).toEqual([
      { name: "OPENAI_API_KEY", contentHash: first.contentHash, createdAt: first.createdAt }
    ]);
    expect(getWorkspaceSecretOnStore(inner, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe("sk-FAKE_TEST_TOKEN_firstxxxxxxxxxxxxxxx");
  });

  it("restores a deleted encrypted payload when the delete receipt cannot be appended", () => {
    const inner = freshStore();
    const set = setWorkspaceSecretOnStore(inner, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    });
    const failing = new ReceiptFailingSecretStore(inner);

    expect(() => deleteWorkspaceSecretOnStore(failing, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY"
    })).toThrow(/receipt append failed/);

    expect(listWorkspaceSecretsOnStore(inner, { workspaceId: "ws_demo", projectId: "proj_serai" })).toEqual([
      { name: "OPENAI_API_KEY", contentHash: set.contentHash, createdAt: set.createdAt }
    ]);
    expect(getWorkspaceSecretOnStore(inner, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe(fakeSecret);
  });

  it("binds the secret name in AAD so tampering breaks decryption", () => {
    const store = freshStore();
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    });
    const payload = store.snapshot().encryptedPayloads[0]!;
    payload.aad = { ...payload.aad, secretName: "OTHER_SECRET" };

    expect(() => getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OTHER_SECRET"
    })).toThrow(/auth|authenticate|Unsupported state/i);
  });

  it("replaces by name and lists one safe row per secret", () => {
    const store = freshStore();
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: "sk-FAKE_TEST_TOKEN_firstxxxxxxxxxxxxxxx"
    });
    const replacement = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: "sk-FAKE_TEST_TOKEN_secondxxxxxxxxxxxxxx"
    });

    const payloads = store.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === "workspace-secret");
    expect(payloads).toHaveLength(1);
    expect(listWorkspaceSecretsOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai" })).toEqual([
      { name: "OPENAI_API_KEY", contentHash: replacement.contentHash, createdAt: replacement.createdAt }
    ]);
    expect(getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe("sk-FAKE_TEST_TOKEN_secondxxxxxxxxxxxxxx");
  });

  it("lists only secrets retrievable in the same exact scope (list↔get parity)", () => {
    const store = freshStore();
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "GLOBAL_TOKEN",
      value: "sk-FAKE_TEST_TOKEN_globalxxxxxxxxxxxxxx"
    });
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "PROJECT_TOKEN",
      value: "sk-FAKE_TEST_TOKEN_projectxxxxxxxxxxxxx"
    });

    // From a project scope, list must NOT surface the workspace-global secret — get/delete resolve
    // by EXACT scope and can never return it, so listing it broke the list↔get invariant.
    const projectList = listWorkspaceSecretsOnStore(store, { workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(projectList.map((summary) => summary.name)).toEqual(["PROJECT_TOKEN"]);
    for (const summary of projectList) {
      expect(() => getWorkspaceSecretOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        name: summary.name
      })).not.toThrow();
    }

    // The workspace-global scope sees only the global secret.
    expect(listWorkspaceSecretsOnStore(store, { workspaceId: "ws_demo" }).map((summary) => summary.name)).toEqual([
      "GLOBAL_TOKEN"
    ]);
  });

  it("throws the existing env-master-kek guidance when bootstrap selects that provider without a KEK", () => {
    vi.stubEnv("SERAI_MASTER_KEK", " ");
    const store = freshStore();

    expect(() => setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    })).toThrow(/SERAI_MASTER_KEK is not set/);
  });

  it("leaves no unreceipted fallback key when strict mode rejects local-dev custody", () => {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    const store = freshStore();
    const keyRecordsBefore = stableJson(store.snapshot().keyRecords);
    const encryptedPayloadsBefore = stableJson(store.snapshot().encryptedPayloads);
    const receiptsBefore = stableJson(store.snapshot().receipts);

    expect(() => setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    })).toThrow(/refusing to create a 'local-dev' workspace key/);

    expect(stableJson(store.snapshot().keyRecords)).toBe(keyRecordsBefore);
    expect(stableJson(store.snapshot().encryptedPayloads)).toBe(encryptedPayloadsBefore);
    expect(stableJson(store.snapshot().receipts)).toBe(receiptsBefore);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_secret_set")).toBe(false);
  });
});

describe("rotateWorkspaceSecretsKeyOnStore", () => {
  const fakeKek = Buffer.alloc(32, 7).toString("base64");

  function seedLocalDevSecrets() {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
    const store = freshStore();
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "OPENAI_API_KEY",
      value: fakeSecret
    });
    setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      name: "GLOBAL_TOKEN",
      value: "sk-FAKE_TEST_TOKEN_globalxxxxxxxxxxxxxx"
    });
    return store;
  }

  it("refuses to rotate without SERAI_MASTER_KEK", () => {
    const store = seedLocalDevSecrets();
    vi.stubEnv("SERAI_MASTER_KEK", "");

    expect(() => rotateWorkspaceSecretsKeyOnStore(store, {
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    })).toThrow(/SERAI_MASTER_KEK must be set before rotating/);
  });

  it("re-encrypts every workspace secret under a fresh env-master-kek key and preserves plaintext", () => {
    const store = seedLocalDevSecrets();
    const localDevKeyId = store.snapshot().keyRecords[0]!.id;
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

    const result = rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });

    expect(result.rotated.map((item) => item.name).sort()).toEqual(["GLOBAL_TOKEN", "OPENAI_API_KEY"]);
    const newKey = store.snapshot().keyRecords.find((key) => key.id === result.newKeyId)!;
    expect(newKey.provider).toBe("env-master-kek");
    expect(newKey.wrappedKeyMaterial).toBeDefined();
    expect(newKey.version).toBeGreaterThan(store.snapshot().keyRecords.find((key) => key.id === localDevKeyId)!.version);
    const payloads = store.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === "workspace-secret");
    expect(payloads.every((payload) => payload.keyId === result.newKeyId)).toBe(true);
    // Plaintext and scope survive the rotation, including project scoping.
    expect(getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe(fakeSecret);
    expect(getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      name: "GLOBAL_TOKEN"
    }).value).toBe("sk-FAKE_TEST_TOKEN_globalxxxxxxxxxxxxxx");
    expect(result.receipt.toolName).toBe("hub_secret_rotate_key");
    expect(stableJson(store.snapshot().receipts)).not.toContain(fakeSecret);
  });

  it("re-encrypts hub-internal replay payloads and preserves expiration", () => {
    // The fixture expiry is a literal; pin the clock before it so the test does not rot.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-06T00:00:00.000Z"));
    const store = freshStore();
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);
    const oldKey = store.appendKeyRecord(createKeyRecord({
      workspaceId: "ws_demo",
      keyScope: "workspace",
      provider: "local-dev"
    }));
    const replay = store.appendEncryptedPayload(encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "tool-invocation-replay",
      sensitivity: "secret",
      plaintext: JSON.stringify({ toolName: "dangerous_op" }),
      keyRecord: oldKey,
      aad: { invocationId: "invocation-1" },
      expiresAt: "2026-10-07T00:00:00.000Z"
    }));

    const result = rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });
    const migrated = store.snapshot().encryptedPayloads.find((payload) => payload.resourceType === "tool-invocation-replay")!;
    const newKey = store.snapshot().keyRecords.find((key) => key.id === result.newKeyId)!;

    expect(migrated.keyId).toBe(result.newKeyId);
    expect(migrated.expiresAt).toBe(replay.expiresAt);
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    expect(decryptPayload(migrated, newKey)).toBe(JSON.stringify({ toolName: "dangerous_op" }));
    expect(result.rotated).toHaveLength(0);
  });

  describe("hub-internal sealed payloads", () => {
    const internalTypes = ["tool-invocation-replay", "host-command-ticket-v0", "host-command-result-v0"] as const;

    function seedInternalPayloads(expiresAt: string) {
      vi.stubEnv("SERAI_MASTER_KEK", "");
      vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
      const store = seedLocalDevSecrets();
      const oldKey = store.snapshot().keyRecords[0]!;
      const sealed = internalTypes.map((resourceType, index) => store.appendEncryptedPayload(encryptPayload({
        workspaceId: "ws_demo",
        projectId: index === 0 ? "proj_serai" : undefined,
        resourceType,
        resourceId: `resource-${index}`,
        sensitivity: "secret",
        plaintext: JSON.stringify({ marker: resourceType }),
        keyRecord: oldKey,
        aad: { invocationId: `invocation-${index}`, resultHash: `hash-${index}` },
        expiresAt
      })));
      return { store, oldKey, sealed };
    }

    it.each(internalTypes)("re-seals a live %s payload in place: same id, scope, expiry and caller AAD", (resourceType) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-06T00:00:00.000Z"));
      const { store, oldKey, sealed } = seedInternalPayloads("2026-10-06T00:15:00.000Z");
      const before = sealed.find((payload) => payload.resourceType === resourceType)!;
      vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

      const result = rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });

      const matches = store.snapshot().encryptedPayloads.filter((payload) => payload.resourceType === resourceType);
      expect(matches).toHaveLength(1);
      const after = matches[0]!;
      // References held by approvals, tickets and receipts are by payload id.
      expect(after.id).toBe(before.id);
      expect(after.keyId).toBe(result.newKeyId);
      expect(after.keyId).not.toBe(oldKey.id);
      expect(after.ciphertext).not.toBe(before.ciphertext);
      expect({
        workspaceId: after.workspaceId, projectId: after.projectId, scope: after.scope, resourceId: after.resourceId,
        sensitivity: after.sensitivity, expiresAt: after.expiresAt, contentHash: after.contentHash
      }).toEqual({
        workspaceId: before.workspaceId, projectId: before.projectId, scope: before.scope, resourceId: before.resourceId,
        sensitivity: before.sensitivity, expiresAt: before.expiresAt, contentHash: before.contentHash
      });
      expect(after.aad).toMatchObject({ invocationId: before.aad.invocationId, resultHash: before.aad.resultHash, keyId: result.newKeyId });
      // Still opens once the retired local-dev key fails closed.
      vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
      const newKey = store.snapshot().keyRecords.find((key) => key.id === result.newKeyId)!;
      expect(decryptPayload(after, newKey)).toBe(JSON.stringify({ marker: resourceType }));
      // Only workspace secrets are reported, and the receipt carries no payload plaintext.
      expect(result.rotated.map((item) => item.name).sort()).toEqual(["GLOBAL_TOKEN", "OPENAI_API_KEY"]);
      expect(stableJson(store.snapshot().receipts)).not.toContain("marker");
    });

    it("leaves another workspace's internal payloads on their own key", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-06T00:00:00.000Z"));
      const { store } = seedInternalPayloads("2026-10-06T00:15:00.000Z");
      const foreignKey = store.appendKeyRecord(createKeyRecord({ workspaceId: "ws_other", keyScope: "workspace", provider: "local-dev" }));
      const foreign = store.appendEncryptedPayload(encryptPayload({
        workspaceId: "ws_other",
        resourceType: "tool-invocation-replay",
        sensitivity: "secret",
        plaintext: "{}",
        keyRecord: foreignKey
      }));
      vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

      rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });

      expect(store.snapshot().encryptedPayloads.find((payload) => payload.id === foreign.id)).toEqual(foreign);
    });

    it.each([
      ["already expired", "2026-10-06T00:15:00.000Z", "2026-10-06T00:15:00.001Z"],
      ["expiring at exactly the rotation instant", "2026-10-06T00:15:00.000Z", "2026-10-06T00:15:00.000Z"]
    ])("leaves an internal payload %s untouched instead of failing the rotation", (_label, expiresAt, now) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-06T00:00:00.000Z"));
      const { store, oldKey, sealed } = seedInternalPayloads(expiresAt);
      vi.setSystemTime(new Date(now));
      vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

      const result = rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });

      for (const before of sealed) {
        expect(store.snapshot().encryptedPayloads.find((payload) => payload.id === before.id)).toEqual(before);
        expect(before.keyId).toBe(oldKey.id);
      }
      // The live custody still rotated.
      expect(result.rotated.map((item) => item.name).sort()).toEqual(["GLOBAL_TOKEN", "OPENAI_API_KEY"]);
      expect(store.snapshot().encryptedPayloads
        .filter((payload) => payload.resourceType === "workspace-secret")
        .every((payload) => payload.keyId === result.newKeyId)).toBe(true);
    });

    it("restores every internal payload and secret byte-for-byte when the rotation receipt is refused", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-06T00:00:00.000Z"));
      const { store: inner } = seedInternalPayloads("2026-10-06T00:15:00.000Z");
      const before = structuredClone(inner.snapshot());
      vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

      expect(() => rotateWorkspaceSecretsKeyOnStore(new ReceiptFailingSecretStore(inner), {
        workspaceId: "ws_demo",
        actorId: "agent_codex"
      })).toThrow();

      expect(inner.snapshot().keyRecords).toEqual(before.keyRecords);
      expect(inner.snapshot().encryptedPayloads).toEqual(before.encryptedPayloads);
    });
  });

  it("routes new sets onto the rotated key and survives strict mode", () => {
    const store = seedLocalDevSecrets();
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);
    const result = rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });

    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    const set = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "NEW_SECRET",
      value: "sk-FAKE_TEST_TOKEN_strictxxxxxxxxxxxxxx"
    });
    expect(set.payload.keyId).toBe(result.newKeyId);
    expect(getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "NEW_SECRET"
    }).value).toBe("sk-FAKE_TEST_TOKEN_strictxxxxxxxxxxxxxx");
  });

  it("fails before writing when any existing payload cannot be decrypted", () => {
    const store = seedLocalDevSecrets();
    const snapshot = store.snapshot();
    const payloads = snapshot.encryptedPayloads.filter((payload) => payload.resourceType === "workspace-secret");
    expect(payloads).toHaveLength(2);
    payloads[1]!.keyId = "missing_key_for_rotation_test";
    const keyRecordsBefore = stableJson(snapshot.keyRecords);
    const encryptedPayloadsBefore = stableJson(snapshot.encryptedPayloads);
    const receiptsBefore = stableJson(snapshot.receipts);
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

    expect(() => rotateWorkspaceSecretsKeyOnStore(store, {
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    })).toThrow(/Missing encryption key missing_key_for_rotation_test/);

    expect(stableJson(store.snapshot().keyRecords)).toBe(keyRecordsBefore);
    expect(stableJson(store.snapshot().encryptedPayloads)).toBe(encryptedPayloadsBefore);
    expect(stableJson(store.snapshot().receipts)).toBe(receiptsBefore);
    expect(store.snapshot().receipts.some((receipt) => receipt.toolName === "hub_secret_rotate_key")).toBe(false);
  });

  it("rolls back key and payload mutations when the rotation receipt cannot be appended", () => {
    const inner = seedLocalDevSecrets();
    const keyRecordsBefore = stableJson(inner.snapshot().keyRecords);
    const encryptedPayloadsBefore = stableJson(inner.snapshot().encryptedPayloads);
    const receiptsBefore = stableJson(inner.snapshot().receipts);
    const failing = new ReceiptFailingSecretStore(inner);
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

    expect(() => rotateWorkspaceSecretsKeyOnStore(failing, {
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    })).toThrow(/receipt append failed/);

    expect(stableJson(inner.snapshot().keyRecords)).toBe(keyRecordsBefore);
    expect(stableJson(inner.snapshot().encryptedPayloads)).toBe(encryptedPayloadsBefore);
    expect(stableJson(inner.snapshot().receipts)).toBe(receiptsBefore);
    expect(inner.snapshot().receipts.some((receipt) => receipt.toolName === "hub_secret_rotate_key")).toBe(false);
    expect(getWorkspaceSecretOnStore(inner, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe(fakeSecret);
    expect(getWorkspaceSecretOnStore(inner, {
      workspaceId: "ws_demo",
      name: "GLOBAL_TOKEN"
    }).value).toBe("sk-FAKE_TEST_TOKEN_globalxxxxxxxxxxxxxx");
  });

  it("fails closed in strict mode when secrets are still on local-dev custody", () => {
    const store = seedLocalDevSecrets();
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");

    expect(() => getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    })).toThrow(/local-dev' key provider is forbidden/);
  });
});

describe("vault placeholders", () => {
  it("finds and substitutes placeholders while reporting missing names", () => {
    const text = "Authorization: {{vault:OPENAI_API_KEY}} and {{vault:MISSING_SECRET}}";

    expect(findSecretPlaceholders(text)).toEqual(["OPENAI_API_KEY", "MISSING_SECRET"]);
    expect(substituteSecretPlaceholders(text, new Map([["OPENAI_API_KEY", "set"]]))).toEqual({
      text: "Authorization: set and {{vault:MISSING_SECRET}}",
      missing: ["MISSING_SECRET"]
    });
  });

  it("extracts secret spans into vault placeholders with ENV-derived names", () => {
    const body = [
      "# Secret Skill",
      "",
      `OPENAI_API_KEY=${fakeSecret}`,
      "Use the key through the provider."
    ].join("\n");

    const extracted = extractSecretsFromSkillBody({ slug: "secret-skill", body });

    expect(extracted.extracted).toEqual([
      { name: "OPENAI_API_KEY", value: fakeSecret, placeholder: "{{vault:OPENAI_API_KEY}}" }
    ]);
    expect(extracted.sanitizedBody).toContain("OPENAI_API_KEY={{vault:OPENAI_API_KEY}}");
    expect(extracted.sanitizedBody).not.toContain(fakeSecret);
  });

  it("extracts an encoded-delimiter carrier without vaulting or exposing its delimiters", () => {
    const token = ["sk", "FAKE_TEST_TOKEN_encoded_xxxxxxxxxxxxx"].join("-");
    const extracted = extractSecretsFromSkillBody({ slug: "encoded-secret", body: `before %22${token}%22 after` });
    expect(extracted.extracted).toHaveLength(1);
    expect(extracted.extracted[0]!.value).toBe(token);
    expect(extracted.sanitizedBody).toBe(`before %22${extracted.extracted[0]!.placeholder}%22 after`);
    expect(extracted.sanitizedBody).not.toContain(token);
  });

  it("extracts a whole PEM private-key block, leaving no header or key bytes behind", () => {
    // The PEM body's base64 carries '=' padding; the old value-offset heuristic sliced at that
    // first '=' (mid-secret), leaving the '-----BEGIN ... KEY-----' header + leading key bytes in
    // cleartext and vaulting a corrupted partial. A PEM is a raw self-contained secret.
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Q",
      "uKUpRKfFLfRYC9AIKjbJTWit+CqvjUaeQ==",
      "-----END RSA PRIVATE KEY-----"
    ].join("\n");
    const extracted = extractSecretsFromSkillBody({ slug: "pem-skill", body: `# Skill\n\n${pem}\n\nUse it.` });

    expect(extracted.extracted).toHaveLength(1);
    expect(extracted.extracted[0]!.value).toBe(pem);
    expect(extracted.sanitizedBody).not.toContain("-----BEGIN");
    expect(extracted.sanitizedBody).not.toContain("MIIBOgIBAA");
    expect(extracted.sanitizedBody).toContain("{{vault:");
  });

  it("extracts a whole connection string, not just the part after the scheme colon", () => {
    // The old heuristic split at the first ':' — the scheme colon in 'postgres:' — leaving the
    // scheme prefix behind. A connection-string is a raw self-contained secret.
    const url = "postgres://app:s3cr3tPgPassword@db.example.com:5432/serai";
    const extracted = extractSecretsFromSkillBody({ slug: "db-skill", body: `# Skill\n\nDATABASE_URL=${url}\n` });

    expect(extracted.extracted.some((secret) => secret.value.startsWith("postgres://"))).toBe(true);
    expect(extracted.sanitizedBody).not.toContain("postgres:");
    expect(extracted.sanitizedBody).not.toContain("s3cr3tPgPassword");
  });

  it("drops an inner secret span that overlaps an earlier surviving span", () => {
    // The connection string encloses both the nested openai key and the trailing github PAT, so
    // exactly one span survives overlap dedup. The previous filter compared each span to the
    // PREVIOUS array element rather than the last KEPT span, so the staggered github span survived
    // and corrupted the reverse-order replacement.
    const url =
      "postgres://admin:sk-FAKE_TEST_TOKEN_aaaaaaaaaaaaaaaaaaaa@db.internal/ghp_FAKEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const extracted = extractSecretsFromSkillBody({ slug: "conn-skill", body: `Connect via ${url} now.` });

    expect(extracted.extracted).toHaveLength(1);
    expect(extracted.sanitizedBody).not.toContain("sk-FAKE");
    expect(extracted.sanitizedBody).not.toContain("ghp_FAKE");
    expect(extracted.sanitizedBody).not.toContain("postgres://admin");
  });
});

describe("deep vault-placeholder helpers (invoke-time resolution)", () => {
  describe("collectSecretPlaceholderNames", () => {
    it("collects distinct names across nested objects and arrays", () => {
      const input = {
        headers: { Authorization: "Bearer {{vault:STRIPE_KEY}}" },
        body: ["{{vault:WEBHOOK_SECRET}}", "{{vault:STRIPE_KEY}}", "literal"],
        meta: { nested: { deep: "{{vault:DEEP_TOKEN}}" } },
        count: 7,
        flag: true
      };
      expect(collectSecretPlaceholderNames(input).sort()).toEqual(
        ["DEEP_TOKEN", "STRIPE_KEY", "WEBHOOK_SECRET"]
      );
    });

    it("returns an empty list when there are no placeholders", () => {
      expect(collectSecretPlaceholderNames({ a: "plain", b: [1, 2, { c: "still plain" }] })).toEqual([]);
    });

    it("ignores placeholder-shaped object keys (only values carry secrets)", () => {
      expect(collectSecretPlaceholderNames({ "{{vault:KEY_AS_KEY}}": "value" })).toEqual([]);
    });
  });

  describe("substituteSecretPlaceholdersDeep", () => {
    it("rewrites a fresh deep copy without mutating the input and reports missing names", () => {
      const input = {
        headers: { Authorization: "Bearer {{vault:STRIPE_KEY}}" },
        list: ["{{vault:STRIPE_KEY}}", "{{vault:ABSENT}}"]
      };
      const values = new Map([["STRIPE_KEY", "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"]]);
      const result = substituteSecretPlaceholdersDeep(input, values);

      expect(result.value).toEqual({
        headers: { Authorization: "Bearer sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" },
        list: ["sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", "{{vault:ABSENT}}"]
      });
      expect(result.missing).toEqual(["ABSENT"]);
      // Original is untouched (no in-place mutation).
      expect(input.headers.Authorization).toBe("Bearer {{vault:STRIPE_KEY}}");
      expect(result.value).not.toBe(input);
    });

    it("leaves non-string leaves intact", () => {
      const input = { n: 42, b: false, nil: null, s: "{{vault:X}}" };
      const result = substituteSecretPlaceholdersDeep(input, new Map([["X", "resolved"]]));
      expect(result.value).toEqual({ n: 42, b: false, nil: null, s: "resolved" });
    });
  });
});

describe("flush-settlement custody compensation registration (F-SECRET-SUPABASE-ASYNC-RECEIPT-ROLLBACK-GAP)", () => {
  interface VoidRegistration {
    receipt: ToolCallReceipt;
    voidReason: string;
    compensate?: () => void;
  }
  class VoidCapableSecretStore extends InMemoryHubStore {
    registrations: VoidRegistration[] = [];
    enqueueReceiptVoidOnFailure(input: VoidRegistration): void {
      this.registrations.push(input);
    }
  }
  function voidCapableStore() {
    const dataset = createDemoDataset();
    dataset.keyRecords = [];
    dataset.encryptedPayloads = [];
    dataset.receipts = [];
    return new VoidCapableSecretStore(dataset);
  }
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;

  it("set (fresh) registers the void with a compensation that removes the new payload", () => {
    const store = voidCapableStore();
    const set = setWorkspaceSecretOnStore(store, { ...scope, name: "OPENAI_API_KEY", value: fakeSecret });

    expect(store.registrations).toHaveLength(1);
    const registration = store.registrations[0]!;
    expect(registration.receipt.id).toBe(set.receipt.id);
    expect(registration.voidReason).toBe("secret-set-durable-write-failed");
    // The compensation is the same rollback the sync catch uses: custody reverts to nothing.
    registration.compensate?.();
    expect(store.snapshot().encryptedPayloads).toHaveLength(0);
  });

  it("set (replace) registers a compensation that restores the previous payload", () => {
    const store = voidCapableStore();
    const first = setWorkspaceSecretOnStore(store, { ...scope, name: "OPENAI_API_KEY", value: fakeSecret });
    const second = setWorkspaceSecretOnStore(store, { ...scope, name: "OPENAI_API_KEY", value: `${fakeSecret}_v2` });
    expect(second.contentHash).not.toBe(first.contentHash);

    expect(store.registrations).toHaveLength(2);
    store.registrations[1]!.compensate?.();
    const payloads = store.snapshot().encryptedPayloads;
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.contentHash).toBe(first.contentHash);
  });

  it("delete registers a compensation that restores the deleted payload; a no-op delete registers nothing", () => {
    const store = voidCapableStore();
    const set = setWorkspaceSecretOnStore(store, { ...scope, name: "OPENAI_API_KEY", value: fakeSecret });
    store.registrations = [];

    const missing = deleteWorkspaceSecretOnStore(store, { ...scope, name: "NEVER_EXISTED" });
    expect(missing.deleted).toBe(false);
    // deleted:false changed no custody — no settlement to register.
    expect(store.registrations).toHaveLength(0);

    const removed = deleteWorkspaceSecretOnStore(store, { ...scope, name: "OPENAI_API_KEY" });
    expect(removed.deleted).toBe(true);
    expect(store.registrations).toHaveLength(1);
    expect(store.registrations[0]!.voidReason).toBe("secret-delete-durable-write-failed");
    expect(store.snapshot().encryptedPayloads).toHaveLength(0);
    store.registrations[0]!.compensate?.();
    expect(store.snapshot().encryptedPayloads.map((payload) => payload.contentHash)).toEqual([set.contentHash]);
  });

  it("rotate registers a compensation that restores prior key custody", () => {
    vi.stubEnv("SERAI_MASTER_KEK", Buffer.alloc(32, 7).toString("base64"));
    const store = voidCapableStore();
    setWorkspaceSecretOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex", name: "OPENAI_API_KEY", value: fakeSecret });
    const keyBefore = store.snapshot().encryptedPayloads[0]!.keyId;
    store.registrations = [];

    const rotation = rotateWorkspaceSecretsKeyOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex" });
    expect(store.registrations).toHaveLength(1);
    expect(store.registrations[0]!.voidReason).toBe("secret-rotate-key-durable-write-failed");
    expect(store.snapshot().encryptedPayloads[0]!.keyId).toBe(rotation.newKeyId);

    store.registrations[0]!.compensate?.();
    expect(store.snapshot().encryptedPayloads[0]!.keyId).toBe(keyBefore);
    expect(store.snapshot().keyRecords.find((key) => key.id === rotation.newKeyId)).toBeUndefined();
  });
});

describe("resolveVaultCredentialReference (the one vault seam the Jev client shares)", () => {
  function keyedStore() {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
    const store = freshStore();
    setWorkspaceSecretOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex", name: "JEV_API_KEY", value: fakeSecret });
    return store;
  }

  it("resolves a whole reference from the exact workspace scope", () => {
    expect(resolveVaultCredentialReference(keyedStore(), { workspaceId: "ws_demo", reference: "{{vault:JEV_API_KEY}}" }))
      .toEqual({ ok: true, value: fakeSecret });
  });

  it.each([
    ["an unknown name", "{{vault:OTHER_KEY}}", ["OTHER_KEY"]],
    ["an embedded reference", "Bearer {{vault:JEV_API_KEY}}", ["JEV_API_KEY"]],
    ["two references", "{{vault:JEV_API_KEY}}{{vault:JEV_API_KEY}}", ["JEV_API_KEY"]],
    ["a malformed name", "{{vault:jev_api_key}}", []],
    ["no reference at all", "JEV_API_KEY", []]
  ])("fails closed on %s", (_label, reference, missing) => {
    expect(resolveVaultCredentialReference(keyedStore(), { workspaceId: "ws_demo", reference })).toEqual({ ok: false, missing });
  });

  it("does not resolve a workspace secret from a project scope, or across workspaces", () => {
    const store = keyedStore();
    expect(resolveVaultCredentialReference(store, { workspaceId: "ws_demo", projectId: "proj_serai", reference: "{{vault:JEV_API_KEY}}" }))
      .toEqual({ ok: false, missing: ["JEV_API_KEY"] });
    expect(resolveVaultCredentialReference(store, { workspaceId: "ws_other", reference: "{{vault:JEV_API_KEY}}" }))
      .toEqual({ ok: false, missing: ["JEV_API_KEY"] });
  });

  it("reports undecryptable custody as missing instead of throwing", () => {
    const store = keyedStore();
    store.snapshot().encryptedPayloads[0]!.keyId = "missing_key";
    expect(resolveWorkspaceSecretValues(store, { workspaceId: "ws_demo", names: ["JEV_API_KEY"] }))
      .toEqual({ values: new Map(), missing: ["JEV_API_KEY"] });
  });
});
