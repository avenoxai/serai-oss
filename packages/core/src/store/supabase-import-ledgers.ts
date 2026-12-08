import { sha256, stableJson } from "../receipt.js";
import { createHash } from "node:crypto";
import type { HubDataset, ResourceVersionRecord } from "../types.js";
import type { SqliteDatabase } from "./sqlite-schema.js";

export function resourceVersionContentHash(row: ResourceVersionRecord): string {
  return sha256({ resourceKind: row.resourceKind, resourceId: row.resourceId, resourceName: row.resourceName, snapshot: row.snapshot });
}

/** A quarantine cannot excuse gaps, forks or changed predecessor links. */
export function verifyImportResourceVersionChains(rows: ResourceVersionRecord[]): number {
  const heads = new Map<string, ResourceVersionRecord>();
  const ids = new Set<string>();
  for (const row of [...rows].sort((a, b) => a.version - b.version)) {
    const key = stableJson([row.workspaceId, row.resourceKind, row.resourceId]);
    const previous = heads.get(key);
    if (ids.has(row.id) || row.version !== (previous?.version ?? 0) + 1 || row.parentVersionId !== previous?.id || row.previousContentHash !== previous?.contentHash) {
      throw new Error(`Live import resource_versions failed content hash/chain verification; id=${row.id} version=${row.version} predecessor mismatch; publication blocked.`);
    }
    ids.add(row.id);
    heads.set(key, row);
  }
  return heads.size;
}

/** Native ledger digests must verify as stored; never repair imported history. */
export function verifyImportRuntimeLedgers(dataset: Pick<HubDataset, "resourceVersions" | "checkpoints">) {
  const chains = verifyImportResourceVersionChains(dataset.resourceVersions);
  const versions = new Map(dataset.resourceVersions.map((row) => [row.id, row]));
  for (const row of [...dataset.resourceVersions].sort((a, b) => a.version - b.version)) {
    const computed = resourceVersionContentHash(row);
    if (row.contentHash !== computed) throw new Error(`Live import resource_versions failed content hash/chain verification; id=${row.id} version=${row.version} stored=${row.contentHash} computed=${computed}; publication blocked.`);
  }
  const checkpoints = new Map(dataset.checkpoints.map((row) => [row.checkpointHash, row]));
  if (checkpoints.size !== dataset.checkpoints.length) throw new Error("Live import checkpoints contains duplicate chain hashes.");
  const children = new Set<string>();
  const verifiedCheckpoints = new Set<string>();
  let legacyCheckpointsVerified = 0;
  for (const row of dataset.checkpoints) {
    const seen = new Set<string>([row.checkpointHash]);
    let next = row;
    while (next.previousCheckpointHash && !verifiedCheckpoints.has(next.checkpointHash)) {
      const previous = checkpoints.get(next.previousCheckpointHash);
      // Scope belongs to each immediate predecessor -> child edge, not to
      // the checkpoint that happened to start this traversal.
      if (!previous || seen.has(previous.checkpointHash) || previous.workspaceId !== next.workspaceId || (previous.projectId !== undefined && previous.projectId !== next.projectId)) throw new Error("Live import checkpoints failed predecessor chain verification; publication blocked.");
      seen.add(previous.checkpointHash); next = previous;
    }
    // Every visited node's own predecessor edge has now passed (or was
    // already verified), so caching by node is independent of visit order.
    seen.forEach((hash) => verifiedCheckpoints.add(hash));
    if (row.previousCheckpointHash) {
      const edge = stableJson([row.workspaceId, row.projectId, row.previousCheckpointHash]);
      if (children.has(edge)) throw new Error("Live import checkpoints contains a forked chain.");
      children.add(edge);
    }
    const members = row.versionIds.map((id) => versions.get(id));
    if (members.some((version) => !version || version.workspaceId !== row.workspaceId || version.projectId !== undefined && version.projectId !== row.projectId)) throw new Error("Live import checkpoint_items references an absent or out-of-scope version; publication blocked.");
    // createFeatureCheckpoint orders latest versions by resource kind/name.
    const ordered = (members as ResourceVersionRecord[]).sort((a, b) => a.resourceKind.localeCompare(b.resourceKind) || a.resourceName.localeCompare(b.resourceName));
    const input = { name: row.name, versionIds: ordered.map((version) => version.id), contentHashes: ordered.map((version) => version.contentHash), previousCheckpointHash: row.previousCheckpointHash };
    if (row.checkpointHash !== sha256(input)) {
      // b3dd9e4f4 (2026-06-20): the old writer emitted this known optional
      // root field as literal undefined. No snapshot fields are reconstructed.
      const historical = Date.parse(row.createdAt) < Date.parse("2026-06-20T05:34:37Z");
      const legacy = historical && row.previousCheckpointHash === undefined
        ? createHash("sha256").update(`{${Object.keys(input).sort().map((key) => `${JSON.stringify(key)}:${stableJson(input[key as keyof typeof input])}`).join(",")}}`).digest("hex")
        : undefined;
      if (row.checkpointHash !== legacy) throw new Error(`Live import checkpoints failed content hash verification; id=${row.id}; publication blocked.`);
      legacyCheckpointsVerified++;
    }
  }
  return { resourceVersionsVerified: versions.size, resourceVersionChainsVerified: chains, checkpointsVerified: checkpoints.size, legacyCheckpointsVerified };
}

export function verifyLiveImportLedgers(dataset: HubDataset, database: SqliteDatabase) {
  const runtimeEvidence = verifyImportRuntimeLedgers(dataset);
  // audit_events has no runtime payload-digest writer/codec. Check its declared
  // links and archive every byte; do not invent an algorithm and claim rehashing.
  const audit = new Map<string, { previous?: string; scope: string }>();
  for (const raw of database.prepare("SELECT payload_json FROM store_import_archive WHERE source_table='audit_events'").iterate() as Iterable<{ payload_json: string }>) {
    const row = JSON.parse(raw.payload_json) as Record<string, unknown>;
    const hash = row.event_hash;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) || audit.has(hash) || row.previous_hash != null && typeof row.previous_hash !== "string") throw new Error("Live import audit_events has an invalid chain hash.");
    audit.set(hash, { previous: row.previous_hash as string | undefined ?? undefined, scope: stableJson([row.workspace_id, row.project_id ?? null]) });
  }
  const auditChildren = new Set<string>();
  const verifiedAudit = new Set<string>();
  for (const [hash, row] of audit) {
    let current = row; let currentHash = hash; const seen = new Set([hash]);
    while (current.previous && !verifiedAudit.has(currentHash)) {
      const previous = audit.get(current.previous);
      if (!previous || previous.scope !== row.scope || seen.has(current.previous)) throw new Error("Live import audit_events failed predecessor chain verification; publication blocked.");
      currentHash = current.previous; seen.add(currentHash); current = previous;
    }
    seen.forEach((entry) => verifiedAudit.add(entry));
    if (row.previous && auditChildren.has(row.previous)) throw new Error("Live import audit_events contains a forked chain.");
    if (row.previous) auditChildren.add(row.previous);
  }
  if (audit.size) throw new Error("Live import audit_events has no native payload digest codec; publication blocked rather than accepting an unverifiable chain.");
  return { ...runtimeEvidence, auditLinksVerified: audit.size, auditPayloadDigests: "not-present" as const };
}
