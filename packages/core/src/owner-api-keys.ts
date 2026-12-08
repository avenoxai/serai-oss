import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { HubDataset, OwnerApiKeyRecord, UUID } from "./types.js";

export const OWNER_API_KEY_PREFIX = "serai_pat_";

export interface OwnerApiKeyStore {
  snapshot(): HubDataset;
  appendOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord;
  updateOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord;
}

export interface CreateOwnerApiKeyInput {
  ownerId: UUID;
  label: string;
  expiresAt?: string;
  now?: Date;
  rawKey?: string;
}

export interface CreateOwnerApiKeyResult {
  key: OwnerApiKeyRecord;
  rawKey: string;
}

export interface ResolvedOwnerApiKey {
  key: OwnerApiKeyRecord;
  ownerId: UUID;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function generateOwnerApiKey(byteLength = 32): string {
  return OWNER_API_KEY_PREFIX + randomBytes(byteLength).toString("base64url");
}

export function isOwnerApiKeyShape(value: string): boolean {
  return value.startsWith(OWNER_API_KEY_PREFIX) && value.length > OWNER_API_KEY_PREFIX.length + 32;
}

export function hashOwnerApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!isOwnerApiKeyShape(trimmed)) {
    throw new Error("Owner API key must use the serai_pat_ format.");
  }
  return sha256Text(`owner-api-key.v1:${trimmed}`);
}

export function previewOwnerApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  return `${OWNER_API_KEY_PREFIX}...${trimmed.slice(-6)}`;
}

export function listOwnerApiKeys(dataset: HubDataset, ownerId: UUID): OwnerApiKeyRecord[] {
  return dataset.ownerApiKeys
    .filter((key) => key.ownerId === ownerId)
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
}

export function createOwnerApiKeyOnStore(
  store: OwnerApiKeyStore,
  input: CreateOwnerApiKeyInput
): CreateOwnerApiKeyResult {
  const label = input.label.trim();
  if (!label) throw new Error("Owner API key label is required.");
  if (input.expiresAt && Number.isNaN(Date.parse(input.expiresAt))) {
    throw new Error("Owner API key expiresAt must be a valid ISO timestamp.");
  }
  const rawKey = input.rawKey ?? generateOwnerApiKey();
  const keyHash = hashOwnerApiKey(rawKey);
  if (store.snapshot().ownerApiKeys.some((key) => safeEqual(key.keyHash, keyHash))) {
    throw new Error("Owner API key already exists.");
  }
  const now = (input.now ?? new Date()).toISOString();
  const key: OwnerApiKeyRecord = {
    id: randomUUID(),
    ownerId: input.ownerId,
    label,
    keyHash,
    keyPreview: previewOwnerApiKey(rawKey),
    createdAt: now,
    expiresAt: input.expiresAt
  };
  store.appendOwnerApiKey(key);
  return { key, rawKey };
}

export function resolveOwnerApiKey(
  dataset: HubDataset,
  rawKey: string,
  now: Date = new Date()
): ResolvedOwnerApiKey {
  const keyHash = hashOwnerApiKey(rawKey);
  const key = dataset.ownerApiKeys.find((candidate) => safeEqual(candidate.keyHash, keyHash));
  if (!key) throw new Error("Owner API key is invalid.");
  if (key.revokedAt) throw new Error("Owner API key has been revoked.");
  if (key.expiresAt) {
    const expiresAtMs = Date.parse(key.expiresAt);
    if (Number.isNaN(expiresAtMs) || expiresAtMs <= now.getTime()) {
      throw new Error("Owner API key has expired.");
    }
  }
  return { key, ownerId: key.ownerId };
}

export function markOwnerApiKeyUsedOnStore(
  store: OwnerApiKeyStore,
  keyId: UUID,
  now: Date = new Date()
): OwnerApiKeyRecord {
  const key = store.snapshot().ownerApiKeys.find((candidate) => candidate.id === keyId);
  if (!key) throw new Error(`Unknown owner API key: ${keyId}`);
  const updated: OwnerApiKeyRecord = { ...key, lastUsedAt: now.toISOString() };
  return store.updateOwnerApiKey(updated);
}

export function revokeOwnerApiKeyOnStore(
  store: OwnerApiKeyStore,
  input: { ownerId: UUID; keyId: UUID; now?: Date }
): OwnerApiKeyRecord {
  const key = store.snapshot().ownerApiKeys.find(
    (candidate) => candidate.id === input.keyId && candidate.ownerId === input.ownerId
  );
  if (!key) throw new Error(`Unknown owner API key: ${input.keyId}`);
  const updated: OwnerApiKeyRecord = { ...key, revokedAt: (input.now ?? new Date()).toISOString() };
  return store.updateOwnerApiKey(updated);
}
