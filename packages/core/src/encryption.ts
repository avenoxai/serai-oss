import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { isResourceInScope } from "./context/scope.js";
import { encryptedPayloadExpiryAt } from "./encrypted-payload-expiry.js";
import { sha256, stableJson } from "./receipt.js";
import { redactDetectedSecretSpans } from "./secret-patterns.js";
import { knobNumber } from "./tuning/index.js";
import type {
  AgentVisibleKeyRecord,
  AgentVisibleEncryptedPayload,
  EncryptedPayload,
  EncryptionKeyScope,
  EncryptionPosture,
  EncryptionProvider,
  HubDataset,
  KeyRecord,
  ResourceScope,
  SensitivityLevel,
  UUID,
  WrappedKeyMaterial
} from "./types.js";

const algorithm = "aes-256-gcm" as const;

// The named secret-shape registry now lives in the secret-patterns leaf so the diagnostics
// redactor can classify a match without importing this module (encryption -> receipt ->
// diagnostics-redaction would be a cycle). Re-exported here so every existing importer and
// the package's public surface are unchanged.
export { secretRedactionPatterns } from "./secret-patterns.js";

/**
 * The `secret.highEntropyThreshold` knob. No detector consumes it today: a labeled credential
 * assignment is flagged "high-entropy" by its shape (label plus assignment), not by a measured
 * entropy. The knob is reserved for a future entropy gate (RDM1001-12).
 */
export function secretHighEntropyThreshold(): number {
  return knobNumber("secret.highEntropyThreshold");
}

export function secretMinTokenLength(): number {
  return knobNumber("secret.minTokenLength");
}

export function redactSecretsForEmbedding(value: string): { text: string; redacted: boolean; types: string[] } {
  const result = redactDetectedSecretSpans(value);
  return { text: result.text, redacted: result.redacted, types: result.types };
}

export interface KeyRecordInput {
  workspaceId: UUID;
  projectId?: UUID;
  keyScope?: EncryptionKeyScope;
  provider?: EncryptionProvider;
  keyRef?: string;
  /** Rotation: a higher version wins resolveActiveKey within the same scope. */
  version?: number;
}

export interface EncryptPayloadInput {
  workspaceId: UUID;
  projectId?: UUID;
  resourceType: string;
  resourceId?: UUID;
  sensitivity?: SensitivityLevel;
  plaintext: string;
  aad?: Record<string, unknown>;
  keyRecord: KeyRecord;
  /** Explicit expiry override; null opts retained source truth out of age-based expiry. */
  expiresAt?: string | null;
}

export interface ResolveKeyInput {
  workspaceId: UUID;
  projectId?: UUID;
  keyId?: UUID;
  keyScope?: EncryptionKeyScope;
}

export function createKeyRecord(input: KeyRecordInput): KeyRecord {
  const now = new Date().toISOString();
  const scope: ResourceScope = input.projectId ? "project" : "global";
  const id = randomUUID();
  const provider: EncryptionProvider = input.provider ?? "local-dev";
  const projectSegment = input.projectId ?? "global";

  const record: KeyRecord = {
    id,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    keyScope: input.keyScope ?? (input.projectId ? "project" : "workspace"),
    provider,
    keyRef: input.keyRef ?? `${provider}://${input.workspaceId}/${projectSegment}/${id}`,
    algorithm,
    status: "active",
    version: input.version ?? 1,
    createdAt: now
  };

  if (provider === "env-master-kek") {
    // Generate a random per-record data key and persist ONLY its wrapped form. The plaintext
    // DEK never leaves this function; durable custody lives in the env-injected master KEK, so
    // a database dump of this record cannot reconstruct the key (satisfies ADR-0008).
    const dataKey = randomBytes(32);
    record.wrappedKeyMaterial = wrapDataKey(dataKey, id, loadMasterKek());
  }

  return record;
}

const MASTER_KEK_ENV_VAR = "SERAI_MASTER_KEK";
const ENCRYPTION_STRICT_ENV_VAR = "SERAI_ENCRYPTION_STRICT";
const DEK_WRAP_AAD_PREFIX = "serai-dek-wrap:";

/**
 * Production-grade encryption gate. When enabled (`SERAI_ENCRYPTION_STRICT=1`) the row-derived
 * `local-dev` provider is forbidden, forcing every crypto op onto a real custody provider
 * (`env-master-kek`). Off by default so existing dev/test/demo flows keep working unchanged;
 * flip it on once `env-master-kek` keys are provisioned.
 */
export function encryptionStrictModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ENCRYPTION_STRICT_ENV_VAR] === "1";
}

function loadMasterKek(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env[MASTER_KEK_ENV_VAR];
  if (!raw || raw.trim() === "") {
    throw new Error(
      `${MASTER_KEK_ENV_VAR} is not set; the 'env-master-kek' provider requires a base64-encoded 32-byte master key (generate one with: openssl rand -base64 32)`
    );
  }
  const decoded = Buffer.from(raw.trim(), "base64");
  if (decoded.length !== 32) {
    throw new Error(
      `${MASTER_KEK_ENV_VAR} must decode to exactly 32 bytes (got ${decoded.length}); generate one with: openssl rand -base64 32`
    );
  }
  return decoded;
}

function masterKekFingerprint(masterKek: Buffer): string {
  return createHash("sha256").update(masterKek).digest("hex").slice(0, 16);
}

function wrapDataKey(dataKey: Buffer, keyId: string, masterKek: Buffer): WrappedKeyMaterial {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(algorithm, masterKek, nonce);
  cipher.setAAD(Buffer.from(`${DEK_WRAP_AAD_PREFIX}${keyId}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(dataKey), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    nonce: nonce.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    kekFingerprint: masterKekFingerprint(masterKek)
  };
}

function decodeCipherMaterial(
  material: Pick<EncryptedPayload, "nonce" | "authTag" | "ciphertext">,
  label: "wrapped key" | "encrypted payload"
): { nonce: Buffer; authTag: Buffer; ciphertext: Buffer } {
  if (typeof material.nonce !== "string" || typeof material.authTag !== "string" || typeof material.ciphertext !== "string") {
    throw new Error(`Invalid ${label} material: nonce, authentication tag and ciphertext must be strings`);
  }
  const nonce = Buffer.from(material.nonce, "base64");
  const authTag = Buffer.from(material.authTag, "base64");
  // Both writers use 96-bit nonces and full 128-bit tags. GCM also accepts shorter tags
  // unless the reader enforces this format, so a truncated stored tag must be refused.
  if (nonce.length !== 12) throw new Error(`Invalid ${label} initialization vector: expected 12 bytes`);
  if (authTag.length !== 16) throw new Error(`Invalid ${label} authentication tag: expected 16 bytes`);
  return { nonce, authTag, ciphertext: Buffer.from(material.ciphertext, "base64") };
}

function unwrapDataKey(material: WrappedKeyMaterial, keyId: string, masterKek: Buffer): Buffer {
  if (material.kekFingerprint && material.kekFingerprint !== masterKekFingerprint(masterKek)) {
    throw new Error(
      `${MASTER_KEK_ENV_VAR} does not match the master key that wrapped data key ${keyId} (KEK fingerprint mismatch)`
    );
  }
  const decoded = decodeCipherMaterial(material, "wrapped key");
  const decipher = createDecipheriv(algorithm, masterKek, decoded.nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`${DEK_WRAP_AAD_PREFIX}${keyId}`, "utf8"));
  decipher.setAuthTag(decoded.authTag);
  return Buffer.concat([decipher.update(decoded.ciphertext), decipher.final()]);
}

/**
 * Resolve the AES-256-GCM data key for a key record, branching on its provider:
 * - `local-dev`: deterministic derivation from public identifiers. DEV/TEST ONLY — a database
 *   dump reconstructs this key, so it is refused when `SERAI_ENCRYPTION_STRICT=1`.
 * - `env-master-kek`: unwrap the per-record DEK with the env-injected master KEK. A dump holds
 *   only the wrapped DEK and cannot derive the key without `SERAI_MASTER_KEK`.
 * - `supabase-vault` / `external-kms`: not implemented — fail closed rather than silently
 *   falling back to insecure row derivation (the gap the audit flagged).
 */
function resolveDataKey(keyRecord: KeyRecord, env: NodeJS.ProcessEnv = process.env): Buffer {
  switch (keyRecord.provider) {
    case "local-dev":
      if (encryptionStrictModeEnabled(env)) {
        throw new Error(
          `Encryption strict mode is on (${ENCRYPTION_STRICT_ENV_VAR}=1): the 'local-dev' key provider is forbidden in production; provision an 'env-master-kek' key (key ${keyRecord.id})`
        );
      }
      return deriveLocalKey(keyRecord);
    case "env-master-kek":
      if (!keyRecord.wrappedKeyMaterial) {
        throw new Error(`Key ${keyRecord.id} uses the 'env-master-kek' provider but has no wrapped key material`);
      }
      return unwrapDataKey(keyRecord.wrappedKeyMaterial, keyRecord.id, loadMasterKek(env));
    case "supabase-vault":
    case "external-kms":
      throw new Error(
        `Encryption provider '${keyRecord.provider}' is not implemented; use 'env-master-kek' for real custody or 'local-dev' for tests (key ${keyRecord.id})`
      );
    default:
      throw new Error(`Unknown encryption provider '${String(keyRecord.provider)}' for key ${keyRecord.id}`);
  }
}

function deriveLocalKey(keyRecord: KeyRecord): Buffer {
  return createHash("sha256").update(`${keyRecord.id}:${keyRecord.keyRef}:${keyRecord.version}`).digest();
}

function omitUndefined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

export function resolveActiveKey(dataset: HubDataset, input: ResolveKeyInput): KeyRecord {
  if (input.keyId) {
    // T1-5: the exact-id path must honor project scope like the search path below. Matching
    // on workspace alone let a project-A invocation resolve project-B's key by id and decrypt
    // same-workspace payloads from a project its approval never covered.
    const exact = dataset.keyRecords.find(
      (item) => item.id === input.keyId && isResourceInScope(item, input.workspaceId, input.projectId)
    );
    if (!exact) throw new Error(`Unknown encryption key: ${input.keyId}`);
    if (exact.status !== "active" && exact.status !== "rotating") throw new Error(`Encryption key is not usable: ${exact.id}`);
    return exact;
  }

  const matches = dataset.keyRecords
    .filter((item) => item.status === "active")
    .filter((item) => isResourceInScope(item, input.workspaceId, input.projectId))
    .filter((item) => !input.keyScope || item.keyScope === input.keyScope)
    .sort((a, b) => {
      if (a.scope === b.scope) return b.version - a.version;
      return a.scope === "project" ? -1 : 1;
    });

  const key = matches[0];
  if (!key) {
    throw new Error(`No active encryption key for workspace ${input.workspaceId}${input.projectId ? ` project ${input.projectId}` : ""}`);
  }

  return key;
}

export function encryptPayload(input: EncryptPayloadInput): EncryptedPayload {
  if (input.keyRecord.status !== "active" && input.keyRecord.status !== "rotating") {
    throw new Error(`Encryption key is not usable: ${input.keyRecord.id}`);
  }

  const createdAt = new Date().toISOString();
  const sensitivity = input.sensitivity ?? "sensitive";
  const expiresAt = input.expiresAt === null
    ? undefined
    : input.expiresAt ?? encryptedPayloadExpiryAt({
        resourceType: input.resourceType,
        sensitivity,
        createdAt
      });
  const parsedExpiresAt = expiresAt ? Date.parse(expiresAt) : NaN;
  if (expiresAt && (!Number.isFinite(parsedExpiresAt) || parsedExpiresAt <= Date.parse(createdAt))) {
    throw new Error("Encrypted payload expiresAt must be a future ISO timestamp.");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv(algorithm, resolveDataKey(input.keyRecord), nonce);
  // Hub-trusted fields are spread LAST so a caller-supplied aad cannot override the authenticated
  // workspace/project/key/sensitivity binding (the whole point of the GCM AAD). Extra caller keys
  // are still bound, they just cannot impersonate the reserved trust fields.
  const aad = omitUndefined({
    ...input.aad,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    sensitivity,
    keyId: input.keyRecord.id,
    expiresAt
  });
  cipher.setAAD(Buffer.from(stableJson(aad), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(input.plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    sensitivity,
    keyId: input.keyRecord.id,
    algorithm,
    nonce: nonce.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authTag: authTag.toString("base64"),
    aad,
    contentHash: sha256(input.plaintext),
    createdAt,
    expiresAt
  };
}

function assertPayloadAadField(payload: EncryptedPayload, field: string, expected: unknown): void {
  if (expected === undefined) {
    if (Object.prototype.hasOwnProperty.call(payload.aad, field)) {
      throw new Error(`Encrypted payload AAD ${field} mismatch for ${payload.id}.`);
    }
    return;
  }
  if (payload.aad[field] !== expected) {
    throw new Error(`Encrypted payload AAD ${field} mismatch for ${payload.id}.`);
  }
}

function assertPayloadAadMatchesEnvelope(payload: EncryptedPayload): void {
  // Stored/transported envelopes can reach this typed API after JSON deserialization.
  // Refuse malformed AAD before field access; never substitute an empty object.
  if (payload.aad === null || typeof payload.aad !== "object" || Array.isArray(payload.aad)) {
    throw new Error("Invalid encrypted payload AAD: expected an object");
  }
  const expectedScope: ResourceScope = payload.projectId ? "project" : "global";
  if (payload.scope !== expectedScope) {
    throw new Error(`Encrypted payload scope mismatch for ${payload.id}.`);
  }
  assertPayloadAadField(payload, "workspaceId", payload.workspaceId);
  assertPayloadAadField(payload, "projectId", payload.projectId);
  assertPayloadAadField(payload, "resourceType", payload.resourceType);
  assertPayloadAadField(payload, "resourceId", payload.resourceId);
  assertPayloadAadField(payload, "sensitivity", payload.sensitivity);
  assertPayloadAadField(payload, "keyId", payload.keyId);
  assertPayloadAadField(payload, "expiresAt", payload.expiresAt);
}

export function decryptPayload(payload: EncryptedPayload, keyRecord: KeyRecord): string {
  if (payload.keyId !== keyRecord.id) {
    throw new Error(`Key mismatch for encrypted payload ${payload.id}`);
  }
  if (keyRecord.status !== "active" && keyRecord.status !== "rotating") {
    throw new Error(`Encryption key is not usable: ${keyRecord.id}`);
  }
  assertPayloadAadMatchesEnvelope(payload);
  if (!payload.nonce || !payload.authTag) {
    throw new Error(`Invalid encrypted payload: nonce and authTag cannot be empty for ${payload.id}`);
  }

  const decoded = decodeCipherMaterial(payload, "encrypted payload");
  const decipher = createDecipheriv(algorithm, resolveDataKey(keyRecord), decoded.nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(stableJson(payload.aad), "utf8"));
  decipher.setAuthTag(decoded.authTag);

  return Buffer.concat([decipher.update(decoded.ciphertext), decipher.final()]).toString("utf8");
}

export function redactEncryptedPayloadForAgent(payload: EncryptedPayload): AgentVisibleEncryptedPayload {
  return {
    id: payload.id,
    resourceType: payload.resourceType,
    resourceId: payload.resourceId,
    sensitivity: payload.sensitivity,
    keyId: payload.keyId,
    algorithm: payload.algorithm,
    contentHash: payload.contentHash,
    createdAt: payload.createdAt,
    expiresAt: payload.expiresAt,
    note: "Ciphertext and key material are withheld from agents. Request scoped plaintext through hub policy."
  };
}

export function redactKeyRecordForAgent(keyRecord: KeyRecord): AgentVisibleKeyRecord {
  return {
    id: keyRecord.id,
    scope: keyRecord.scope,
    projectId: keyRecord.projectId,
    keyScope: keyRecord.keyScope,
    provider: keyRecord.provider,
    algorithm: keyRecord.algorithm,
    status: keyRecord.status,
    version: keyRecord.version,
    createdAt: keyRecord.createdAt,
    note: "Key references and key material are withheld from agents."
  };
}

export function buildEncryptionPosture(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): EncryptionPosture {
  return {
    workspaceId,
    projectId,
    activeKeys: dataset.keyRecords
      .filter((item) => item.status === "active" && isResourceInScope(item, workspaceId, projectId))
      .map((item) => redactKeyRecordForAgent(item)),
    encryptedPayloads: dataset.encryptedPayloads
      .filter((item) => isResourceInScope(item, workspaceId, projectId))
      .map((item) => redactEncryptedPayloadForAgent(item)),
    policy: {
      defaultSensitiveAtRest: true,
      agentReceivesKeys: false,
      credentialStorage: "vault-reference-only",
      plaintextExposure: "scoped-excerpts-only"
    }
  };
}
