import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  isUuid,
  scopedRow
} from "../row-mappers.js";
import type {
  EncryptedPayload,
  KeyRecord,
  UUID
} from "../../types.js";

export function appendKeyRecord(ctx: SupabaseStoreContext, key: KeyRecord): KeyRecord {
  const index = ctx.dataset.keyRecords.findIndex((item) => item.id === key.id);
  if (index < 0) {
    ctx.dataset.keyRecords.push(key);
  } else {
    ctx.dataset.keyRecords[index] = key;
  }
  ctx.enqueue(() => persistKeyRecord(ctx, key));
  return key;
}

export function deleteKeyRecord(ctx: SupabaseStoreContext, keyId: UUID): KeyRecord | undefined {
  const index = ctx.dataset.keyRecords.findIndex((item) => item.id === keyId);
  if (index < 0) return undefined;
  const [deleted] = ctx.dataset.keyRecords.splice(index, 1);
  ctx.enqueue(() => deletePersistedKeyRecord(ctx, keyId));
  return deleted;
}

export function appendEncryptedPayload(ctx: SupabaseStoreContext, payload: EncryptedPayload): EncryptedPayload {
  const index = ctx.dataset.encryptedPayloads.findIndex((item) => item.id === payload.id);
  if (index < 0) {
    ctx.dataset.encryptedPayloads.push(payload);
  } else {
    ctx.dataset.encryptedPayloads[index] = payload;
  }
  ctx.enqueue(() => persistEncryptedPayload(ctx, payload));
  return payload;
}

export function replaceEncryptedPayload(ctx: SupabaseStoreContext, previousId: UUID, payload: EncryptedPayload): EncryptedPayload {
  const index = ctx.dataset.encryptedPayloads.findIndex((item) => item.id === previousId);
  if (index < 0) {
    ctx.dataset.encryptedPayloads.push(payload);
  } else {
    ctx.dataset.encryptedPayloads.splice(index, 1, payload);
  }
  ctx.enqueue(async () => {
    // Persist the replacement BEFORE deleting the previous row: a crash between the two
    // then leaves a duplicate (reads are newest-first per name; converges on next write)
    // instead of losing the only encrypted copy of a secret.
    await persistEncryptedPayload(ctx, payload);
    // An in-place replacement (same id) is one upsert; deleting "the previous row" would
    // delete the row that was just written.
    if (previousId !== payload.id) await deletePersistedEncryptedPayload(ctx, previousId);
  });
  return payload;
}

export function deleteEncryptedPayload(ctx: SupabaseStoreContext, payloadId: UUID): EncryptedPayload | undefined {
  const index = ctx.dataset.encryptedPayloads.findIndex((item) => item.id === payloadId);
  if (index < 0) return undefined;
  const [deleted] = ctx.dataset.encryptedPayloads.splice(index, 1);
  ctx.enqueue(() => deletePersistedEncryptedPayload(ctx, payloadId));
  return deleted;
}

export async function persistKeyRecord(ctx: SupabaseStoreContext, key: KeyRecord) {
  const refs = await ctx.resolveScope(key.workspaceId, key.projectId);
  const id = isUuid(key.id) ? key.id : deterministicUuid(`encryption-key:${key.id}`);
  await ctx.upsert("encryption_key_records", {
    id,
    ...scopedRow(refs, key),
    key_scope: key.keyScope,
    provider: key.provider,
    key_ref: key.keyRef,
    wrapped_key_material: key.wrappedKeyMaterial ?? null,
    algorithm: key.algorithm,
    status: key.status,
    version: key.version,
    created_at: key.createdAt,
    rotated_at: key.rotatedAt ?? null
  });
  ctx.idAliases.set(key.id, id);
}

export async function deletePersistedKeyRecord(ctx: SupabaseStoreContext, keyId: UUID) {
  const id = ctx.resolveAlias(keyId);
  ctx.recordStoreWrite("encryption_key_records", "delete");
  const { error } = await ctx.client
    .from("encryption_key_records")
    .delete()
    .eq("id", isUuid(id) ? id : deterministicUuid(`encryption-key:${keyId}`));
  if (error) throw new Error(`encryption_key_records delete failed: ${error.message}`);
}

export async function persistEncryptedPayload(ctx: SupabaseStoreContext, payload: EncryptedPayload) {
  const refs = await ctx.resolveScope(payload.workspaceId, payload.projectId);
  const id = isUuid(payload.id) ? payload.id : deterministicUuid(`encrypted-payload:${payload.id}`);
  const keyAlias = ctx.resolveAlias(payload.keyId);
  await ctx.upsert("encrypted_payloads", {
    id,
    ...scopedRow(refs, payload),
    resource_type: payload.resourceType,
    resource_id: payload.resourceId && isUuid(payload.resourceId) ? payload.resourceId : null,
    sensitivity: payload.sensitivity,
    key_id: isUuid(keyAlias) ? keyAlias : deterministicUuid(`encryption-key:${payload.keyId}`),
    algorithm: payload.algorithm,
    nonce: payload.nonce,
    ciphertext: payload.ciphertext,
    auth_tag: payload.authTag,
    aad: payload.aad,
    content_hash: payload.contentHash,
    created_at: payload.createdAt,
    expires_at: payload.expiresAt ?? null
  });
  ctx.idAliases.set(payload.id, id);
}

export async function deletePersistedEncryptedPayload(ctx: SupabaseStoreContext, payloadId: UUID) {
  const id = ctx.resolveAlias(payloadId);
  ctx.recordStoreWrite("encrypted_payloads", "delete");
  const { error } = await ctx.client
    .from("encrypted_payloads")
    .delete()
    .eq("id", isUuid(id) ? id : deterministicUuid(`encrypted-payload:${payloadId}`));
  if (error) throw new Error(`encrypted_payloads delete failed: ${error.message}`);
}
