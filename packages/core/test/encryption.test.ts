import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEncryptionPosture,
  createKeyRecord,
  decryptPayload,
  encryptionStrictModeEnabled,
  encryptPayload,
  redactEncryptedPayloadForAgent,
  redactKeyRecordForAgent,
  redactSecretsForEmbedding,
  resolveActiveKey
} from "../src/encryption.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { getRowIsoTimestamp } from "../src/supabase/row-mappers.js";
import type { EncryptedPayload, HubDataset, KeyRecord } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// AES-GCM nonce is 12 bytes; base64-encoded that is 16 chars with no padding.
const NONCE_BASE64_PATTERN = /^[A-Za-z0-9+/]{16}$/;

function freshKey(overrides: Partial<KeyRecord> = {}): KeyRecord {
  const base = createKeyRecord({
    workspaceId: "ws_demo"
  });
  return { ...base, ...overrides };
}

describe("createKeyRecord", () => {
  it("defaults to local-dev provider, aes-256-gcm, active status, version 1", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" });
    expect(key.provider).toBe("local-dev");
    expect(key.algorithm).toBe("aes-256-gcm");
    expect(key.status).toBe("active");
    expect(key.version).toBe(1);
  });

  it("emits a UUID id and ISO createdAt", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" });
    expect(key.id).toMatch(UUID_PATTERN);
    expect(Number.isNaN(Date.parse(key.createdAt))).toBe(false);
  });

  it("uses global scope when no projectId is supplied", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" });
    expect(key.scope).toBe("global");
    expect(key.projectId).toBeUndefined();
    expect(key.keyScope).toBe("workspace");
  });

  it("uses project scope and keyScope=project when projectId is supplied", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(key.scope).toBe("project");
    expect(key.projectId).toBe("proj_serai");
    expect(key.keyScope).toBe("project");
  });

  it("honors an explicit keyScope override", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo", keyScope: "credential" });
    expect(key.keyScope).toBe("credential");
  });

  it("derives a default keyRef in the local-dev://ws/project_or_global/id format", () => {
    const global = createKeyRecord({ workspaceId: "ws_demo" });
    expect(global.keyRef).toBe(`local-dev://ws_demo/global/${global.id}`);

    const scoped = createKeyRecord({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(scoped.keyRef).toBe(`local-dev://ws_demo/proj_serai/${scoped.id}`);
  });

  it("preserves an explicit keyRef when supplied", () => {
    const key = createKeyRecord({
      workspaceId: "ws_demo",
      keyRef: "vault://supabase/keys/explicit"
    });
    expect(key.keyRef).toBe("vault://supabase/keys/explicit");
  });
});

describe("resolveActiveKey", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("returns the exact match when keyId is visible from the requesting scope and is active", () => {
    const key = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      keyId: "key_project_serai"
    });
    expect(key.id).toBe("key_project_serai");
  });

  it("T1-5: exact keyId lookup honors project scope — another project's key is not resolvable", () => {
    expect(() =>
      resolveActiveKey(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_avenoxos",
        keyId: "key_project_serai"
      })
    ).toThrow(/Unknown encryption key: key_project_serai/);
    // And a project key is not resolvable from bare workspace scope either.
    expect(() =>
      resolveActiveKey(dataset, { workspaceId: "ws_demo", keyId: "key_project_serai" })
    ).toThrow(/Unknown encryption key: key_project_serai/);
  });

  it("T1-5: exact keyId lookup still resolves global keys from any project scope", () => {
    const key = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      keyId: "key_workspace_demo"
    });
    expect(key.id).toBe("key_workspace_demo");
  });

  it("returns a rotating key when looked up by keyId", () => {
    const target = dataset.keyRecords.find((k) => k.id === "key_workspace_demo");
    if (!target) throw new Error("fixture missing key_workspace_demo");
    target.status = "rotating";
    const key = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      keyId: "key_workspace_demo"
    });
    expect(key.status).toBe("rotating");
  });

  it("throws when keyId is unknown for the workspace", () => {
    expect(() =>
      resolveActiveKey(dataset, { workspaceId: "ws_demo", keyId: "key_does_not_exist" })
    ).toThrow(/Unknown encryption key: key_does_not_exist/);
  });

  it("throws when the resolved key by id is revoked or disabled", () => {
    const target = dataset.keyRecords.find((k) => k.id === "key_credentials_demo");
    if (!target) throw new Error("fixture missing key_credentials_demo");
    target.status = "revoked";
    expect(() =>
      resolveActiveKey(dataset, { workspaceId: "ws_demo", keyId: "key_credentials_demo" })
    ).toThrow(/Encryption key is not usable/);

    target.status = "disabled";
    expect(() =>
      resolveActiveKey(dataset, { workspaceId: "ws_demo", keyId: "key_credentials_demo" })
    ).toThrow(/Encryption key is not usable/);
  });

  it("prefers project-scoped keys over global when projectId is provided", () => {
    const key = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(key.scope).toBe("project");
    expect(key.id).toBe("key_project_serai");
  });

  it("returns a global key when no project scope is requested", () => {
    const key = resolveActiveKey(dataset, { workspaceId: "ws_demo" });
    expect(key.scope).toBe("global");
    // Both workspace-scope and credential-scope keys are global; deterministic on order via .sort().
    // Either is acceptable for this assertion; we only require it to be global and active.
    expect(key.status).toBe("active");
  });

  it("prefers the higher version number when comparing same-scope keys", () => {
    // Push a higher-version project key to verify the version sort.
    dataset.keyRecords.push({
      id: "key_project_serai_v3",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      keyScope: "project",
      provider: "supabase-vault",
      keyRef: "vault://supabase/keys/ws_demo/proj_serai/v3",
      algorithm: "aes-256-gcm",
      status: "active",
      version: 3,
      createdAt: "2026-05-17T13:00:00.000Z"
    });
    const key = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });
    expect(key.id).toBe("key_project_serai_v3");
    expect(key.version).toBe(3);
  });

  it("filters by keyScope when provided", () => {
    const key = resolveActiveKey(dataset, {
      workspaceId: "ws_demo",
      keyScope: "credential"
    });
    expect(key.keyScope).toBe("credential");
    expect(key.id).toBe("key_credentials_demo");
  });

  it("throws when no active key matches the requested workspace", () => {
    const emptyDataset = createDemoDataset();
    emptyDataset.keyRecords = [];
    expect(() => resolveActiveKey(emptyDataset, { workspaceId: "ws_demo" })).toThrow(
      /No active encryption key for workspace ws_demo/
    );
  });

  it("includes projectId in the no-key error when scoped lookup fails", () => {
    const emptyDataset = createDemoDataset();
    emptyDataset.keyRecords = [];
    expect(() =>
      resolveActiveKey(emptyDataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      })
    ).toThrow(/No active encryption key for workspace ws_demo project proj_serai/);
  });
});

describe("sealed payload expiresAt after a Supabase (PostgREST) roundtrip", () => {
  // Regression: encrypted_payloads.expires_at is timestamptz and PostgREST renders it as
  // `...564+00:00`, while the sealed AAD carries `Date#toISOString()` (`...564Z`). decryptPayload
  // compares the two byte-for-byte, so every approval resume in a fresh process failed with
  // "could not be decrypted or parsed" until the hydration mapper normalized the value.
  function postgrestRewrite(payload: EncryptedPayload): EncryptedPayload {
    return { ...payload, expiresAt: payload.expiresAt!.replace(/Z$/, "+00:00") };
  }

  it("rejects the raw PostgREST rendering of the same instant (documents the failure mode)", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "tool-invocation-replay",
      plaintext: '{"toolInput":{"mode":"standard"}}',
      keyRecord: key
    });
    expect(payload.expiresAt).toMatch(/Z$/);
    expect(() => decryptPayload(postgrestRewrite(payload), key)).toThrow(/AAD expiresAt mismatch/);
  });

  it("decrypts once getRowIsoTimestamp has normalized the hydrated expires_at", () => {
    const key = freshKey();
    const plaintext = '{"toolInput":{"mode":"standard"}}';
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "tool-invocation-replay",
      plaintext,
      keyRecord: key
    });
    const hydrated = postgrestRewrite(payload);
    const normalized = { ...hydrated, expiresAt: getRowIsoTimestamp({ expires_at: hydrated.expiresAt }, "expires_at") };
    expect(normalized.expiresAt).toBe(payload.expiresAt);
    expect(decryptPayload(normalized, key)).toBe(plaintext);
  });
});

describe("getRowIsoTimestamp", () => {
  it.each([
    ["2026-10-10T10:22:51.564Z", "2026-10-10T10:22:51.564Z"],
    ["2026-10-10T10:22:51.564+00:00", "2026-10-10T10:22:51.564Z"],
    ["2026-10-10T13:22:51.564+03:00", "2026-10-10T10:22:51.564Z"],
    ["2026-10-10 10:22:51.564+00", "2026-10-10T10:22:51.564Z"]
  ])("normalizes %s to a canonical Z instant", (input, expected) => {
    expect(getRowIsoTimestamp({ expires_at: input }, "expires_at")).toBe(expected);
  });

  it("returns undefined for missing, null and non-string values", () => {
    expect(getRowIsoTimestamp({}, "expires_at")).toBeUndefined();
    expect(getRowIsoTimestamp({ expires_at: null }, "expires_at")).toBeUndefined();
    expect(getRowIsoTimestamp({ expires_at: 1790000000000 }, "expires_at")).toBeUndefined();
  });

  it("passes an unparseable string through unchanged instead of inventing a date", () => {
    expect(getRowIsoTimestamp({ expires_at: "never" }, "expires_at")).toBe("never");
  });
});

describe("encryptPayload / decryptPayload roundtrip", () => {
  it("roundtrips an ASCII plaintext", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "the quick brown fox",
      keyRecord: key
    });
    expect(decryptPayload(payload, key)).toBe("the quick brown fox");
  });

  it("roundtrips UTF-8 multibyte (accents + emoji)", () => {
    const key = freshKey();
    const plaintext = "hé llo 🦊 — ünicode";
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext,
      keyRecord: key
    });
    expect(decryptPayload(payload, key)).toBe(plaintext);
  });

  it("roundtrips a large (~100KB) plaintext", () => {
    const key = freshKey();
    const plaintext = "x".repeat(100_000);
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext,
      keyRecord: key
    });
    expect(decryptPayload(payload, key)).toBe(plaintext);
  });

  it("throws on encrypt when key status is not active or rotating", () => {
    const key = freshKey({ status: "revoked" });
    expect(() =>
      encryptPayload({
        workspaceId: "ws_demo",
        resourceType: "memory",
        plaintext: "hi",
        keyRecord: key
      })
    ).toThrow(/Encryption key is not usable/);
  });

  it("allows encryption when key is rotating", () => {
    const key = freshKey({ status: "rotating" });
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "rotating-ok",
      keyRecord: key
    });
    expect(decryptPayload(payload, key)).toBe("rotating-ok");
  });

  it("sets contentHash to sha256 of the plaintext", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "fingerprint-me",
      keyRecord: key
    });
    expect(payload.contentHash).toBe(sha256("fingerprint-me"));
  });

  it("emits a 12-byte (base64) nonce that decodes back to 12 bytes", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "nonce-check",
      keyRecord: key
    });
    expect(payload.nonce).toMatch(NONCE_BASE64_PATTERN);
    expect(Buffer.from(payload.nonce, "base64")).toHaveLength(12);
  });

  it("produces distinct nonces across repeated encryptions of the same plaintext", () => {
    const key = freshKey();
    const nonces = new Set<string>();
    for (let i = 0; i < 10; i += 1) {
      nonces.add(
        encryptPayload({
          workspaceId: "ws_demo",
          resourceType: "memory",
          plaintext: "same-text",
          keyRecord: key
        }).nonce
      );
    }
    expect(nonces.size).toBe(10);
  });

  it("rejects ciphertext tampering with an auth error", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "do-not-tamper",
      keyRecord: key
    });
    const tampered: EncryptedPayload = {
      ...payload,
      ciphertext: flipFirstBase64Char(payload.ciphertext)
    };
    expect(() => decryptPayload(tampered, key)).toThrow();
  });

  it("rejects authTag tampering", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "do-not-tamper",
      keyRecord: key
    });
    const tampered: EncryptedPayload = {
      ...payload,
      authTag: flipFirstBase64Char(payload.authTag)
    };
    expect(() => decryptPayload(tampered, key)).toThrow();
  });

  it("rejects AAD tampering after the fact (mutated aad object on the payload)", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "aad-binding",
      keyRecord: key,
      aad: { extra: "trusted" }
    });
    const mutated: EncryptedPayload = {
      ...payload,
      aad: { ...payload.aad, extra: "spoofed" }
    };
    expect(() => decryptPayload(mutated, key)).toThrow();
  });

  it("rejects payload envelope relocation even when the stored aad is untouched", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "credential",
      plaintext: "scoped-secret",
      keyRecord: key
    });
    const relocated: EncryptedPayload = {
      ...payload,
      projectId: "proj_other"
    };
    expect(() => decryptPayload(relocated, key)).toThrow(/AAD.*projectId/);
  });

  it('throws "Key mismatch" when the keyRecord id does not match payload.keyId', () => {
    const keyA = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "mismatch",
      keyRecord: keyA
    });
    const keyB = freshKey();
    expect(() => decryptPayload(payload, keyB)).toThrow(/Key mismatch/);
  });

  it("throws when decrypting with a revoked key, even if the key id matches", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "guarded",
      keyRecord: key
    });
    const revoked: KeyRecord = { ...key, status: "revoked" };
    expect(() => decryptPayload(payload, revoked)).toThrow(/Encryption key is not usable/);
  });

  it("defaults sensitivity to 'sensitive' when not provided", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "default-sensitivity",
      keyRecord: key
    });
    expect(payload.sensitivity).toBe("sensitive");
    expect(payload.aad["sensitivity"]).toBe("sensitive");
  });

  it("stamps sensitivity-based expiry at creation and authenticates it in AAD", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "provider-response",
      sensitivity: "secret",
      plaintext: "short-lived response",
      keyRecord: key
    });
    expect(Date.parse(payload.expiresAt!) - Date.parse(payload.createdAt)).toBe(7 * 86_400_000);
    expect(payload.aad["expiresAt"]).toBe(payload.expiresAt);
    expect(decryptPayload(payload, key)).toBe("short-lived response");
  });

  it("does not age-expire workspace credential source truth", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "workspace-secret",
      sensitivity: "secret",
      plaintext: "durable credential",
      keyRecord: key
    });
    expect(payload.expiresAt).toBeUndefined();
    expect("expiresAt" in payload.aad).toBe(false);
  });

  it("rejects an explicit expiry that is malformed or not in the future", () => {
    const key = freshKey();
    expect(() => encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "context-excerpt",
      plaintext: "expired",
      keyRecord: key,
      expiresAt: "not-a-date"
    })).toThrow(/future ISO/);
    expect(() => encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "context-excerpt",
      plaintext: "expired",
      keyRecord: key,
      expiresAt: "2000-01-01T00:00:00.000Z"
    })).toThrow(/future ISO/);
  });

  it("merges caller-provided aad fields into the payload aad", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "memory",
      resourceId: "memory_xyz",
      plaintext: "with-aad",
      keyRecord: key,
      aad: { contextHint: "demo", tier: 2 }
    });
    expect(payload.aad).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "memory",
      resourceId: "memory_xyz",
      sensitivity: "sensitive",
      keyId: key.id,
      contextHint: "demo",
      tier: 2
    });
  });

  it("does not let caller-supplied aad override the hub-trusted trust fields", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "credential",
      resourceId: "res_real",
      plaintext: "bound",
      keyRecord: key,
      aad: {
        workspaceId: "ws_EVIL",
        projectId: "proj_EVIL",
        keyId: "key_FAKE",
        sensitivity: "public",
        resourceType: "spoofed",
        resourceId: "res_spoofed",
        contextHint: "keep-me"
      }
    });
    // Reserved trust fields stay hub-owned; only non-reserved caller keys survive.
    expect(payload.aad).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "credential",
      resourceId: "res_real",
      sensitivity: "sensitive",
      keyId: key.id,
      contextHint: "keep-me"
    });
    expect(decryptPayload(payload, key)).toBe("bound");
  });

  it("omits undefined fields from the aad (e.g., no projectId when global)", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "global-aad",
      keyRecord: key
    });
    expect("projectId" in payload.aad).toBe(false);
    expect("resourceId" in payload.aad).toBe(false);
  });

  it("emits an EncryptedPayload with id (UUID), scope, createdAt, and algorithm fields", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "memory",
      plaintext: "shape-check",
      keyRecord: key
    });
    expect(payload.id).toMatch(UUID_PATTERN);
    expect(payload.algorithm).toBe("aes-256-gcm");
    expect(payload.scope).toBe("project");
    expect(Number.isNaN(Date.parse(payload.createdAt))).toBe(false);
  });
});

describe("redactEncryptedPayloadForAgent", () => {
  it("strips ciphertext, nonce, authTag, aad", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "secret",
      keyRecord: key
    });
    const redacted = redactEncryptedPayloadForAgent(payload);
    const keys = Object.keys(redacted);
    expect(keys).not.toContain("ciphertext");
    expect(keys).not.toContain("nonce");
    expect(keys).not.toContain("authTag");
    expect(keys).not.toContain("aad");
  });

  it("retains id, resourceType, sensitivity, keyId, algorithm, contentHash, createdAt, and an explanatory note", () => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      resourceId: "memory_xyz",
      plaintext: "secret",
      keyRecord: key
    });
    const redacted = redactEncryptedPayloadForAgent(payload);
    expect(redacted.id).toBe(payload.id);
    expect(redacted.resourceType).toBe("memory");
    expect(redacted.resourceId).toBe("memory_xyz");
    expect(redacted.sensitivity).toBe("sensitive");
    expect(redacted.keyId).toBe(key.id);
    expect(redacted.algorithm).toBe("aes-256-gcm");
    expect(redacted.contentHash).toBe(payload.contentHash);
    expect(redacted.createdAt).toBe(payload.createdAt);
    expect(typeof redacted.note).toBe("string");
    expect(redacted.note.length).toBeGreaterThan(0);
  });
});

describe("redactKeyRecordForAgent", () => {
  it("strips keyRef, workspaceId, and any secret-bearing fields", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const redacted = redactKeyRecordForAgent(key);
    const keys = Object.keys(redacted);
    expect(keys).not.toContain("keyRef");
    expect(keys).not.toContain("workspaceId");
  });

  it("retains id, scope, projectId, keyScope, provider, algorithm, status, version, createdAt, and a note", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo", projectId: "proj_serai" });
    const redacted = redactKeyRecordForAgent(key);
    expect(redacted.id).toBe(key.id);
    expect(redacted.scope).toBe("project");
    expect(redacted.projectId).toBe("proj_serai");
    expect(redacted.keyScope).toBe("project");
    expect(redacted.provider).toBe(key.provider);
    expect(redacted.algorithm).toBe("aes-256-gcm");
    expect(redacted.status).toBe("active");
    expect(redacted.version).toBe(1);
    expect(redacted.createdAt).toBe(key.createdAt);
    expect(typeof redacted.note).toBe("string");
  });
});

describe("buildEncryptionPosture", () => {
  let dataset: HubDataset;

  beforeEach(() => {
    dataset = createDemoDataset();
  });

  it("echoes back the requested workspaceId and projectId", () => {
    const posture = buildEncryptionPosture(dataset, "ws_demo", "proj_serai");
    expect(posture.workspaceId).toBe("ws_demo");
    expect(posture.projectId).toBe("proj_serai");
  });

  it("filters activeKeys to status=active AND in scope (global or matching project)", () => {
    // Add a revoked + a project key + an inactive project key.
    dataset.keyRecords.push({
      id: "key_other_project",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      scope: "project",
      keyScope: "project",
      provider: "local-dev",
      keyRef: "local-dev://ws_demo/proj_avenoxos/k",
      algorithm: "aes-256-gcm",
      status: "active",
      version: 1,
      createdAt: "2026-05-17T12:00:00.000Z"
    });
    const target = dataset.keyRecords.find((k) => k.id === "key_credentials_demo");
    if (!target) throw new Error("fixture missing key_credentials_demo");
    target.status = "revoked";

    const posture = buildEncryptionPosture(dataset, "ws_demo", "proj_serai");
    const ids = posture.activeKeys.map((k) => k.id).sort();

    // Should include workspace-global active + project_serai project key; exclude revoked + other project.
    expect(ids).toContain("key_workspace_demo");
    expect(ids).toContain("key_project_serai");
    expect(ids).not.toContain("key_credentials_demo"); // revoked
    expect(ids).not.toContain("key_other_project"); // different project
  });

  it("only surfaces global keys when no projectId is requested", () => {
    const posture = buildEncryptionPosture(dataset, "ws_demo");
    for (const key of posture.activeKeys) {
      expect(key.scope).toBe("global");
    }
  });

  it("returns redacted (agent-safe) shape for keys (no keyRef present)", () => {
    const posture = buildEncryptionPosture(dataset, "ws_demo");
    for (const key of posture.activeKeys) {
      expect(Object.keys(key)).not.toContain("keyRef");
      expect(typeof key.note).toBe("string");
    }
  });

  it("returns redacted (agent-safe) shape for encryptedPayloads (no ciphertext)", () => {
    // Inject a payload into the dataset and confirm the posture redacts it.
    const key = dataset.keyRecords.find((k) => k.id === "key_project_serai");
    if (!key) throw new Error("fixture missing key_project_serai");
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceType: "memory",
      plaintext: "agent-must-not-see-me",
      keyRecord: key
    });
    dataset.encryptedPayloads.push(payload);
    const posture = buildEncryptionPosture(dataset, "ws_demo", "proj_serai");
    const surfaced = posture.encryptedPayloads.find((p) => p.id === payload.id);
    expect(surfaced).toBeDefined();
    expect(Object.keys(surfaced!)).not.toContain("ciphertext");
    expect(Object.keys(surfaced!)).not.toContain("authTag");
    expect(Object.keys(surfaced!)).not.toContain("nonce");
    expect(Object.keys(surfaced!)).not.toContain("aad");
  });

  it("returns the canonical hub policy block", () => {
    const posture = buildEncryptionPosture(dataset, "ws_demo");
    expect(posture.policy).toEqual({
      defaultSensitiveAtRest: true,
      agentReceivesKeys: false,
      credentialStorage: "vault-reference-only",
      plaintextExposure: "scoped-excerpts-only"
    });
  });
});

describe("redactSecretsForEmbedding", () => {
  // All fixtures are synthetic (rule #8): obvious fake tokens, never real secrets.
  const cases: Array<{ name: string; secret: string; type: string }> = [
    { name: "openai key", secret: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", type: "openai-key" },
    { name: "github classic PAT", secret: `ghp_${"A".repeat(36)}`, type: "github-pat" },
    { name: "github fine-grained PAT", secret: `github_pat_${"B".repeat(24)}`, type: "github-pat" },
    { name: "aws access key", secret: `AKIA${"A".repeat(16)}`, type: "aws-access-key" },
    { name: "aws temporary key", secret: `ASIA${"Z".repeat(16)}`, type: "aws-access-key" },
    { name: "aws placeholder access key", secret: "AKIAFAKE0EXAMPLE0TEST", type: "aws-access-key" },
    { name: "slack token", secret: `xoxb-${"0".repeat(12)}`, type: "slack-token" },
    { name: "jwt", secret: `eyJ${"a".repeat(10)}.${"b".repeat(10)}.${"c".repeat(10)}`, type: "jwt" },
    {
      name: "postgres connection string",
      secret: "postgresql://app:S3cretPass@db.internal:5432/serai",
      type: "connection-string"
    },
    {
      name: "0x private key",
      secret: `0x${"0123456789abcdef".repeat(4)}`,
      type: "hex-private-key"
    },
    {
      name: "labeled BIP39 mnemonic",
      secret: "seed phrase: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      type: "bip39-mnemonic"
    },
    { name: "supabase token", secret: `sbp_${"a".repeat(32)}`, type: "supabase-token" },
    { name: "google api key", secret: `AIza${"B".repeat(32)}`, type: "google-api-key" }
  ];

  it.each(cases)("redacts a $name and tags the type", ({ secret, type }) => {
    const wrapped = `before ${secret} after`;
    const result = redactSecretsForEmbedding(wrapped);
    expect(result.redacted).toBe(true);
    expect(result.types).toContain(type);
    expect(result.text).not.toContain(secret);
    expect(result.text).toContain(`[REDACTED:${type}]`);
    // Surrounding non-secret context survives.
    expect(result.text.startsWith("before ")).toBe(true);
    expect(result.text.endsWith(" after")).toBe(true);
  });

  it("leaves benign text untouched and reports redacted:false", () => {
    const benign = "review the encryption posture and the receipt chain ordering";
    const result = redactSecretsForEmbedding(benign);
    expect(result.redacted).toBe(false);
    expect(result.types).toEqual([]);
    expect(result.text).toBe(benign);
  });

  it("redacts a labeled high-entropy credential even when its value contains 'smoke'", () => {
    // The benign-identifier allowlist used to short-circuit on the substring 'smoke'/'test-fleet'
    // BEFORE the kebab-case structural gate, so an opaque high-entropy credential containing the
    // substring skipped redaction. The kebab gate now runs first: only an all-lowercase kebab id
    // can be benign.
    const opaque = "secret: Smoke9XkZ2pQ7vR4tW1bN8mD3fH6jL0aYcU5eS"; // 38-char mixed-case/digit value
    const redactedResult = redactSecretsForEmbedding(opaque);
    expect(redactedResult.redacted).toBe(true);
    expect(redactedResult.text).toContain("[REDACTED:high-entropy]");
    expect(redactedResult.text).not.toContain("Smoke9XkZ");

    // A genuine kebab-case fixture id stays benign (not redacted).
    const fixture = "token: smoke-fleet-region-east-cluster-42";
    const benignResult = redactSecretsForEmbedding(fixture);
    expect(benignResult.redacted).toBe(false);
    expect(benignResult.text).toBe(fixture);
  });

  it("redacts multiple distinct secrets in one string", () => {
    const input = `key sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx and aws AKIA${"A".repeat(16)}`;
    const result = redactSecretsForEmbedding(input);
    expect(result.redacted).toBe(true);
    expect(result.types).toEqual(expect.arrayContaining(["openai-key", "aws-access-key"]));
    expect(result.text).not.toMatch(/sk-FAKE|AKIA/);
  });

  it("redacts a whole overlong AWS-style placeholder token", () => {
    const result = redactSecretsForEmbedding("before AKIAFAKE0EXAMPLE0TEST after");

    expect(result.redacted).toBe(true);
    expect(result.types).toContain("aws-access-key");
    expect(result.text).toBe("before [REDACTED:aws-access-key] after");
  });

  it("redacts standard-base64 credentials under generic labels", () => {
    const apiKey = "Ab+cdEFghIJklMNop/qrSTuvwx";
    const apiResult = redactSecretsForEmbedding(`api_key=${apiKey}`);
    expect(apiResult.redacted).toBe(true);
    expect(apiResult.types).toContain("api-key");
    expect(apiResult.text).toContain("[REDACTED:api-key]");
    expect(apiResult.text).not.toContain("+cd");
    expect(apiResult.text).not.toContain("/qrST");

    const oauthToken = "YWJj+ZGVm/Z2hpPT0xMjM0";
    const oauthResult = redactSecretsForEmbedding(`oauth_token: "${oauthToken}"`);
    expect(oauthResult.redacted).toBe(true);
    expect(oauthResult.types).toContain("oauth-token");
    expect(oauthResult.text).toContain("[REDACTED:oauth-token]");
    expect(oauthResult.text).not.toContain(oauthToken);
  });

  it("redacts label-scoped high-entropy values", () => {
    const token = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0";
    const result = redactSecretsForEmbedding(`before secret: ${token} after`);
    expect(result.redacted).toBe(true);
    expect(result.types).toContain("high-entropy");
    expect(result.text).not.toContain(token);
    expect(result.text).toContain("[REDACTED:high-entropy]");
  });

  it("does not over-redact a bare email or a non-credential URL", () => {
    const input = "contact seed@example.test or visit https://example.test/docs";
    const result = redactSecretsForEmbedding(input);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(input);
  });

  it("does not over-redact an unlabeled hash (SHA-256-shaped bare hex with no credential label)", () => {
    // A bare 64-hex value with no key/secret/seed label is overwhelmingly a content hash, not a key.
    // Redacting it would gut docs/memory full of sha256() digests, so it must stay intact.
    const input = `sha256 ${"a".repeat(64)} verifies the chunk`;
    const result = redactSecretsForEmbedding(input);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(input);
  });

  it("redacts explicitly-labeled credentials by structural shape even at low entropy", () => {
    // The label is the signal; entropy alone (>= 3.8) re-admitted these real secrets. A hex key tops
    // out at log2(16)=4.0, numerics at log2(10)=3.32, and repeated/short keys fall below 3.8. These
    // use labels/lengths outside the exact-64-hex bare-key pattern, so they exercise the entropy path.
    const cases = [
      `secret: ${"A".repeat(48)}`, // repeated-char (entropy 0) 48-char labeled credential
      `password: ${"ab".repeat(24)}`, // entropy 1.0 hex-shaped value
      `secret: ${"1234567890".repeat(4)}`, // 40 digits, max entropy 3.32 — below the old 3.8 floor
      `token: ${"z".repeat(40)}` // base64url-shaped low-entropy value
    ];
    for (const input of cases) {
      const result = redactSecretsForEmbedding(input);
      expect(result.redacted, input).toBe(true);
      expect(result.types, input).toContain("high-entropy");
      expect(result.text, input).toContain("[REDACTED:high-entropy]");
    }
  });

  it("redacts a bare (0x-less) 64-hex private key when it follows a key/wallet/seed label", () => {
    const bareKey = "4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318";
    for (const label of ["privateKey", "private_key", "wallet", "key", "seed"]) {
      const result = redactSecretsForEmbedding(`${label}: ${bareKey}`);
      expect(result.redacted, label).toBe(true);
      expect(result.text, label).not.toContain(bareKey);
    }
    // The very same hex with NO credential label is left intact (could be a SHA-256 digest).
    const unlabeled = redactSecretsForEmbedding(`digest ${bareKey} done`);
    expect(unlabeled.redacted).toBe(false);
    expect(unlabeled.text).toContain(bareKey);
  });

  it("redacts a labeled mnemonic even when written comma-separated", () => {
    const phrase = Array(11).fill("abandon").concat("about").join(", ");
    const result = redactSecretsForEmbedding(`mnemonic: ${phrase}`);
    expect(result.redacted).toBe(true);
    expect(result.types).toContain("bip39-mnemonic");
    expect(result.text).toContain("[REDACTED:bip39-mnemonic]");
    expect(result.text).not.toContain("abandon");
  });

  it("redacts a labeled mnemonic written as a numbered list", () => {
    const lines = Array.from({ length: 12 }, (_, index) => `${index + 1}. ${index === 11 ? "about" : "abandon"}`).join("\n");
    const result = redactSecretsForEmbedding(`seed phrase:\n${lines}`);
    expect(result.redacted).toBe(true);
    expect(result.types).toContain("bip39-mnemonic");
    expect(result.text).toContain("[REDACTED:bip39-mnemonic]");
    expect(result.text).not.toMatch(/abandon|about/);
  });

  it("redacts a labeled mnemonic wrapped in parentheses", () => {
    const phrase = Array(11).fill("abandon").concat("about").join(" ");
    const result = redactSecretsForEmbedding(`seed: (${phrase})`);
    expect(result.redacted).toBe(true);
    expect(result.types).toContain("bip39-mnemonic");
    expect(result.text).toContain("[REDACTED:bip39-mnemonic]");
    expect(result.text).not.toMatch(/abandon|about/);
  });
});

// Two deterministic 32-byte master keys (distinct fingerprints) for the env-master-kek tests.
const MASTER_KEK_A = Buffer.alloc(32, 7).toString("base64");
const MASTER_KEK_B = Buffer.alloc(32, 9).toString("base64");

describe("env-master-kek provider (envelope encryption)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("wraps a per-record DEK and never stores plaintext key bytes", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    expect(key.provider).toBe("env-master-kek");
    expect(key.wrappedKeyMaterial).toBeDefined();
    expect(key.wrappedKeyMaterial!.ciphertext.length).toBeGreaterThan(0);
    expect(Buffer.from(key.wrappedKeyMaterial!.nonce, "base64")).toHaveLength(12);
    expect(key.wrappedKeyMaterial!.kekFingerprint).toMatch(/^[0-9a-f]{16}$/);
    // The default keyRef carries the provider scheme, not a vault path.
    expect(key.keyRef.startsWith("env-master-kek://")).toBe(true);
  });

  it("throws when SERAI_MASTER_KEK is absent at key creation", () => {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    expect(() => createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" })).toThrow(
      /SERAI_MASTER_KEK is not set/
    );
  });

  it("rejects a master key that does not decode to exactly 32 bytes", () => {
    vi.stubEnv("SERAI_MASTER_KEK", Buffer.alloc(16, 1).toString("base64"));
    expect(() => createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" })).toThrow(
      /must decode to exactly 32 bytes/
    );
  });

  it("round-trips a payload through wrap -> encrypt -> decrypt -> unwrap", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const secret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "credential",
      plaintext: secret,
      keyRecord: key
    });
    expect(decryptPayload(payload, key)).toBe(secret);
  });

  it("DUMP RESISTANCE: a full key record + ciphertext cannot decrypt without the master KEK", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "credential",
      plaintext: "top-secret",
      keyRecord: key
    });
    // Simulate a database dump: the attacker holds the entire key record + payload but NOT the env key.
    vi.stubEnv("SERAI_MASTER_KEK", "");
    expect(() => decryptPayload(payload, key)).toThrow(/SERAI_MASTER_KEK is not set/);
  });

  it("DUMP RESISTANCE: the WRONG master KEK is rejected by fingerprint", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "credential",
      plaintext: "top-secret",
      keyRecord: key
    });
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_B);
    expect(() => decryptPayload(payload, key)).toThrow(/does not match the master key/);
  });

  it("binds the wrapped DEK to its key id via AAD (a transplant fails GCM auth)", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const keyA = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const keyB = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    // keyB's record wearing keyA's wrapped DEK: same master key (fingerprint matches) but the
    // unwrap AAD uses keyB.id, so the GCM auth tag fails and the DEK cannot be recovered.
    const transplanted: KeyRecord = { ...keyB, wrappedKeyMaterial: keyA.wrappedKeyMaterial };
    expect(() =>
      encryptPayload({ workspaceId: "ws_demo", resourceType: "credential", plaintext: "x", keyRecord: transplanted })
    ).toThrow();
  });

  it("throws when an env-master-kek record is missing its wrapped key material", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const stripped: KeyRecord = { ...key, wrappedKeyMaterial: undefined };
    expect(() =>
      encryptPayload({ workspaceId: "ws_demo", resourceType: "credential", plaintext: "x", keyRecord: stripped })
    ).toThrow(/has no wrapped key material/);
  });

  it("redactKeyRecordForAgent never surfaces wrappedKeyMaterial", () => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const redacted = redactKeyRecordForAgent(key);
    expect(Object.keys(redacted)).not.toContain("wrappedKeyMaterial");
    expect(JSON.stringify(redacted)).not.toContain(key.wrappedKeyMaterial!.ciphertext);
  });
});

describe("unimplemented providers fail closed", () => {
  it.each(["supabase-vault", "external-kms"] as const)("'%s' throws not-implemented on decrypt", (provider) => {
    const key = createKeyRecord({ workspaceId: "ws_demo" }); // local-dev
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "hi",
      keyRecord: key
    });
    const relabeled: KeyRecord = { ...key, provider };
    expect(() => decryptPayload(payload, relabeled)).toThrow(/is not implemented/);
  });

  it.each(["supabase-vault", "external-kms"] as const)("'%s' throws not-implemented on encrypt", (provider) => {
    const key: KeyRecord = { ...createKeyRecord({ workspaceId: "ws_demo" }), provider };
    expect(() =>
      encryptPayload({ workspaceId: "ws_demo", resourceType: "memory", plaintext: "hi", keyRecord: key })
    ).toThrow(/is not implemented/);
  });
});

describe("encryption strict mode gate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("encryptionStrictModeEnabled reflects SERAI_ENCRYPTION_STRICT", () => {
    expect(encryptionStrictModeEnabled({ SERAI_ENCRYPTION_STRICT: "1" } as NodeJS.ProcessEnv)).toBe(true);
    expect(encryptionStrictModeEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(encryptionStrictModeEnabled({ SERAI_ENCRYPTION_STRICT: "0" } as NodeJS.ProcessEnv)).toBe(false);
  });

  it("forbids the local-dev provider on encrypt when strict mode is on", () => {
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    const key = createKeyRecord({ workspaceId: "ws_demo" }); // local-dev
    expect(() =>
      encryptPayload({ workspaceId: "ws_demo", resourceType: "memory", plaintext: "hi", keyRecord: key })
    ).toThrow(/strict mode is on/);
  });

  it("forbids the local-dev provider on decrypt when strict mode is on", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" }); // local-dev, created in non-strict
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "hi",
      keyRecord: key
    });
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    expect(() => decryptPayload(payload, key)).toThrow(/strict mode is on/);
  });

  it("still allows env-master-kek under strict mode (the real production path)", () => {
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "credential",
      plaintext: "ok-under-strict",
      keyRecord: key
    });
    expect(decryptPayload(payload, key)).toBe("ok-under-strict");
  });
});

// --- helpers ---

function flipFirstBase64Char(value: string): string {
  if (value.length === 0) return value;
  const first = value[0]!;
  const replacement = first === "A" ? "B" : "A";
  return `${replacement}${value.slice(1)}`;
}

// Stable-time wrapper for tests that need a predictable createdAt across runs.
describe("createKeyRecord with frozen time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records createdAt at the frozen wall clock", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" });
    expect(key.createdAt).toBe("2026-05-17T12:00:00.000Z");
  });
});

describe("encryption edge cases and boundary guards", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["local-dev", "env-master-kek"] as const)("preserves authenticated empty plaintext with %s", (provider) => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider });
    const payload = encryptPayload({ workspaceId: "ws_demo", resourceType: "memory", plaintext: "", keyRecord: key });
    expect(payload.ciphertext).toBe("");
    expect(decryptPayload(payload, key)).toBe("");
  });

  it.each([undefined, null, [], "malformed", 42, true])(
    "refuses malformed deserialized AAD (%j) with a clear envelope error",
    (aad) => {
      const key = freshKey();
      const payload = encryptPayload({
        workspaceId: "ws_demo", resourceType: "memory", plaintext: "authenticated content", keyRecord: key
      });
      // JSON serialization drops undefined, reproducing an envelope with no aad property.
      const malformed = JSON.parse(JSON.stringify({ ...payload, aad })) as EncryptedPayload;
      expect(() => decryptPayload(malformed, key)).toThrow(
        "Invalid encrypted payload AAD: expected an object"
      );
      // Shape refusal precedes key resolution as well as any plaintext production.
      expect(() => decryptPayload(malformed, { ...key, provider: "external-kms" })).toThrow(
        "Invalid encrypted payload AAD: expected an object"
      );
    }
  );

  it("preserves deserialized AAD binding and rejects missing or malformed bound fields", () => {
    const key = freshKey();
    const payload = JSON.parse(JSON.stringify(encryptPayload({
      workspaceId: "ws_demo", projectId: "proj_serai", resourceType: "memory", resourceId: "memory_fixture",
      plaintext: "authenticated content", aad: { extra: "bound" }, keyRecord: key
    }))) as EncryptedPayload;
    expect(decryptPayload(payload, key)).toBe("authenticated content");
    for (const field of ["workspaceId", "projectId", "resourceType", "resourceId", "sensitivity", "keyId", "expiresAt"]) {
      for (const value of [undefined, null, [], {}, 42]) {
        const malformed = JSON.parse(JSON.stringify({ ...payload, aad: { ...payload.aad, [field]: value } })) as EncryptedPayload;
        expect(() => decryptPayload(malformed, key)).toThrow(`AAD ${field} mismatch`);
      }
    }
    expect(() => decryptPayload({ ...payload, aad: {} }, key)).toThrow(/AAD workspaceId mismatch/);
    expect(() => decryptPayload({ ...payload, aad: { ...payload.aad, extra: "tampered" } }, key)).toThrow();
    const ciphertext = Buffer.from(payload.ciphertext, "base64");
    ciphertext[0] = ciphertext[0]! ^ 1;
    expect(() => decryptPayload({ ...payload, ciphertext: ciphertext.toString("base64") }, key)).toThrow();
  });

  it.each([4, 8, 12, 13, 14, 15])("rejects a payload tag truncated to %i bytes", (bytes) => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo", resourceType: "memory", plaintext: "authenticated content", keyRecord: key
    });
    const truncated = Buffer.from(payload.authTag, "base64").subarray(0, bytes).toString("base64");

    expect(decryptPayload(payload, key)).toBe("authenticated content");
    expect(() => decryptPayload({ ...payload, authTag: truncated }, key)).toThrow(/authentication tag/i);
  });

  it.each([4, 8, 12, 13, 14, 15])("rejects a wrapped-key tag truncated to %i bytes", (bytes) => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const payload = encryptPayload({
      workspaceId: "ws_demo", resourceType: "memory", plaintext: "authenticated content", keyRecord: key
    });
    const material = key.wrappedKeyMaterial!;
    const truncated = Buffer.from(material.authTag, "base64").subarray(0, bytes).toString("base64");

    expect(decryptPayload(payload, key)).toBe("authenticated content");
    expect(() => decryptPayload(payload, {
      ...key, wrappedKeyMaterial: { ...material, authTag: truncated }
    })).toThrow(/authentication tag/i);
  });

  it.each(["nonce", "authTag", "ciphertext"] as const)("refuses nonstring stored payload %s before crypto", (field) => {
    const key = freshKey();
    const payload = encryptPayload({
      workspaceId: "ws_demo", resourceType: "memory", plaintext: "authenticated content", keyRecord: key
    });
    const malformed = { ...payload, [field]: { toString: () => payload[field] } } as unknown as EncryptedPayload;
    expect(() => decryptPayload(malformed, key)).toThrow(/Invalid encrypted payload.*material/i);
  });

  it.each(["nonce", "authTag", "ciphertext"] as const)("refuses nonstring stored wrapped-key %s before crypto", (field) => {
    vi.stubEnv("SERAI_MASTER_KEK", MASTER_KEK_A);
    const key = createKeyRecord({ workspaceId: "ws_demo", provider: "env-master-kek" });
    const payload = encryptPayload({
      workspaceId: "ws_demo", resourceType: "memory", plaintext: "authenticated content", keyRecord: key
    });
    const malformed = {
      ...key, wrappedKeyMaterial: { ...key.wrappedKeyMaterial!, [field]: 42 }
    } as unknown as KeyRecord;
    expect(() => decryptPayload(payload, malformed)).toThrow(/Invalid wrapped key material/i);
  });

  it("throws on NaN/invalid expiresAt", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" });
    expect(() =>
      encryptPayload({
        workspaceId: "ws_demo",
        resourceType: "memory",
        plaintext: "hi",
        keyRecord: key,
        expiresAt: "invalid-date"
      })
    ).toThrow(/expiresAt must be a future ISO timestamp/);
  });

  it("throws on empty authentication tag or nonce for decryptPayload", () => {
    const key = createKeyRecord({ workspaceId: "ws_demo" });
    const payload = encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "memory",
      plaintext: "hi",
      keyRecord: key
    });
    
    expect(() => decryptPayload({ ...payload, authTag: "" }, key)).toThrow(/Invalid encrypted payload/);
    expect(() => decryptPayload({ ...payload, nonce: "" }, key)).toThrow(/Invalid encrypted payload/);
  });
});

