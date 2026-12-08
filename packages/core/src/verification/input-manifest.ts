/**
 * Native adaptation of Orvant engine/orvant_op/yurutme/karantina.py:29,87,98,116
 * and skills/orvant/scripts/core.py:1113. MIT terms in this package's NOTICE.
 * Hosts supply authenticated scope and observed bytes. Hashes are identity, not authority.
 */
import { createHash } from "node:crypto";

export interface VerificationInputFile {
  role: "verifier" | "config" | "fixture" | "input";
  /** Canonical project-relative path; never an absolute host path. */
  path: string;
  source: "base" | "head";
  /** null means unavailable, never an empty or successfully checked file. */
  digest: string | null;
}

export interface VerificationInputVersion {
  id: string;
  version: string;
  digest: string | null;
}

export interface VerificationInputManifest {
  schemaVersion: 1;
  workspaceId: string;
  projectId: string;
  taskId: string;
  generation: number;
  /** Opaque digest of the admitted criterion snapshot; not a new criterion schema. */
  criterionSnapshotDigest: string;
  files: VerificationInputFile[];
  inputVersions: VerificationInputVersion[];
  executionBase: string;
  executionHead: string;
  transportProfileDigest: string;
  sandboxProfileDigest: string;
}

export interface VerificationDrift {
  code: "verification-input-drift";
  field: "invalid-manifest" | "scope" | "taskId" | "generation" | "criterionSnapshotDigest" |
    "files" | "inputVersions" | "executionBase" | "executionHead" |
    "transportProfileDigest" | "sandboxProfileDigest";
  /** Aggregated digests only; no private paths, source, scope IDs or receipt IDs. */
  expectedDigest: string | null;
  observedDigest: string | null;
}

const MAX_ENTRIES = 256;
const MAX_PATH = 512;
const MAX_BYTES = 256 * 1024;
const ROOT_KEYS = ["schemaVersion", "workspaceId", "projectId", "taskId", "generation", "criterionSnapshotDigest",
  "files", "inputVersions", "executionBase", "executionHead", "transportProfileDigest", "sandboxProfileDigest"];
const invalid = (): never => { throw new Error("Invalid verification input manifest."); };
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const closed = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const identifier = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 128 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const commit = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Shared lexical containment check; hosts must additionally reject filesystem symlinks. */
export function isVerificationInputPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_PATH &&
    !/[\\:\x00-\x1f\x7f]/.test(value) && value === value.trim() &&
    value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

/** Copies a closed, bounded manifest into canonical order. Does not attest caller provenance. */
function canonicalManifest(value: VerificationInputManifest, requireAvailable: boolean): VerificationInputManifest {
  if (!record(value) || !closed(value, ROOT_KEYS) || value.schemaVersion !== 1 ||
    !identifier(value.workspaceId) || !identifier(value.projectId) || !identifier(value.taskId) ||
    !Number.isSafeInteger(value.generation) || value.generation < 1 || !digest(value.criterionSnapshotDigest) ||
    !commit(value.executionBase) || !commit(value.executionHead) || !digest(value.transportProfileDigest) ||
    !digest(value.sandboxProfileDigest) || !Array.isArray(value.files) || value.files.length < 1 ||
    value.files.length > MAX_ENTRIES || !Array.isArray(value.inputVersions) || value.inputVersions.length > MAX_ENTRIES) invalid();
  const fileIds = new Set<string>();
  const versionIds = new Set<string>();
  const files: VerificationInputFile[] = [];
  const inputVersions: VerificationInputVersion[] = [];
  const availableDigest = (d: unknown) => digest(d) || (!requireAvailable && d === null);
  for (const file of value.files) {
    if (!record(file) || !closed(file, ["role", "path", "source", "digest"]) ||
      !["verifier", "config", "fixture", "input"].includes(file.role) || !isVerificationInputPath(file.path) ||
      !["base", "head"].includes(file.source) || !availableDigest(file.digest)) invalid();
    // One path cannot have conflicting role or source declarations.
    if (fileIds.has(file.path)) invalid();
    fileIds.add(file.path);
    files.push({ role: file.role, path: file.path, source: file.source, digest: file.digest });
  }
  if (!files.some((file) => file.role === "verifier")) invalid();
  for (const input of value.inputVersions) {
    if (!record(input) || !closed(input, ["id", "version", "digest"]) || !identifier(input.id) ||
      !identifier(input.version) || !availableDigest(input.digest) || versionIds.has(input.id)) invalid();
    versionIds.add(input.id);
    inputVersions.push({ id: input.id, version: input.version, digest: input.digest });
  }
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  files.sort((a, b) => order(a.path, b.path));
  inputVersions.sort((a, b) => order(a.id, b.id));
  const canonical: VerificationInputManifest = {
    schemaVersion: 1, workspaceId: value.workspaceId, projectId: value.projectId, taskId: value.taskId,
    generation: value.generation, criterionSnapshotDigest: value.criterionSnapshotDigest, files, inputVersions,
    executionBase: value.executionBase, executionHead: value.executionHead,
    transportProfileDigest: value.transportProfileDigest, sandboxProfileDigest: value.sandboxProfileDigest
  };
  if (Buffer.byteLength(JSON.stringify(canonical)) > MAX_BYTES) invalid();
  return canonical;
}

/** Domain-separated identity for a complete observed manifest. Missing bytes cannot be cached. */
export function verificationCacheKey(manifest: VerificationInputManifest): string {
  return hash(["serai.verification-input.v1", canonicalManifest(manifest, true)]);
}

/**
 * Identity of the declared checker, its configuration/fixtures, dependency versions and runner
 * profiles. The full cache key still binds the task, generation and candidate input separately.
 * This identifies observed bytes; it does not establish checker quality or admission authority.
 */
export function verificationCheckerDigest(manifest: VerificationInputManifest): string {
  const canonical = canonicalManifest(manifest, true);
  return hash(["serai.verification-checker.v1", {
    executionBase: canonical.executionBase,
    files: canonical.files.filter((file) => file.role !== "input"),
    inputVersions: canonical.inputVersions,
    transportProfileDigest: canonical.transportProfileDigest,
    sandboxProfileDigest: canonical.sandboxProfileDigest
  }]);
}

/** Pure comparison. Malformed expected/observed state refuses reuse without disclosing contents. */
export function compareVerificationManifests(
  expected: VerificationInputManifest,
  observed: VerificationInputManifest
): VerificationDrift[] {
  let before: VerificationInputManifest;
  let after: VerificationInputManifest;
  try { before = canonicalManifest(expected, true); after = canonicalManifest(observed, false); }
  catch { return [{ code: "verification-input-drift", field: "invalid-manifest", expectedDigest: null, observedDigest: null }]; }
  const drifts: VerificationDrift[] = [];
  const compare = (field: VerificationDrift["field"], a: unknown, b: unknown) => {
    const expectedDigest = hash(a); const observedDigest = hash(b);
    if (expectedDigest !== observedDigest) drifts.push({ code: "verification-input-drift", field, expectedDigest, observedDigest });
  };
  compare("scope", [before.workspaceId, before.projectId], [after.workspaceId, after.projectId]);
  if (drifts.length > 0) return drifts; // Foreign scope never exposes additional comparisons.
  for (const field of ["taskId", "generation", "criterionSnapshotDigest", "files", "inputVersions",
    "executionBase", "executionHead", "transportProfileDigest", "sandboxProfileDigest"] as const) {
    compare(field, before[field], after[field]);
  }
  return drifts;
}
