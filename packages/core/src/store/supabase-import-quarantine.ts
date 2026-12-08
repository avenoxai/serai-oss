import { sha256, stableJson } from "../receipt.js";
import { SUPABASE_IMPORT_DOMAINS } from "../supabase/import-domains.js";
import type { DbRecord } from "../supabase/row-mappers.js";
import { resourceVersionContentHash, verifyImportResourceVersionChains } from "./supabase-import-ledgers.js";
import type { SqliteDatabase } from "./sqlite-schema.js";

/** Operator declaration, not a signature or a replacement for content verification. */
export interface ImportIntegrityQuarantine {
  version: 1;
  sourceIdentity: string;
  attestedBy: string;
  reason: string;
  resourceVersions: {
    id: string;
    version: number;
    rawRowHash: string;
    storedContentHash: string;
    computedContentHash: string;
  }[];
}
export interface ImportIntegrityQuarantineEvidence {
  attestation: ImportIntegrityQuarantine;
  /** Whole contaminated lineages, including otherwise valid descendants. */
  resourceVersionIds: string[];
  /** Checkpoint membership dependencies and their transitive chain successors. */
  checkpointIds: string[];
}
const hashPattern = /^[a-f0-9]{64}$/;
const text = (value: unknown, min: number, max: number) => typeof value === "string" && value.trim().length >= min && value.length <= max;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function parseImportIntegrityQuarantine(value: unknown): ImportIntegrityQuarantine {
  if (!record(value) || value.version !== 1 || !text(value.sourceIdentity, 1, 256) || !text(value.attestedBy, 1, 160) || !text(value.reason, 20, 2000) ||
      !Array.isArray(value.resourceVersions) || !value.resourceVersions.length || value.resourceVersions.length > 10_000 ||
      Object.keys(value).some((key) => !["version", "sourceIdentity", "attestedBy", "reason", "resourceVersions"].includes(key))) throw new Error("Invalid integrity quarantine attestation; require version=1, sourceIdentity, attestedBy, a review reason and exact resourceVersions evidence.");
  const ids = new Set<string>();
  for (const entry of value.resourceVersions) {
    if (!record(entry) || !text(entry.id, 1, 128) || !Number.isSafeInteger(entry.version) || (entry.version as number) < 1 ||
        ["rawRowHash", "storedContentHash", "computedContentHash"].some((key) => typeof entry[key] !== "string" || !hashPattern.test(entry[key] as string)) ||
        Object.keys(entry).some((key) => !["id", "version", "rawRowHash", "storedContentHash", "computedContentHash"].includes(key)) || ids.has(entry.id as string)) throw new Error("Invalid or duplicate integrity quarantine row evidence.");
    ids.add(entry.id as string);
  }
  // Detach from caller mutation across asynchronous source reads.
  return JSON.parse(stableJson(value)) as ImportIntegrityQuarantine;
}

function archive(database: SqliteDatabase, table: string): DbRecord[] {
  return (database.prepare("SELECT payload_json,payload_hash FROM store_import_archive WHERE source_table=? ORDER BY ordinal").all(table) as { payload_json: string; payload_hash: string }[]).map((row) => {
    const raw = JSON.parse(row.payload_json) as DbRecord;
    if (sha256(raw) !== row.payload_hash) throw new Error(`Integrity quarantine archive ${table} failed row hash verification.`);
    return raw;
  });
}

/** Recomputed on import and offline verification; no wildcard or digest repair. */
export function planImportIntegrityQuarantine(database: SqliteDatabase, sourceIdentity: string | undefined, input: ImportIntegrityQuarantine): ImportIntegrityQuarantineEvidence {
  const attestation = parseImportIntegrityQuarantine(input);
  if (!sourceIdentity || sourceIdentity !== attestation.sourceIdentity) throw new Error("Integrity quarantine source identity does not match this capture.");
  const rawVersions = archive(database, "resource_versions");
  const versions = rawVersions.map((raw) => SUPABASE_IMPORT_DOMAINS.resourceVersions.map(raw));
  verifyImportResourceVersionChains(versions);
  const declared = new Map(attestation.resourceVersions.map((entry) => [entry.id, entry]));
  const contaminated = new Set<string>();
  const lineage = (row: typeof versions[number]) => stableJson([row.workspaceId, row.resourceKind, row.resourceId]);
  for (let index = 0; index < versions.length; index++) {
    const row = versions[index]!;
    const computedContentHash = resourceVersionContentHash(row);
    if (row.contentHash === computedContentHash) continue;
    const observed = { id: row.id, version: row.version, rawRowHash: sha256(rawVersions[index]), storedContentHash: row.contentHash, computedContentHash };
    if (stableJson(declared.get(row.id)) !== stableJson(observed)) throw new Error(`Integrity quarantine has absent or stale evidence for resource_versions id=${row.id} version=${row.version}; publication blocked.`);
    declared.delete(row.id); contaminated.add(lineage(row));
  }
  if (declared.size) throw new Error("Integrity quarantine names absent or currently valid rows; publication blocked.");
  const resourceVersionIds = versions.filter((row) => contaminated.has(lineage(row))).map((row) => row.id).sort();
  const quarantined = new Set(resourceVersionIds);
  const checkpoints = archive(database, "checkpoints");
  const checkpointIds = new Set(archive(database, "checkpoint_items").filter((row) => quarantined.has(String(row.version_id))).map((row) => String(row.checkpoint_id)));
  // A retained checkpoint must never assert ancestry through a withheld checkpoint.
  let changed = true;
  while (changed) {
    changed = false;
    const excludedHashes = new Set(checkpoints.filter((row) => checkpointIds.has(String(row.id))).map((row) => row.checkpoint_hash));
    for (const row of checkpoints) if (row.previous_checkpoint_hash && excludedHashes.has(row.previous_checkpoint_hash) && !checkpointIds.has(String(row.id))) {
      checkpointIds.add(String(row.id)); changed = true;
    }
  }
  return { attestation, resourceVersionIds, checkpointIds: [...checkpointIds].sort() };
}

export function assertSameImportIntegrityQuarantine(recorded: ImportIntegrityQuarantineEvidence | undefined, requested: ImportIntegrityQuarantine | undefined): void {
  if (stableJson(recorded?.attestation) !== stableJson(requested)) throw new Error("Resume/import requires the same integrity quarantine attestation as the sealed manifest.");
}
