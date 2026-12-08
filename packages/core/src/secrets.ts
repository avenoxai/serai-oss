import {
  createKeyRecord,
  decryptPayload,
  encryptPayload,
  encryptionStrictModeEnabled,
  resolveActiveKey,
  secretRedactionPatterns
} from "./encryption.js";
import { resolveActorAccess } from "./access.js";
import { createReceipt, sha256, type ReceiptVoidOnFailureCapable } from "./receipt.js";
import { HUB_INTERNAL_SEALED_RESOURCE_TYPE, isHubInternalSealedResourceType } from "./sealed-resource-types.js";
import type { HubStore } from "./store.js";
import type { EncryptedPayload, KeyRecord, ToolCallReceipt, UUID } from "./types.js";

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
export const WORKSPACE_SECRET_RESOURCE_TYPE = HUB_INTERNAL_SEALED_RESOURCE_TYPE.workspaceSecret;

export interface WorkspaceSecretSummary {
  name: string;
  contentHash: string;
  createdAt: string;
}

export interface WorkspaceSecretMutationResult extends WorkspaceSecretSummary {
  receipt: ToolCallReceipt;
  payload: EncryptedPayload;
}

export interface ExtractedSkillSecret {
  name: string;
  value: string;
  placeholder: string;
}

export interface SkillSecretExtractionResult {
  sanitizedBody: string;
  extracted: ExtractedSkillSecret[];
}

export interface SecretMutableStore extends Pick<HubStore, "snapshot" | "appendReceipt">, ReceiptVoidOnFailureCapable {
  appendKeyRecord(key: KeyRecord): KeyRecord;
  deleteKeyRecord(keyId: UUID): KeyRecord | undefined;
  appendEncryptedPayload(payload: EncryptedPayload): EncryptedPayload;
  replaceEncryptedPayload(previousId: UUID, payload: EncryptedPayload): EncryptedPayload;
  deleteEncryptedPayload(payloadId: UUID): EncryptedPayload | undefined;
}

function assertSecretName(name: string): string {
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error("Secret name must match /^[A-Z][A-Z0-9_]{0,127}$/.");
  }
  return name;
}

export function findSecretPlaceholders(text: string): string[] {
  const found = new Set<string>();
  const pattern = /\{\{vault:([A-Z][A-Z0-9_]{0,127})\}\}/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    found.add(match[1]!);
  }
  return [...found];
}

export function substituteSecretPlaceholders(text: string, values: Map<string, string>): { text: string; missing: string[] } {
  const missing = new Set<string>();
  const substituted = text.replace(/\{\{vault:([A-Z][A-Z0-9_]{0,127})\}\}/g, (placeholder, name: string) => {
    const value = values.get(name);
    if (value === undefined) {
      missing.add(name);
      return placeholder;
    }
    return value;
  });
  return { text: substituted, missing: [...missing] };
}

/**
 * Deep-collect every distinct {{vault:NAME}} placeholder name referenced anywhere
 * in a value — walking nested objects and arrays. Used at invoke time to discover
 * which workspace secrets a tool input needs before resolving them. Non-string
 * leaves are ignored; object keys are NOT scanned (placeholders only live in values).
 */
export function collectSecretPlaceholderNames(value: unknown): string[] {
  const names = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      for (const name of findSecretPlaceholders(node)) names.add(name);
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node && typeof node === "object") {
      for (const child of Object.values(node as Record<string, unknown>)) walk(child);
    }
  };
  walk(value);
  return [...names];
}

/**
 * Deep-substitute {{vault:NAME}} placeholders throughout a value, returning a fresh
 * copy (objects/arrays rebuilt, never mutated in place) and the names that had no
 * value. The companion to {@link collectSecretPlaceholderNames} for invoke-time
 * resolution: resolve the collected names into `values`, then rewrite the input.
 */
export function substituteSecretPlaceholdersDeep(value: unknown, values: Map<string, string>): { value: unknown; missing: string[] } {
  const missing = new Set<string>();
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      const result = substituteSecretPlaceholders(node, values);
      for (const name of result.missing) missing.add(name);
      return result.text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) out[key] = walk(child);
      return out;
    }
    return node;
  };
  return { value: walk(value), missing: [...missing] };
}

function exactSecretScope(payload: EncryptedPayload, workspaceId: UUID, projectId?: UUID): boolean {
  return payload.workspaceId === workspaceId &&
    (payload.projectId ?? undefined) === (projectId ?? undefined) &&
    payload.scope === (projectId ? "project" : "global");
}

function secretNameFromPayload(payload: EncryptedPayload): string | undefined {
  const name = payload.aad.secretName;
  return typeof name === "string" && SECRET_NAME_RE.test(name) ? name : undefined;
}

/** The read side of workspace-secret custody needs the snapshot only. */
export type SecretReadableStore = Pick<SecretMutableStore, "snapshot">;

function secretPayloadsInExactScope(store: SecretReadableStore, input: { workspaceId: UUID; projectId?: UUID }): EncryptedPayload[] {
  return store.snapshot().encryptedPayloads
    .filter((payload) => payload.resourceType === WORKSPACE_SECRET_RESOURCE_TYPE)
    .filter((payload) => exactSecretScope(payload, input.workspaceId, input.projectId));
}

function findExactSecretPayload(store: SecretReadableStore, input: { workspaceId: UUID; projectId?: UUID; name: string }): EncryptedPayload | undefined {
  return secretPayloadsInExactScope(store, input)
    .filter((payload) => secretNameFromPayload(payload) === input.name)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
}

export function resolveOrCreateWorkspaceKey(store: SecretMutableStore, input: { workspaceId: UUID }): KeyRecord {
  try {
    return resolveActiveKey(store.snapshot(), {
      workspaceId: input.workspaceId,
      keyScope: "workspace"
    });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("No active encryption key")) throw error;
  }
  const provider = process.env.SERAI_MASTER_KEK ? "env-master-kek" : "local-dev";
  if (provider === "local-dev" && encryptionStrictModeEnabled()) {
    throw new Error(
      "Encryption strict mode is on (SERAI_ENCRYPTION_STRICT=1): refusing to create a 'local-dev' workspace key; provision an 'env-master-kek' key before storing secrets."
    );
  }
  return store.appendKeyRecord(createKeyRecord({
    workspaceId: input.workspaceId,
    keyScope: "workspace",
    provider
  }));
}

function mutationReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  name: string;
  contentHash?: string;
  deleted?: boolean;
}): ToolCallReceipt {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: input.toolName,
    riskLevel: "write",
    status: "executed",
    input: {
      name: input.name,
      contentHash: input.contentHash,
      deleted: input.deleted
    },
    outputHash: sha256({
      name: input.name,
      contentHash: input.contentHash,
      deleted: input.deleted
    })
  });
}

export function setWorkspaceSecretOnStore(store: SecretMutableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  value: string;
}): WorkspaceSecretMutationResult {
  const access = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
  if (!access.permissions.includes("admin")) {
    throw new Error("Setting workspace secrets requires a workspace owner or admin identity.");
  }
  const name = assertSecretName(input.name);
  const guard = store.beginReceiptVoidGuard?.();
  const keyRecord = resolveOrCreateWorkspaceKey(store, { workspaceId: input.workspaceId });
  const payload = encryptPayload({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    resourceType: WORKSPACE_SECRET_RESOURCE_TYPE,
    sensitivity: "secret",
    plaintext: input.value,
    aad: { secretName: name },
    keyRecord
  });
  const existing = findExactSecretPayload(store, { workspaceId: input.workspaceId, projectId: input.projectId, name });
  const saved = existing
    ? store.replaceEncryptedPayload(existing.id, payload)
    : store.appendEncryptedPayload(payload);
  const rollbackCustody = () => {
    if (existing) store.replaceEncryptedPayload(saved.id, existing);
    else store.deleteEncryptedPayload(saved.id);
  };
  let receipt: ToolCallReceipt;
  try {
    receipt = store.appendReceipt(mutationReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_secret_set",
      name,
      contentHash: saved.contentHash
    }));
  } catch (error) {
    try {
      rollbackCustody();
    } catch (rollbackError) {
      const message = error instanceof Error ? error.message : String(error);
      const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new Error(`Secret set receipt append failed (${message}) and encrypted-payload rollback failed (${rollbackMessage}).`);
    }
    throw error;
  }
  // On enqueue-and-flush stores the payload/receipt writes above are only queued — the catch can
  // never see a deferred persist failure. Register the same rollback (plus a void receipt) to run
  // at flush settlement if any durable write guarded for this mutation fails
  // (credential-custody invariant: no durable secret change may survive without its audit receipt).
  store.enqueueReceiptVoidOnFailure?.({ receipt, voidReason: "secret-set-durable-write-failed", guard, compensate: rollbackCustody });
  return { name, contentHash: saved.contentHash, createdAt: saved.createdAt, payload: saved, receipt };
}

export function listWorkspaceSecretsOnStore(store: SecretMutableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
}): WorkspaceSecretSummary[] {
  const byName = new Map<string, WorkspaceSecretSummary>();
  const scoped = store.snapshot().encryptedPayloads
    .filter((payload) => payload.resourceType === WORKSPACE_SECRET_RESOURCE_TYPE)
    // Match get/delete's EXACT scope (exactSecretScope), not the broader read scope: a listed
    // secret must be retrievable in the same scope. isResourceInScope would surface workspace-
    // global names to a project caller that get/delete can never resolve (findExactSecretPayload),
    // breaking the list↔get invariant and leaving global secrets unmanageable from a project.
    .filter((payload) => exactSecretScope(payload, input.workspaceId, input.projectId))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  for (const payload of scoped) {
    const name = secretNameFromPayload(payload);
    if (!name || byName.has(name)) continue;
    byName.set(name, { name, contentHash: payload.contentHash, createdAt: payload.createdAt });
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

export function getWorkspaceSecretOnStore(store: SecretReadableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  name: string;
}): { name: string; value: string; contentHash: string; createdAt: string; payload: EncryptedPayload } {
  const name = assertSecretName(input.name);
  const payload = findExactSecretPayload(store, { workspaceId: input.workspaceId, projectId: input.projectId, name });
  if (!payload) throw new Error(`Workspace secret not found: ${name}`);
  const keyRecord = store.snapshot().keyRecords.find((key) => key.id === payload.keyId);
  if (!keyRecord) throw new Error(`Missing encryption key ${payload.keyId} for workspace secret ${name}`);
  return {
    name,
    value: decryptPayload(payload, keyRecord),
    contentHash: payload.contentHash,
    createdAt: payload.createdAt,
    payload
  };
}

/**
 * Whether a secret NAME is held in exactly this scope, without decrypting it: the same exact-scope
 * lookup `getWorkspaceSecretOnStore` resolves, so "present" here means "resolvable there" (a
 * workspace-global lookup does not see a project secret, and vice versa).
 */
export function hasWorkspaceSecret(store: SecretReadableStore, input: { workspaceId: UUID; projectId?: UUID; name: string }): boolean {
  return findExactSecretPayload(store, { workspaceId: input.workspaceId, projectId: input.projectId, name: assertSecretName(input.name) }) !== undefined;
}

/**
 * Resolve `{{vault:NAME}}` names to workspace-secret plaintext from the exact scope. This is the one
 * place a vault reference becomes a value: the external tool boundary (local MCP, Composio) and the
 * Jev typed-scorer client both resolve through it. A name that is missing, undecryptable or invalid
 * lands in `missing`; callers abort on any miss rather than ship a literal or half-resolved value.
 */
export function resolveWorkspaceSecretValues(store: SecretReadableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  names: readonly string[];
}): { values: Map<string, string>; missing: string[] } {
  const values = new Map<string, string>();
  const missing: string[] = [];
  for (const name of input.names) {
    let resolved: string | undefined;
    try {
      resolved = getWorkspaceSecretOnStore(store, { workspaceId: input.workspaceId, projectId: input.projectId, name }).value;
    } catch {
      resolved = undefined;
    }
    if (resolved === undefined) missing.push(name);
    else values.set(name, resolved);
  }
  return { values, missing };
}

/**
 * Resolve a credential held BY REFERENCE: `reference` must be exactly one whole `{{vault:NAME}}`
 * placeholder. Same custody and the same fail-closed rule as the external tool boundary: an unknown
 * name, a malformed reference or any leftover placeholder returns `ok: false` and the caller must
 * not make the call.
 */
export function resolveVaultCredentialReference(store: SecretReadableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  reference: string;
}): { ok: true; value: string } | { ok: false; missing: string[] } {
  const names = findSecretPlaceholders(input.reference);
  if (names.length !== 1 || input.reference !== `{{vault:${names[0]}}}`) return { ok: false, missing: names };
  const { values, missing } = resolveWorkspaceSecretValues(store, { workspaceId: input.workspaceId, projectId: input.projectId, names });
  if (missing.length > 0) return { ok: false, missing };
  const substituted = substituteSecretPlaceholders(input.reference, values);
  if (substituted.missing.length > 0 || findSecretPlaceholders(substituted.text).length > 0) return { ok: false, missing: substituted.missing };
  return { ok: true, value: substituted.text };
}

export function getWorkspaceSecretSummaryOnStore(store: SecretMutableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  name: string;
}): WorkspaceSecretSummary {
  const name = assertSecretName(input.name);
  const payload = findExactSecretPayload(store, { workspaceId: input.workspaceId, projectId: input.projectId, name });
  if (!payload) throw new Error(`Workspace secret not found: ${name}`);
  return {
    name,
    contentHash: payload.contentHash,
    createdAt: payload.createdAt
  };
}

function isExpiredAt(expiresAt: string | undefined, nowMs: number): boolean {
  if (expiresAt === undefined) return false;
  const expiresMs = Date.parse(expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs <= nowMs;
}

/**
 * Rotate every workspace secret onto a fresh `env-master-kek` key. Setting SERAI_MASTER_KEK
 * alone changes nothing: resolveActiveKey keeps returning the existing active (local-dev) key,
 * so new sets land on row-derivable custody and old payloads stay where they are. This mints a
 * key at version max+1 (which wins resolution from now on) and re-encrypts each secret under it,
 * preserving plaintext, scope, and the AAD secretName binding. The retired local-dev key stays
 * in the dataset but never resolves again; under SERAI_ENCRYPTION_STRICT=1 it also fails closed.
 * Live sealed replay and host-command payloads move to the new key too, keeping their id and
 * expiry, so a pending approval or ticket still opens once the retired key fails closed. Only
 * workspace secrets are reported in `rotated`.
 */
export function rotateWorkspaceSecretsKeyOnStore(store: SecretMutableStore, input: {
  workspaceId: UUID;
  actorId: UUID;
}): { newKeyId: UUID; rotated: WorkspaceSecretSummary[]; receipt: ToolCallReceipt } {
  if (!process.env.SERAI_MASTER_KEK || process.env.SERAI_MASTER_KEK.trim() === "") {
    throw new Error(
      "SERAI_MASTER_KEK must be set before rotating to env-master-kek custody (generate one with: openssl rand -base64 32)."
    );
  }
  const dataset = store.snapshot();
  const maxVersion = dataset.keyRecords
    .filter((key) => key.workspaceId === input.workspaceId && key.keyScope === "workspace")
    .reduce((max, key) => Math.max(max, key.version), 0);
  const rotationStartedAt = Date.now();
  const payloads = dataset.encryptedPayloads
    .filter((payload) => isHubInternalSealedResourceType(payload.resourceType))
    .filter((payload) => payload.workspaceId === input.workspaceId)
    // An expired replay or host-command payload is dead operational state that no reader
    // opens any more, and it cannot be re-sealed with its past expiry. It stays on its
    // retired key for the expiry sweep instead of blocking the rotation of live custody.
    .filter((payload) =>
      payload.resourceType === WORKSPACE_SECRET_RESOURCE_TYPE || !isExpiredAt(payload.expiresAt, rotationStartedAt)
    );
  const prepared = payloads.map((payload) => {
    const oldKey = dataset.keyRecords.find((key) => key.id === payload.keyId);
    if (!oldKey) throw new Error(`Missing encryption key ${payload.keyId} for encrypted payload ${payload.id}`);
    const plaintext = decryptPayload(payload, oldKey);
    // Carry forward caller AAD keys (secretName included); trust fields are re-derived by encryptPayload.
    const { workspaceId, projectId, resourceType, resourceId, sensitivity, keyId, ...extraAad } = payload.aad as Record<string, unknown>;
    return { payload, plaintext, extraAad };
  });

  const guard = store.beginReceiptVoidGuard?.();
  const newKey = store.appendKeyRecord(createKeyRecord({
    workspaceId: input.workspaceId,
    keyScope: "workspace",
    provider: "env-master-kek",
    version: maxVersion + 1
  }));

  const rotated: WorkspaceSecretSummary[] = [];
  const replacements: Array<{ currentId: UUID; previous: EncryptedPayload }> = [];
  const rollbackCustody = () => {
    for (const replacement of [...replacements].reverse()) {
      store.replaceEncryptedPayload(replacement.currentId, replacement.previous);
    }
    store.deleteKeyRecord(newKey.id);
  };
  let receipt: ToolCallReceipt;
  try {
    for (const { payload, plaintext, extraAad } of prepared) {
      const next = encryptPayload({
        workspaceId: payload.workspaceId,
        projectId: payload.projectId,
        resourceType: payload.resourceType,
        resourceId: payload.resourceId,
        sensitivity: payload.sensitivity,
        plaintext,
        aad: extraAad,
        keyRecord: newKey,
        expiresAt: payload.expiresAt ?? null
      });
      // Approvals, tickets and receipts point at a replay or host-command payload by id, so
      // those are re-sealed in place. A workspace secret is found by name and keeps getting
      // a fresh id, as before.
      const saved = store.replaceEncryptedPayload(
        payload.id,
        payload.resourceType === WORKSPACE_SECRET_RESOURCE_TYPE ? next : { ...next, id: payload.id }
      );
      replacements.push({ currentId: saved.id, previous: payload });
      if (saved.resourceType === WORKSPACE_SECRET_RESOURCE_TYPE) {
        rotated.push({
          name: secretNameFromPayload(saved) ?? "(unnamed)",
          contentHash: saved.contentHash,
          createdAt: saved.createdAt
        });
      }
    }

    receipt = store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      toolName: "hub_secret_rotate_key",
      riskLevel: "write",
      status: "executed",
      input: { newKeyId: newKey.id, provider: newKey.provider, rotatedCount: rotated.length },
      outputHash: sha256({ newKeyId: newKey.id, rotated: rotated.map((item) => item.name) })
    }));
  } catch (error) {
    try {
      rollbackCustody();
    } catch (rollbackError) {
      const message = error instanceof Error ? error.message : String(error);
      const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new Error(`Secret key rotation failed (${message}) and rollback failed (${rollbackMessage}).`);
    }
    throw error;
  }
  // Flush-settlement twin of the catch above for enqueue-and-flush stores: revert every
  // re-encrypted payload and the new key (and void the receipt) if the durable batch fails.
  store.enqueueReceiptVoidOnFailure?.({ receipt, voidReason: "secret-rotate-key-durable-write-failed", guard, compensate: rollbackCustody });
  return { newKeyId: newKey.id, rotated, receipt };
}

export function deleteWorkspaceSecretOnStore(store: SecretMutableStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
}): { name: string; deleted: boolean; contentHash?: string; receipt: ToolCallReceipt } {
  const name = assertSecretName(input.name);
  const guard = store.beginReceiptVoidGuard?.();
  const existing = findExactSecretPayload(store, { workspaceId: input.workspaceId, projectId: input.projectId, name });
  const deleted = existing ? Boolean(store.deleteEncryptedPayload(existing.id)) : false;
  const rollbackCustody = () => {
    if (deleted && existing) store.appendEncryptedPayload(existing);
  };
  let receipt: ToolCallReceipt;
  try {
    receipt = store.appendReceipt(mutationReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_secret_delete",
      name,
      contentHash: existing?.contentHash,
      deleted
    }));
  } catch (error) {
    if (deleted && existing) {
      try {
        rollbackCustody();
      } catch (rollbackError) {
        const message = error instanceof Error ? error.message : String(error);
        const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(`Secret delete receipt append failed (${message}) and encrypted-payload rollback failed (${rollbackMessage}).`);
      }
    }
    throw error;
  }
  // Only a real deletion changes custody; a deleted:false no-op has nothing to revert or void.
  if (deleted) {
    store.enqueueReceiptVoidOnFailure?.({ receipt, voidReason: "secret-delete-durable-write-failed", guard, compensate: rollbackCustody });
  }
  return { name, deleted, contentHash: existing?.contentHash, receipt };
}

interface SecretSpan {
  start: number;
  end: number;
  value: string;
}

function findSecretSpans(body: string): SecretSpan[] {
  const spans: SecretSpan[] = [];
  for (const { pattern, labelDelimited } of secretRedactionPatterns) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(body); match; match = pattern.exec(body)) {
      // Only strip a leading `LABEL[:=]` prefix for label-delimited patterns (KEY=value), whose
      // value never contains ':'/'='. Raw self-contained secrets (PEM/JWT/connection-string)
      // carry ':'/'=' inside the body, so strip nothing and extract the whole match — slicing at
      // the first delimiter would leave the secret's head (e.g. '-----BEGIN ... KEY-----') in
      // cleartext and vault a corrupted partial value.
      let valueOffset = 0;
      if (labelDelimited) {
        const assignment = match[0].match(/[:=]\s*["']?/);
        valueOffset = assignment?.index !== undefined ? assignment.index + assignment[0].length : 0;
      }
      spans.push({
        start: match.index + valueOffset,
        end: pattern.lastIndex,
        value: match[0].slice(valueOffset)
      });
      if (match[0] === "") pattern.lastIndex += 1;
    }
  }
  // Drop overlaps against the last SURVIVING span, not the previous array element: when an
  // intermediate span is dropped for overlapping a long earlier span, the next span must still be
  // compared to that earlier span's end, or a nested/staggered span could be kept and corrupt the
  // reverse-order replacement in extractSecretsFromSkillBody.
  return spans
    .sort((left, right) => left.start - right.start || right.end - left.end)
    .reduce<SecretSpan[]>((kept, span) => {
      const lastEnd = kept.length > 0 ? kept[kept.length - 1]!.end : -Infinity;
      if (span.start >= lastEnd) kept.push(span);
      return kept;
    }, []);
}

function screamingSnake(value: string): string {
  const candidate = value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const prefixed = /^[A-Z]/.test(candidate) ? candidate : `SKILL_${candidate}`;
  return prefixed.slice(0, 96) || "SKILL";
}

function lineForOffset(body: string, offset: number): string {
  const start = body.lastIndexOf("\n", offset - 1) + 1;
  const next = body.indexOf("\n", offset);
  const end = next >= 0 ? next : body.length;
  return body.slice(start, end);
}

function envNameForSpan(body: string, span: SecretSpan): string | undefined {
  const line = lineForOffset(body, span.start);
  const lineStart = body.lastIndexOf("\n", span.start - 1) + 1;
  const offsetInLine = span.start - lineStart;
  const beforeSecret = line.slice(0, offsetInLine);
  const match = beforeSecret.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]{0,127})\s*[:=]\s*["']?[^"']*$/);
  return match?.[1];
}

export function extractSecretsFromSkillBody(input: { slug: string; body: string }): SkillSecretExtractionResult {
  const spans = findSecretSpans(input.body);
  if (!spans.length) return { sanitizedBody: input.body, extracted: [] };

  const usedNames = new Set<string>();
  const extracted: ExtractedSkillSecret[] = [];
  const replacements = spans.map((span, index) => {
    const preferred = envNameForSpan(input.body, span) ?? `${screamingSnake(input.slug)}_SECRET_${index + 1}`;
    let name = preferred;
    let suffix = 2;
    while (usedNames.has(name)) {
      const base = preferred.slice(0, Math.max(1, 128 - (`_${suffix}`).length));
      name = `${base}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(name);
    const placeholder = `{{vault:${name}}}`;
    extracted.push({ name, value: span.value, placeholder });
    return { ...span, placeholder };
  });

  let sanitizedBody = input.body;
  for (const replacement of [...replacements].reverse()) {
    sanitizedBody = `${sanitizedBody.slice(0, replacement.start)}${replacement.placeholder}${sanitizedBody.slice(replacement.end)}`;
  }
  return { sanitizedBody, extracted };
}
