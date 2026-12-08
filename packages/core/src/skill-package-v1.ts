/**
 * SSPP/1 — Serai Skill Package Protocol v1 (commit 1: types + strict codec).
 *
 * This module is the strict storage shape for a published skill release. It carries
 * four separable layers (spec A.1): the scoped release record, the portable semantic
 * artifact, the provenance/lineage envelope, and nothing about target projection —
 * projection state lives in `skill_sync_state`, never in a package.
 *
 * Deliberate boundaries for this commit:
 * - No runtime behavior changes. `HubPackageManifest` remains the primary manifest;
 *   nothing here is wired into publication, storage, or projection yet.
 * - No canonical `metadata`/`extensions` bag, no author-asserted `compatibility`,
 *   no secret values, no vault ids, no runtime install roots.
 * - `mode: "legacy-migration"` here is a *tolerant v1 parse* (fills the documented
 *   defaults, downgrades unknown keys to diagnostics). Mapping legacy
 *   `HubPackageManifest`/`draftManifest` keys into v1 is a separate converter that
 *   lands with the backfill commit; this codec only decodes v1-shaped input.
 *
 * Digest discipline (spec A.3):
 * - `artifactDigest = sha256(normalized artifact)` — structural, via the existing
 *   `stableJson`-backed `sha256`.
 * - `packageDigest = sha256(normalized manifest)` — includes provenance/lineage,
 *   excludes publication status and timestamps, and never self-references.
 * - Content digests (`procedure.digest`, support `digest`) are raw-byte sha256 over
 *   the exact decoded bytes, so a base64 asset and its utf-8 twin hash identically.
 */
import { createHash } from "node:crypto";
import { sha256, stableJson } from "./receipt.js";
import { slugifySkillName } from "./skills.js";
import { allowedSkillSupportDirectories, validateSkillPackage } from "./skill-forge/validation.js";
import type {
  ResourceScope,
  RiskLevel,
  ScopedResource,
  SkillOrigin,
  SkillStatus,
  SkillSupportFileKind,
  UUID
} from "./types.js";

/** Lowercase 64-character hex digest. Runtime validator: `SHA256_HEX_PATTERN`. */
export type Sha256Hex = string;

export const SKILL_PACKAGE_SCHEMA_V1 = "serai.skill-package.v1" as const;

export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
// Mirrors the agent-template semver rule so one repo speaks one version grammar.
export const SKILL_PACKAGE_SEMVER_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const SKILL_PACKAGE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const SKILL_PACKAGE_MAX_SLUG_LENGTH = 64;
export const SKILL_PACKAGE_MAX_PROCEDURE_CHARS = 100_000;
export const SKILL_PACKAGE_MAX_SUPPORT_BYTES = 1_048_576;

export interface SkillPackageRecordV1 extends ScopedResource {
  /** skill_packages.id — immutable release identity. */
  id: UUID;
  /** skill_packages.candidate_id — required for newly published v1 rows. */
  candidateId: UUID;
  /** Denormalized and equality-checked against manifest.artifact.identity.slug. */
  name: string;
  /** Denormalized semantic version. Never the resource_versions integer. */
  version: string;
  /** Publication state for querying. Excluded from packageDigest. */
  status: SkillStatus;
  /** Denormalized provenance source family. */
  origin: SkillOrigin;
  /** serai://skills/{skillId}/packages/{packageId} */
  sourceUri: string;
  /** Maps to skill_packages.source_hash = sha256(normalized manifest). */
  packageDigest: Sha256Hex;
  /** Denormalized union of publication-time provenance receipt IDs. */
  sourceReceiptIds: UUID[];
  manifest: SkillPackageManifestV1;
  createdAt: string;
}

export interface SkillPackageManifestV1 {
  schema: typeof SKILL_PACKAGE_SCHEMA_V1;
  binding: SkillPackageBindingV1;
  artifactDigest: Sha256Hex;
  artifact: SkillPackageArtifactV1;
  lineage: SkillPackageLineageV1;
  provenance: SkillPackageProvenanceV1;
}

export interface SkillPackageBindingV1 {
  /** Stable skill identity; maps to skill_candidates.id. */
  skillId: UUID;
  workspaceId: UUID;
  scope: ResourceScope;
  projectId?: UUID;
}

export interface SkillPackageArtifactV1 {
  identity: SkillPackageIdentityV1;
  catalog: SkillPackageCatalogV1;
  activation: SkillActivationContractV1;
  content: SkillPackageContentV1;
}

export interface SkillPackageIdentityV1 {
  slug: string;
  displayName: string;
  semanticVersion: string;
}

export interface SkillPackageCatalogV1 {
  description: string;
  tags: string[];
  category?: string;
  /**
   * Retrieval affinity only. This is not dependency resolution.
   * Dependencies use requirement kind "skill-package".
   */
  related: string[];
}

export interface SkillActivationContractV1 {
  positive: SkillActivationPredicateV1[];
  exclusions: SkillActivationPredicateV1[];
  /**
   * "explicit-only" is a semantic restriction, not an authority grant.
   * Policy may always impose stricter behavior.
   */
  invocation: "implicit-or-explicit" | "explicit-only";
  requirements: SkillRequirementClauseV1[];
  /**
   * Authored declaration. Effective risk is max(
   *   declaredRiskClass,
   *   deterministicValidationFloor,
   *   governedOperationRisk
   * ).
   */
  declaredRiskClass: RiskLevel;
  verification: SkillVerificationContractV1;
}

export type SkillActivationPredicateV1 =
  | { id: string; kind: "intent"; text: string }
  | { id: string; kind: "path-glob"; pattern: string; matchOn: "mentioned" | "opened" | "changed" }
  | { id: string; kind: "tool-call"; toolPattern: string; phase: "before" | "after" }
  | { id: string; kind: "lifecycle-event"; event: "session-start" | "stop" | "pre-compact" | "post-compact" }
  | { id: string; kind: "manual" };

export interface SkillRequirementClauseV1 {
  id: string;
  strength: "required" | "recommended";
  expression: { allOf: SkillCapabilityRequirementV1[] } | { anyOf: SkillCapabilityRequirementV1[] };
}

export interface SkillVersionConstraintV1 {
  operator: "exact" | "at-least";
  version: string;
}

export type SkillRuntimeFeatureV1 =
  | "implicit-skill-discovery"
  | "explicit-skill-invocation"
  | "session-hydration"
  | "support-files"
  | "support-script-execution"
  | "hooks"
  | "subagents"
  | "native-tool-policy"
  | "approval-request"
  | "hub-governed-tool-routing";

export type SkillCapabilityRequirementV1 =
  | { kind: "runtime-feature"; feature: SkillRuntimeFeatureV1; version?: SkillVersionConstraintV1 }
  | { kind: "mcp-server"; server: string; tools?: string[]; version?: SkillVersionConstraintV1 }
  | { kind: "executable"; command: string; version?: SkillVersionConstraintV1 }
  | { kind: "hub-tool"; name: string }
  | {
      /**
       * Logical binding only. A package must never contain a vault ID,
       * token, key, or plaintext secret.
       */
      kind: "credential-binding";
      key: string;
      provider?: string;
    }
  | { kind: "skill-package"; slug: string; version?: SkillVersionConstraintV1; artifactDigest?: Sha256Hex }
  | { kind: "support-access"; modes: Array<"read" | "execute">; fileKinds: SkillSupportFileKind[] };

export interface SkillVerificationContractV1 {
  mode: "none" | "all" | "any";
  checks: SkillVerificationCheckV1[];
}

export type SkillVerificationCheckV1 =
  | { id: string; kind: "receipt"; toolPattern?: string; status: "executed"; minCount: number }
  | {
      id: string;
      kind: "artifact";
      selector: { kind: "path-glob"; pattern: string };
      expectation: "exists" | "changed" | "digest-equals";
      expectedDigest?: Sha256Hex;
    }
  | { id: string; kind: "support-script"; path: `scripts/${string}`; expectedExitCode: number }
  | { id: string; kind: "operator-acceptance" };

export interface SkillPackageContentV1 {
  procedure: SkillProcedureV1;
  support: SkillSupportResourceV1[];
}

export interface SkillProcedureV1 {
  mediaType: "text/markdown";
  encoding: "utf-8";
  /**
   * Exact agent-authored text. No line-ending normalization, trimming,
   * frontmatter reserialization, summarization, or paraphrase.
   */
  text: string;
  digest: Sha256Hex;
}

export type SkillSupportContentV1 =
  | { encoding: "utf-8"; text: string }
  | {
      /**
       * Allowed only for kind="asset".
       * The validator limits decoded bytes, not the base64 string length.
       */
      encoding: "base64";
      data: string;
    };

export interface SkillSupportResourceV1 {
  path: string;
  kind: SkillSupportFileKind;
  purpose: string;
  mediaType: string;
  content: SkillSupportContentV1;
  digest: Sha256Hex;
}

export interface SkillPackageLineageV1 {
  parents: SkillPackageParentV1[];
}

export interface SkillPackageParentV1 {
  relation: "revision-of" | "fork-of" | "merged-from" | "restored-from" | "supersedes";
  skillId?: UUID;
  packageId?: UUID;
  artifactDigest?: Sha256Hex;
  slug?: string;
}

export interface SkillPackageProvenanceV1 {
  source: SkillPackageSourceV1;
  attestations: SkillPackageAttestationV1[];
}

export type SkillPackageSourceV1 =
  | { kind: "connected-agent"; actorId: UUID; sessionId?: UUID; authoredAt: string; receiptIds: UUID[] }
  | {
      kind: "filesystem-import";
      surface: string;
      locator: string;
      observedDigest: Sha256Hex;
      importedAt: string;
      receiptIds: UUID[];
    }
  | { kind: "git"; uri: string; commit: string; observedDigest: Sha256Hex; receiptIds: UUID[] }
  | {
      kind: "template-install";
      templateId: string;
      templateVersion: string;
      sourceArtifactDigest: Sha256Hex;
      installedAt: string;
      receiptIds: UUID[];
    }
  | { kind: "legacy-migration"; candidateId: UUID; migratedAt: string; receiptIds: UUID[] };

export type SkillPackageAttestationV1 =
  | {
      kind: "validation";
      subjectDigest: Sha256Hex;
      validatorVersion: string;
      valid: boolean;
      findingCodes: string[];
      issuedAt: string;
      receiptIds: UUID[];
    }
  | {
      kind: "trust-scan";
      subjectDigest: Sha256Hex;
      scannerVersion: string;
      verdict: "clean" | "warn" | "blocked";
      findingCodes: string[];
      issuedAt: string;
      receiptIds: UUID[];
    };

export type SkillPackageParserMode = "strict" | "legacy-migration";

export type SkillPackageDiagnosticSeverity = "error" | "warning";

export type SkillPackageDiagnosticCode =
  | "unsupported-schema"
  | "unknown-key"
  | "missing-field"
  | "invalid-type"
  | "invalid-value"
  | "duplicate-id"
  | "digest-mismatch"
  | "scope-invariant"
  | "row-mirror-mismatch"
  | "limit-exceeded"
  | "secret-detected"
  | "legacy-default-applied"
  | "unmapped-legacy-key";

export interface SkillPackageMigrationDiagnostic {
  severity: SkillPackageDiagnosticSeverity;
  code: SkillPackageDiagnosticCode;
  /** Dotted path into the decoded input, e.g. `artifact.identity.slug`. */
  path: string;
  detail: string;
}

export interface SkillPackageParseResultV1 {
  package?: SkillPackageManifestV1;
  diagnostics: SkillPackageMigrationDiagnostic[];
}

export interface SkillPackageRecordParseResultV1 {
  record?: SkillPackageRecordV1;
  diagnostics: SkillPackageMigrationDiagnostic[];
}

/**
 * The v1 origin-to-source-family table. `record.origin` is a denormalized query
 * column, so it must agree with the provenance source kind rather than drift.
 */
export const SKILL_PACKAGE_ORIGIN_SOURCE_FAMILIES: Readonly<Record<SkillPackageSourceV1["kind"], readonly SkillOrigin[]>> =
  Object.freeze({
    "connected-agent": ["agent", "human", "background-review", "gardener"],
    "filesystem-import": ["imported", "hub-provided"],
    git: ["imported"],
    "template-install": ["imported", "hub-provided"],
    // Legacy rows carry whatever origin the candidate had before SSPP/1 existed.
    "legacy-migration": ["human", "agent", "background-review", "imported", "gardener", "hub-provided"]
  });

export class SkillPackageCodecError extends Error {
  readonly diagnostics: SkillPackageMigrationDiagnostic[];

  constructor(subject: string, diagnostics: SkillPackageMigrationDiagnostic[]) {
    const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
    const first = errors[0];
    super(
      `SSPP/1 strict parse rejected the ${subject} (${errors.length} error${errors.length === 1 ? "" : "s"}); first: ` +
        `${first ? `${first.code} at ${first.path}: ${first.detail}` : "no diagnostic recorded"}`
    );
    this.name = "SkillPackageCodecError";
    this.diagnostics = diagnostics;
  }
}

// ---------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------

/** Raw-byte sha256 over exact content bytes (never stableJson-wrapped). */
export function skillContentDigestV1(value: string | Buffer): Sha256Hex {
  return createHash("sha256")
    .update(typeof value === "string" ? Buffer.from(value, "utf8") : value)
    .digest("hex");
}

export function skillProcedureDigestV1(text: string): Sha256Hex {
  return skillContentDigestV1(text);
}

export function skillSupportContentBytesV1(content: SkillSupportContentV1): Buffer {
  return content.encoding === "base64" ? Buffer.from(content.data, "base64") : Buffer.from(content.text, "utf8");
}

export function skillSupportDigestV1(content: SkillSupportContentV1): Sha256Hex {
  return skillContentDigestV1(skillSupportContentBytesV1(content));
}

export function skillArtifactDigest(artifact: SkillPackageArtifactV1): Sha256Hex {
  return sha256(normalizeSkillPackageArtifactV1(artifact));
}

export function skillPackageDigest(manifest: SkillPackageManifestV1): Sha256Hex {
  return sha256(normalizeSkillPackageManifestV1(manifest));
}

export function skillPackageSourceUriV1(skillId: UUID, packageId: UUID): string {
  return `serai://skills/${skillId}/packages/${packageId}`;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function compareStrings(left: string, right: string): number {
  // Byte-order comparison: locale-aware collation would make digests host-dependent.
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  return [...items].sort((left, right) => compareStrings(key(left), key(right)));
}

function parentSortKey(parent: SkillPackageParentV1): string {
  return [parent.relation, parent.skillId ?? "", parent.packageId ?? "", parent.artifactDigest ?? "", parent.slug ?? ""].join(
    "\0"
  );
}

function normalizeCapability(capability: SkillCapabilityRequirementV1): SkillCapabilityRequirementV1 {
  if (capability.kind === "mcp-server" && capability.tools !== undefined && capability.tools.length === 0) {
    const { tools: _dropped, ...rest } = capability;
    return { ...rest };
  }
  return { ...capability };
}

function normalizeClause(clause: SkillRequirementClauseV1): SkillRequirementClauseV1 {
  const expression =
    "allOf" in clause.expression
      ? { allOf: clause.expression.allOf.map(normalizeCapability) }
      : { anyOf: clause.expression.anyOf.map(normalizeCapability) };
  return { id: clause.id, strength: clause.strength, expression };
}

/**
 * Reorders only structurally unordered arrays and drops the one documented empty
 * form (`mcp-server.tools: []`). Prose, content bytes, and authored ordering inside
 * an `allOf`/`anyOf` expression are preserved exactly.
 */
export function normalizeSkillPackageArtifactV1(artifact: SkillPackageArtifactV1): SkillPackageArtifactV1 {
  const { identity, catalog, activation, content } = artifact;
  return {
    identity: { slug: identity.slug, displayName: identity.displayName, semanticVersion: identity.semanticVersion },
    catalog: {
      description: catalog.description,
      tags: [...catalog.tags].sort(compareStrings),
      ...(catalog.category === undefined ? {} : { category: catalog.category }),
      related: [...catalog.related].sort(compareStrings)
    },
    activation: {
      positive: sortedBy(activation.positive, (predicate) => predicate.id).map((predicate) => ({ ...predicate })),
      exclusions: sortedBy(activation.exclusions, (predicate) => predicate.id).map((predicate) => ({ ...predicate })),
      invocation: activation.invocation,
      requirements: sortedBy(activation.requirements, (clause) => clause.id).map(normalizeClause),
      declaredRiskClass: activation.declaredRiskClass,
      verification: {
        mode: activation.verification.mode,
        checks: sortedBy(activation.verification.checks, (check) => check.id).map((check) => ({ ...check }))
      }
    },
    content: {
      procedure: { ...content.procedure },
      support: sortedBy(content.support, (resource) => resource.path).map((resource) => ({
        ...resource,
        content: { ...resource.content }
      }))
    }
  };
}

export function normalizeSkillPackageManifestV1(manifest: SkillPackageManifestV1): SkillPackageManifestV1 {
  return {
    schema: manifest.schema,
    binding: {
      skillId: manifest.binding.skillId,
      workspaceId: manifest.binding.workspaceId,
      scope: manifest.binding.scope,
      ...(manifest.binding.projectId === undefined ? {} : { projectId: manifest.binding.projectId })
    },
    artifactDigest: manifest.artifactDigest,
    artifact: normalizeSkillPackageArtifactV1(manifest.artifact),
    lineage: { parents: sortedBy(manifest.lineage.parents, parentSortKey).map((parent) => ({ ...parent })) },
    provenance: {
      source: { ...manifest.provenance.source },
      attestations: manifest.provenance.attestations.map((attestation) => ({ ...attestation }))
    }
  };
}

/** Canonical serialization: sorted keys, dropped `undefined`, byte-stable per input. */
export function serializeSkillPackageArtifactV1(artifact: SkillPackageArtifactV1): string {
  return stableJson(normalizeSkillPackageArtifactV1(artifact));
}

export function serializeSkillPackageManifestV1(manifest: SkillPackageManifestV1): string {
  return stableJson(normalizeSkillPackageManifestV1(manifest));
}

export function serializeSkillPackageRecordV1(record: SkillPackageRecordV1): string {
  return stableJson(normalizeSkillPackageRecordV1(record));
}

export function normalizeSkillPackageRecordV1(record: SkillPackageRecordV1): SkillPackageRecordV1 {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    scope: record.scope,
    ...(record.projectId === undefined ? {} : { projectId: record.projectId }),
    candidateId: record.candidateId,
    name: record.name,
    version: record.version,
    status: record.status,
    origin: record.origin,
    sourceUri: record.sourceUri,
    packageDigest: record.packageDigest,
    sourceReceiptIds: [...record.sourceReceiptIds],
    manifest: normalizeSkillPackageManifestV1(record.manifest),
    createdAt: record.createdAt
  };
}

// ---------------------------------------------------------------------------
// Strict decoding
// ---------------------------------------------------------------------------

const RESOURCE_SCOPES: readonly ResourceScope[] = ["global", "project"];
const RISK_LEVELS: readonly RiskLevel[] = ["read", "write", "external", "destructive"];
const SKILL_STATUSES: readonly SkillStatus[] = [
  "candidate",
  "draft",
  "testing",
  "approved",
  "active",
  "deprecated",
  "archived"
];
const SKILL_ORIGINS: readonly SkillOrigin[] = [
  "human",
  "agent",
  "background-review",
  "imported",
  "gardener",
  "hub-provided"
];
const SUPPORT_FILE_KINDS: readonly SkillSupportFileKind[] = ["reference", "template", "script", "asset"];
const RUNTIME_FEATURES: readonly SkillRuntimeFeatureV1[] = [
  "implicit-skill-discovery",
  "explicit-skill-invocation",
  "session-hydration",
  "support-files",
  "support-script-execution",
  "hooks",
  "subagents",
  "native-tool-policy",
  "approval-request",
  "hub-governed-tool-routing"
];

class DecodeContext {
  readonly mode: SkillPackageParserMode;
  readonly diagnostics: SkillPackageMigrationDiagnostic[] = [];

  constructor(mode: SkillPackageParserMode) {
    this.mode = mode;
  }

  get failed(): boolean {
    return this.diagnostics.some((diagnostic) => diagnostic.severity === "error");
  }

  error(code: SkillPackageDiagnosticCode, path: string, detail: string): undefined {
    this.diagnostics.push({ severity: "error", code, path, detail });
    return undefined;
  }

  warn(code: SkillPackageDiagnosticCode, path: string, detail: string): void {
    this.diagnostics.push({ severity: "warning", code, path, detail });
  }

  /** Strict mode rejects unknown keys; migration mode records them as unmapped. */
  unknownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
    const permitted = new Set(allowed);
    for (const key of Object.keys(value).sort(compareStrings)) {
      if (permitted.has(key)) continue;
      if (this.mode === "strict") {
        this.error("unknown-key", `${path}.${key}`, `unknown key "${key}" is not part of ${SKILL_PACKAGE_SCHEMA_V1}`);
      } else {
        this.warn("unmapped-legacy-key", `${path}.${key}`, `key "${key}" has no v1 destination and was dropped`);
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(context: DecodeContext, value: unknown, path: string): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (value === undefined) return context.error("missing-field", path, "required object is missing");
  return context.error("invalid-type", path, "expected an object");
}

function requireString(context: DecodeContext, value: unknown, path: string): string | undefined {
  if (value === undefined) return context.error("missing-field", path, "required string is missing");
  if (typeof value !== "string") return context.error("invalid-type", path, "expected a string");
  if (value.trim().length === 0) return context.error("invalid-value", path, "string must not be empty");
  return value;
}

function optionalString(context: DecodeContext, value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(context, value, path);
}

function requireEnum<T extends string>(
  context: DecodeContext,
  value: unknown,
  path: string,
  allowed: readonly T[]
): T | undefined {
  if (value === undefined) return context.error("missing-field", path, `required value is missing (expected one of ${allowed.join(", ")})`);
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    return context.error("invalid-value", path, `expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function requireArray(context: DecodeContext, value: unknown, path: string): unknown[] | undefined {
  if (value === undefined) return context.error("missing-field", path, "required array is missing");
  if (!Array.isArray(value)) return context.error("invalid-type", path, "expected an array");
  return value;
}

/** Required in strict mode; defaulted to `[]` with a diagnostic in migration mode. */
function requireArrayOrDefault(context: DecodeContext, value: unknown, path: string): unknown[] | undefined {
  if (value === undefined && context.mode === "legacy-migration") {
    context.warn("legacy-default-applied", path, "missing array defaulted to []");
    return [];
  }
  return requireArray(context, value, path);
}

function requireStringArray(context: DecodeContext, value: unknown, path: string): string[] | undefined {
  const raw = requireArrayOrDefault(context, value, path);
  if (raw === undefined) return undefined;
  const items: string[] = [];
  let ok = true;
  raw.forEach((entry, index) => {
    const item = requireString(context, entry, `${path}[${index}]`);
    if (item === undefined) ok = false;
    else items.push(item);
  });
  return ok ? items : undefined;
}

function requireDigest(context: DecodeContext, value: unknown, path: string): Sha256Hex | undefined {
  const raw = requireString(context, value, path);
  if (raw === undefined) return undefined;
  if (!SHA256_HEX_PATTERN.test(raw)) {
    return context.error("invalid-value", path, "expected a lowercase 64-character sha256 hex digest");
  }
  return raw;
}

function requireTimestamp(context: DecodeContext, value: unknown, path: string): string | undefined {
  const raw = requireString(context, value, path);
  if (raw === undefined) return undefined;
  if (Number.isNaN(Date.parse(raw))) return context.error("invalid-value", path, "expected an ISO-8601 timestamp");
  return raw;
}

function requireSemver(context: DecodeContext, value: unknown, path: string): string | undefined {
  const raw = requireString(context, value, path);
  if (raw === undefined) return undefined;
  if (!SKILL_PACKAGE_SEMVER_PATTERN.test(raw)) {
    return context.error("invalid-value", path, "expected a semver string (e.g. 1.0.0)");
  }
  return raw;
}

function requireInteger(context: DecodeContext, value: unknown, path: string, minimum: number): number | undefined {
  if (value === undefined) return context.error("missing-field", path, "required number is missing");
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return context.error("invalid-type", path, "expected an integer");
  }
  if (value < minimum) return context.error("invalid-value", path, `expected an integer >= ${minimum}`);
  return value;
}

function requireBoolean(context: DecodeContext, value: unknown, path: string): boolean | undefined {
  if (value === undefined) return context.error("missing-field", path, "required boolean is missing");
  if (typeof value !== "boolean") return context.error("invalid-type", path, "expected a boolean");
  return value;
}

function requireSafeRelativePath(context: DecodeContext, value: unknown, path: string): string | undefined {
  const raw = requireString(context, value, path);
  if (raw === undefined) return undefined;
  if (raw.startsWith("/") || raw.includes("..")) {
    return context.error("invalid-value", path, "expected a safe relative path without a leading / or ..");
  }
  return raw;
}

function decodeVersionConstraint(
  context: DecodeContext,
  value: unknown,
  path: string
): SkillVersionConstraintV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["operator", "version"], path);
  const operator = requireEnum(context, record.operator, `${path}.operator`, ["exact", "at-least"] as const);
  const version = requireSemver(context, record.version, `${path}.version`);
  if (operator === undefined || version === undefined) return undefined;
  return { operator, version };
}

function decodeCapability(context: DecodeContext, value: unknown, path: string): SkillCapabilityRequirementV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  const kind = requireEnum(context, record.kind, `${path}.kind`, [
    "runtime-feature",
    "mcp-server",
    "executable",
    "hub-tool",
    "credential-binding",
    "skill-package",
    "support-access"
  ] as const);
  if (kind === undefined) return undefined;

  switch (kind) {
    case "runtime-feature": {
      context.unknownKeys(record, ["kind", "feature", "version"], path);
      const feature = requireEnum(context, record.feature, `${path}.feature`, RUNTIME_FEATURES);
      const version = record.version === undefined ? undefined : decodeVersionConstraint(context, record.version, `${path}.version`);
      if (feature === undefined || (record.version !== undefined && version === undefined)) return undefined;
      return { kind, feature, ...(version ? { version } : {}) };
    }
    case "mcp-server": {
      context.unknownKeys(record, ["kind", "server", "tools", "version"], path);
      const server = requireString(context, record.server, `${path}.server`);
      const tools = record.tools === undefined ? undefined : requireStringArray(context, record.tools, `${path}.tools`);
      const version = record.version === undefined ? undefined : decodeVersionConstraint(context, record.version, `${path}.version`);
      if (server === undefined) return undefined;
      if (record.tools !== undefined && tools === undefined) return undefined;
      if (record.version !== undefined && version === undefined) return undefined;
      return { kind, server, ...(tools && tools.length > 0 ? { tools } : {}), ...(version ? { version } : {}) };
    }
    case "executable": {
      context.unknownKeys(record, ["kind", "command", "version"], path);
      const command = requireString(context, record.command, `${path}.command`);
      const version = record.version === undefined ? undefined : decodeVersionConstraint(context, record.version, `${path}.version`);
      if (command === undefined || (record.version !== undefined && version === undefined)) return undefined;
      return { kind, command, ...(version ? { version } : {}) };
    }
    case "hub-tool": {
      context.unknownKeys(record, ["kind", "name"], path);
      const name = requireString(context, record.name, `${path}.name`);
      if (name === undefined) return undefined;
      return { kind, name };
    }
    case "credential-binding": {
      context.unknownKeys(record, ["kind", "key", "provider"], path);
      const key = requireString(context, record.key, `${path}.key`);
      const provider = optionalString(context, record.provider, `${path}.provider`);
      if (key === undefined || (record.provider !== undefined && provider === undefined)) return undefined;
      return { kind, key, ...(provider ? { provider } : {}) };
    }
    case "skill-package": {
      context.unknownKeys(record, ["kind", "slug", "version", "artifactDigest"], path);
      const slug = requireString(context, record.slug, `${path}.slug`);
      if (slug !== undefined && !SKILL_PACKAGE_SLUG_PATTERN.test(slug)) {
        context.error("invalid-value", `${path}.slug`, "expected lowercase kebab-case");
        return undefined;
      }
      const version = record.version === undefined ? undefined : decodeVersionConstraint(context, record.version, `${path}.version`);
      const artifactDigest =
        record.artifactDigest === undefined ? undefined : requireDigest(context, record.artifactDigest, `${path}.artifactDigest`);
      if (slug === undefined) return undefined;
      if (record.version !== undefined && version === undefined) return undefined;
      if (record.artifactDigest !== undefined && artifactDigest === undefined) return undefined;
      return { kind, slug, ...(version ? { version } : {}), ...(artifactDigest ? { artifactDigest } : {}) };
    }
    case "support-access": {
      context.unknownKeys(record, ["kind", "modes", "fileKinds"], path);
      const rawModes = requireArray(context, record.modes, `${path}.modes`);
      const rawKinds = requireArray(context, record.fileKinds, `${path}.fileKinds`);
      if (rawModes === undefined || rawKinds === undefined) return undefined;
      if (rawModes.length === 0) context.error("invalid-value", `${path}.modes`, "expected a non-empty array");
      if (rawKinds.length === 0) context.error("invalid-value", `${path}.fileKinds`, "expected a non-empty array");
      const modes: Array<"read" | "execute"> = [];
      const fileKinds: SkillSupportFileKind[] = [];
      let ok = rawModes.length > 0 && rawKinds.length > 0;
      rawModes.forEach((entry, index) => {
        const mode = requireEnum(context, entry, `${path}.modes[${index}]`, ["read", "execute"] as const);
        if (mode === undefined) ok = false;
        else modes.push(mode);
      });
      rawKinds.forEach((entry, index) => {
        const fileKind = requireEnum(context, entry, `${path}.fileKinds[${index}]`, SUPPORT_FILE_KINDS);
        if (fileKind === undefined) ok = false;
        else fileKinds.push(fileKind);
      });
      return ok ? { kind, modes, fileKinds } : undefined;
    }
    default:
      return undefined;
  }
}

function decodePredicate(
  context: DecodeContext,
  value: unknown,
  path: string,
  slot: "positive" | "exclusions"
): SkillActivationPredicateV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  const kind = requireEnum(context, record.kind, `${path}.kind`, [
    "intent",
    "path-glob",
    "tool-call",
    "lifecycle-event",
    "manual"
  ] as const);
  const id = requireString(context, record.id, `${path}.id`);
  if (kind === undefined || id === undefined) return undefined;

  switch (kind) {
    case "intent": {
      context.unknownKeys(record, ["id", "kind", "text"], path);
      const text = requireString(context, record.text, `${path}.text`);
      return text === undefined ? undefined : { id, kind, text };
    }
    case "path-glob": {
      context.unknownKeys(record, ["id", "kind", "pattern", "matchOn"], path);
      const pattern = requireSafeRelativePath(context, record.pattern, `${path}.pattern`);
      const matchOn = requireEnum(context, record.matchOn, `${path}.matchOn`, ["mentioned", "opened", "changed"] as const);
      return pattern === undefined || matchOn === undefined ? undefined : { id, kind, pattern, matchOn };
    }
    case "tool-call": {
      context.unknownKeys(record, ["id", "kind", "toolPattern", "phase"], path);
      const toolPattern = requireString(context, record.toolPattern, `${path}.toolPattern`);
      const phase = requireEnum(context, record.phase, `${path}.phase`, ["before", "after"] as const);
      return toolPattern === undefined || phase === undefined ? undefined : { id, kind, toolPattern, phase };
    }
    case "lifecycle-event": {
      context.unknownKeys(record, ["id", "kind", "event"], path);
      const event = requireEnum(context, record.event, `${path}.event`, [
        "session-start",
        "stop",
        "pre-compact",
        "post-compact"
      ] as const);
      return event === undefined ? undefined : { id, kind, event };
    }
    case "manual": {
      context.unknownKeys(record, ["id", "kind"], path);
      if (slot === "exclusions") {
        return context.error("invalid-value", `${path}.kind`, "manual predicates are only valid in activation.positive");
      }
      return { id, kind };
    }
    default:
      return undefined;
  }
}

function decodeClause(context: DecodeContext, value: unknown, path: string): SkillRequirementClauseV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["id", "strength", "expression"], path);
  const id = requireString(context, record.id, `${path}.id`);
  const strength = requireEnum(context, record.strength, `${path}.strength`, ["required", "recommended"] as const);
  const expressionRecord = requireRecord(context, record.expression, `${path}.expression`);
  if (expressionRecord === undefined) return undefined;
  context.unknownKeys(expressionRecord, ["allOf", "anyOf"], `${path}.expression`);
  const hasAllOf = expressionRecord.allOf !== undefined;
  const hasAnyOf = expressionRecord.anyOf !== undefined;
  if (hasAllOf === hasAnyOf) {
    return context.error(
      "invalid-value",
      `${path}.expression`,
      "expected exactly one of allOf or anyOf"
    );
  }
  const operator = hasAllOf ? "allOf" : "anyOf";
  const rawCapabilities = requireArray(context, expressionRecord[operator], `${path}.expression.${operator}`);
  if (rawCapabilities === undefined) return undefined;
  if (rawCapabilities.length === 0) {
    return context.error("invalid-value", `${path}.expression.${operator}`, "expected a non-empty array");
  }
  const capabilities: SkillCapabilityRequirementV1[] = [];
  let ok = true;
  rawCapabilities.forEach((entry, index) => {
    const capability = decodeCapability(context, entry, `${path}.expression.${operator}[${index}]`);
    if (capability === undefined) ok = false;
    else capabilities.push(capability);
  });
  if (!ok || id === undefined || strength === undefined) return undefined;
  return {
    id,
    strength,
    expression: operator === "allOf" ? { allOf: capabilities } : { anyOf: capabilities }
  };
}

function decodeCheck(context: DecodeContext, value: unknown, path: string): SkillVerificationCheckV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  const kind = requireEnum(context, record.kind, `${path}.kind`, [
    "receipt",
    "artifact",
    "support-script",
    "operator-acceptance"
  ] as const);
  const id = requireString(context, record.id, `${path}.id`);
  if (kind === undefined || id === undefined) return undefined;

  switch (kind) {
    case "receipt": {
      context.unknownKeys(record, ["id", "kind", "toolPattern", "status", "minCount"], path);
      const status = requireEnum(context, record.status, `${path}.status`, ["executed"] as const);
      const minCount = requireInteger(context, record.minCount, `${path}.minCount`, 1);
      const toolPattern = optionalString(context, record.toolPattern, `${path}.toolPattern`);
      if (status === undefined || minCount === undefined) return undefined;
      if (record.toolPattern !== undefined && toolPattern === undefined) return undefined;
      return { id, kind, status, minCount, ...(toolPattern ? { toolPattern } : {}) };
    }
    case "artifact": {
      context.unknownKeys(record, ["id", "kind", "selector", "expectation", "expectedDigest"], path);
      const selectorRecord = requireRecord(context, record.selector, `${path}.selector`);
      let pattern: string | undefined;
      if (selectorRecord !== undefined) {
        context.unknownKeys(selectorRecord, ["kind", "pattern"], `${path}.selector`);
        const selectorKind = requireEnum(context, selectorRecord.kind, `${path}.selector.kind`, ["path-glob"] as const);
        pattern = requireSafeRelativePath(context, selectorRecord.pattern, `${path}.selector.pattern`);
        if (selectorKind === undefined) pattern = undefined;
      }
      const expectation = requireEnum(context, record.expectation, `${path}.expectation`, [
        "exists",
        "changed",
        "digest-equals"
      ] as const);
      const expectedDigest =
        record.expectedDigest === undefined ? undefined : requireDigest(context, record.expectedDigest, `${path}.expectedDigest`);
      if (expectation === "digest-equals" && record.expectedDigest === undefined) {
        return context.error("missing-field", `${path}.expectedDigest`, "expectation digest-equals requires expectedDigest");
      }
      if (expectation !== undefined && expectation !== "digest-equals" && record.expectedDigest !== undefined) {
        return context.error(
          "invalid-value",
          `${path}.expectedDigest`,
          `expectedDigest is only valid with expectation digest-equals (got ${expectation})`
        );
      }
      if (pattern === undefined || expectation === undefined) return undefined;
      if (record.expectedDigest !== undefined && expectedDigest === undefined) return undefined;
      return {
        id,
        kind,
        selector: { kind: "path-glob", pattern },
        expectation,
        ...(expectedDigest ? { expectedDigest } : {})
      };
    }
    case "support-script": {
      context.unknownKeys(record, ["id", "kind", "path", "expectedExitCode"], path);
      const scriptPath = requireSafeRelativePath(context, record.path, `${path}.path`);
      const expectedExitCode = requireInteger(context, record.expectedExitCode, `${path}.expectedExitCode`, 0);
      if (scriptPath !== undefined && !scriptPath.startsWith("scripts/")) {
        return context.error("invalid-value", `${path}.path`, "support-script path must live under scripts/");
      }
      if (scriptPath === undefined || expectedExitCode === undefined) return undefined;
      return { id, kind, path: scriptPath as `scripts/${string}`, expectedExitCode };
    }
    case "operator-acceptance": {
      context.unknownKeys(record, ["id", "kind"], path);
      return { id, kind };
    }
    default:
      return undefined;
  }
}

function decodeSupportResource(context: DecodeContext, value: unknown, path: string): SkillSupportResourceV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["path", "kind", "purpose", "mediaType", "content", "digest"], path);
  const resourcePath = requireSafeRelativePath(context, record.path, `${path}.path`);
  const kind = requireEnum(context, record.kind, `${path}.kind`, SUPPORT_FILE_KINDS);
  const purpose = requireString(context, record.purpose, `${path}.purpose`);
  let mediaType = optionalString(context, record.mediaType, `${path}.mediaType`);
  if (record.mediaType === undefined) {
    if (context.mode === "legacy-migration") {
      context.warn("legacy-default-applied", `${path}.mediaType`, "missing mediaType defaulted to text/plain");
      mediaType = "text/plain";
    } else {
      context.error("missing-field", `${path}.mediaType`, "required string is missing");
    }
  }

  if (resourcePath !== undefined) {
    const directory = resourcePath.split("/")[0] ?? "";
    if (!allowedSkillSupportDirectories.includes(directory as (typeof allowedSkillSupportDirectories)[number])) {
      context.error(
        "invalid-value",
        `${path}.path`,
        `support file must live under ${allowedSkillSupportDirectories.join("/, ")}/`
      );
    }
  }

  const contentRecord = requireRecord(context, record.content, `${path}.content`);
  let content: SkillSupportContentV1 | undefined;
  if (contentRecord !== undefined) {
    const encoding = requireEnum(context, contentRecord.encoding, `${path}.content.encoding`, ["utf-8", "base64"] as const);
    if (encoding === "utf-8") {
      context.unknownKeys(contentRecord, ["encoding", "text"], `${path}.content`);
      const text = requireString(context, contentRecord.text, `${path}.content.text`);
      if (text !== undefined) content = { encoding, text };
    } else if (encoding === "base64") {
      context.unknownKeys(contentRecord, ["encoding", "data"], `${path}.content`);
      const data = requireString(context, contentRecord.data, `${path}.content.data`);
      if (kind !== undefined && kind !== "asset") {
        context.error("invalid-value", `${path}.content.encoding`, `base64 content is only allowed for kind "asset" (got "${kind}")`);
      } else if (data !== undefined) {
        const decoded = Buffer.from(data, "base64");
        if (decoded.toString("base64").replace(/=+$/, "") !== data.replace(/=+$/, "")) {
          context.error("invalid-value", `${path}.content.data`, "expected canonical base64 data");
        } else {
          content = { encoding, data };
        }
      }
    }
  }

  if (content !== undefined) {
    const bytes = skillSupportContentBytesV1(content);
    if (bytes.byteLength > SKILL_PACKAGE_MAX_SUPPORT_BYTES) {
      context.error(
        "limit-exceeded",
        `${path}.content`,
        `support content exceeds ${SKILL_PACKAGE_MAX_SUPPORT_BYTES} decoded bytes (got ${bytes.byteLength})`
      );
    }
  }

  const declaredDigest = record.digest === undefined ? undefined : requireDigest(context, record.digest, `${path}.digest`);
  let digest = declaredDigest;
  if (record.digest === undefined) {
    if (context.mode === "legacy-migration" && content !== undefined) {
      digest = skillSupportDigestV1(content);
      context.warn("legacy-default-applied", `${path}.digest`, "missing digest recomputed from decoded content bytes");
    } else {
      context.error("missing-field", `${path}.digest`, "required string is missing");
    }
  } else if (declaredDigest !== undefined && content !== undefined) {
    const computed = skillSupportDigestV1(content);
    if (computed !== declaredDigest) {
      context.error(
        "digest-mismatch",
        `${path}.digest`,
        `declared ${declaredDigest} but decoded content bytes hash to ${computed}`
      );
      digest = undefined;
    }
  }

  if (
    resourcePath === undefined ||
    kind === undefined ||
    purpose === undefined ||
    mediaType === undefined ||
    content === undefined ||
    digest === undefined
  ) {
    return undefined;
  }
  return { path: resourcePath, kind, purpose, mediaType, content, digest };
}

function decodeIdentity(context: DecodeContext, value: unknown, path: string): SkillPackageIdentityV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["slug", "displayName", "semanticVersion"], path);
  const slug = requireString(context, record.slug, `${path}.slug`);
  if (slug !== undefined) {
    if (slug.length > SKILL_PACKAGE_MAX_SLUG_LENGTH) {
      context.error("limit-exceeded", `${path}.slug`, `slug exceeds ${SKILL_PACKAGE_MAX_SLUG_LENGTH} characters`);
    } else if (!SKILL_PACKAGE_SLUG_PATTERN.test(slug) || slugifySkillName(slug) !== slug) {
      context.error("invalid-value", `${path}.slug`, "expected an already-normalized lowercase kebab-case slug");
    }
  }
  const displayName = requireString(context, record.displayName, `${path}.displayName`);

  let semanticVersion: string | undefined;
  if (record.semanticVersion === undefined && context.mode === "legacy-migration") {
    semanticVersion = "0.1.0";
    context.warn("legacy-default-applied", `${path}.semanticVersion`, "missing semantic version defaulted to 0.1.0");
  } else if (typeof record.semanticVersion === "number" && context.mode === "legacy-migration") {
    if (Number.isInteger(record.semanticVersion) && record.semanticVersion >= 0) {
      semanticVersion = `0.0.${record.semanticVersion}`;
      context.warn(
        "legacy-default-applied",
        `${path}.semanticVersion`,
        `legacy numeric revision ${record.semanticVersion} mapped to ${semanticVersion}`
      );
    } else {
      context.error("invalid-value", `${path}.semanticVersion`, "legacy numeric revision must be a non-negative integer");
    }
  } else {
    semanticVersion = requireSemver(context, record.semanticVersion, `${path}.semanticVersion`);
  }

  if (slug === undefined || displayName === undefined || semanticVersion === undefined) return undefined;
  return { slug, displayName, semanticVersion };
}

function decodeCatalog(context: DecodeContext, value: unknown, path: string): SkillPackageCatalogV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["description", "tags", "category", "related"], path);
  const description = requireString(context, record.description, `${path}.description`);
  const tags = requireStringArray(context, record.tags, `${path}.tags`);
  const related = requireStringArray(context, record.related, `${path}.related`);
  const category = optionalString(context, record.category, `${path}.category`);
  if (record.category !== undefined && category === undefined) return undefined;
  if (description === undefined || tags === undefined || related === undefined) return undefined;
  return { description, tags, ...(category ? { category } : {}), related };
}

function decodeVerification(context: DecodeContext, value: unknown, path: string): SkillVerificationContractV1 | undefined {
  if (value === undefined && context.mode === "legacy-migration") {
    context.warn("legacy-default-applied", path, "missing verification contract defaulted to {mode:none, checks:[]}");
    return { mode: "none", checks: [] };
  }
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["mode", "checks"], path);
  const mode = requireEnum(context, record.mode, `${path}.mode`, ["none", "all", "any"] as const);
  const rawChecks = requireArrayOrDefault(context, record.checks, `${path}.checks`);
  if (rawChecks === undefined || mode === undefined) return undefined;
  const checks: SkillVerificationCheckV1[] = [];
  let ok = true;
  rawChecks.forEach((entry, index) => {
    const check = decodeCheck(context, entry, `${path}.checks[${index}]`);
    if (check === undefined) ok = false;
    else checks.push(check);
  });
  if (mode === "none" && rawChecks.length > 0) {
    context.error("invalid-value", `${path}.checks`, "verification mode none requires an empty checks array");
    ok = false;
  }
  if (mode !== "none" && rawChecks.length === 0) {
    context.error("invalid-value", `${path}.checks`, `verification mode ${mode} requires at least one check`);
    ok = false;
  }
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.id)) {
      context.error("duplicate-id", `${path}.checks`, `duplicate check id "${check.id}"`);
      ok = false;
    }
    seen.add(check.id);
  }
  return ok ? { mode, checks } : undefined;
}

function decodeActivation(context: DecodeContext, value: unknown, path: string): SkillActivationContractV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["positive", "exclusions", "invocation", "requirements", "declaredRiskClass", "verification"], path);

  const rawPositive = requireArray(context, record.positive, `${path}.positive`);
  const rawExclusions = requireArrayOrDefault(context, record.exclusions, `${path}.exclusions`);
  const rawRequirements = requireArrayOrDefault(context, record.requirements, `${path}.requirements`);
  if (record.requirements === undefined && context.mode === "legacy-migration") {
    context.warn(
      "legacy-default-applied",
      `${path}.requirements`,
      "empty legacy requirements are not proof that no capabilities are needed (requirements-unverified)"
    );
  }

  let invocation: SkillActivationContractV1["invocation"] | undefined;
  if (record.invocation === undefined && context.mode === "legacy-migration") {
    invocation = "implicit-or-explicit";
    context.warn("legacy-default-applied", `${path}.invocation`, "missing invocation defaulted to implicit-or-explicit");
  } else {
    invocation = requireEnum(context, record.invocation, `${path}.invocation`, [
      "implicit-or-explicit",
      "explicit-only"
    ] as const);
  }

  let declaredRiskClass: RiskLevel | undefined;
  if (record.declaredRiskClass === undefined && context.mode === "legacy-migration") {
    declaredRiskClass = "write";
    context.warn("legacy-default-applied", `${path}.declaredRiskClass`, "missing declared risk defaulted to write (legacy-default-risk)");
  } else {
    declaredRiskClass = requireEnum(context, record.declaredRiskClass, `${path}.declaredRiskClass`, RISK_LEVELS);
  }

  const verification = decodeVerification(context, record.verification, `${path}.verification`);

  let ok = true;
  const positive: SkillActivationPredicateV1[] = [];
  const exclusions: SkillActivationPredicateV1[] = [];
  (rawPositive ?? []).forEach((entry, index) => {
    const predicate = decodePredicate(context, entry, `${path}.positive[${index}]`, "positive");
    if (predicate === undefined) ok = false;
    else positive.push(predicate);
  });
  (rawExclusions ?? []).forEach((entry, index) => {
    const predicate = decodePredicate(context, entry, `${path}.exclusions[${index}]`, "exclusions");
    if (predicate === undefined) ok = false;
    else exclusions.push(predicate);
  });

  const seenPredicateIds = new Set<string>();
  for (const predicate of [...positive, ...exclusions]) {
    if (seenPredicateIds.has(predicate.id)) {
      context.error("duplicate-id", path, `duplicate activation predicate id "${predicate.id}"`);
      ok = false;
    }
    seenPredicateIds.add(predicate.id);
  }

  const requirements: SkillRequirementClauseV1[] = [];
  (rawRequirements ?? []).forEach((entry, index) => {
    const clause = decodeClause(context, entry, `${path}.requirements[${index}]`);
    if (clause === undefined) ok = false;
    else requirements.push(clause);
  });
  const seenClauseIds = new Set<string>();
  for (const clause of requirements) {
    if (seenClauseIds.has(clause.id)) {
      context.error("duplicate-id", `${path}.requirements`, `duplicate requirement clause id "${clause.id}"`);
      ok = false;
    }
    seenClauseIds.add(clause.id);
  }

  if (rawPositive !== undefined && rawPositive.length === 0 && invocation !== "explicit-only") {
    context.error(
      "invalid-value",
      `${path}.positive`,
      "an empty positive activation set is only valid with invocation explicit-only"
    );
    ok = false;
  }

  if (
    !ok ||
    rawPositive === undefined ||
    rawExclusions === undefined ||
    rawRequirements === undefined ||
    invocation === undefined ||
    declaredRiskClass === undefined ||
    verification === undefined
  ) {
    return undefined;
  }
  return { positive, exclusions, invocation, requirements, declaredRiskClass, verification };
}

function decodeContent(context: DecodeContext, value: unknown, path: string): SkillPackageContentV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["procedure", "support"], path);

  const procedureRecord = requireRecord(context, record.procedure, `${path}.procedure`);
  let procedure: SkillProcedureV1 | undefined;
  if (procedureRecord !== undefined) {
    context.unknownKeys(procedureRecord, ["mediaType", "encoding", "text", "digest"], `${path}.procedure`);
    const mediaType = requireEnum(context, procedureRecord.mediaType, `${path}.procedure.mediaType`, ["text/markdown"] as const);
    const encoding = requireEnum(context, procedureRecord.encoding, `${path}.procedure.encoding`, ["utf-8"] as const);
    const text = requireString(context, procedureRecord.text, `${path}.procedure.text`);
    if (text !== undefined && text.length > SKILL_PACKAGE_MAX_PROCEDURE_CHARS) {
      context.error(
        "limit-exceeded",
        `${path}.procedure.text`,
        `procedure text exceeds ${SKILL_PACKAGE_MAX_PROCEDURE_CHARS} characters (got ${text.length})`
      );
    }
    let digest: Sha256Hex | undefined;
    if (procedureRecord.digest === undefined && context.mode === "legacy-migration" && text !== undefined) {
      digest = skillProcedureDigestV1(text);
      context.warn("legacy-default-applied", `${path}.procedure.digest`, "missing digest recomputed from exact body bytes");
    } else {
      digest = requireDigest(context, procedureRecord.digest, `${path}.procedure.digest`);
      if (digest !== undefined && text !== undefined) {
        const computed = skillProcedureDigestV1(text);
        if (computed !== digest) {
          context.error(
            "digest-mismatch",
            `${path}.procedure.digest`,
            `declared ${digest} but exact body bytes hash to ${computed}`
          );
          digest = undefined;
        }
      }
    }
    if (mediaType !== undefined && encoding !== undefined && text !== undefined && digest !== undefined) {
      procedure = { mediaType, encoding, text, digest };
    }
  }

  const rawSupport = requireArrayOrDefault(context, record.support, `${path}.support`);
  const support: SkillSupportResourceV1[] = [];
  let ok = true;
  (rawSupport ?? []).forEach((entry, index) => {
    const resource = decodeSupportResource(context, entry, `${path}.support[${index}]`);
    if (resource === undefined) ok = false;
    else support.push(resource);
  });
  const seenPaths = new Set<string>();
  for (const resource of support) {
    if (seenPaths.has(resource.path)) {
      context.error("duplicate-id", `${path}.support`, `duplicate support path "${resource.path}"`);
      ok = false;
    }
    seenPaths.add(resource.path);
  }

  if (!ok || procedure === undefined || rawSupport === undefined) return undefined;
  return { procedure, support };
}

function decodeArtifact(context: DecodeContext, value: unknown, path: string): SkillPackageArtifactV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["identity", "catalog", "activation", "content"], path);
  const identity = decodeIdentity(context, record.identity, `${path}.identity`);
  const catalog = decodeCatalog(context, record.catalog, `${path}.catalog`);
  const activation = decodeActivation(context, record.activation, `${path}.activation`);
  const content = decodeContent(context, record.content, `${path}.content`);
  if (identity === undefined || catalog === undefined || activation === undefined || content === undefined) return undefined;

  // A support-script check may only name a script resource carried by this package.
  const scriptPaths = new Set(content.support.filter((resource) => resource.kind === "script").map((resource) => resource.path));
  let ok = true;
  for (const check of activation.verification.checks) {
    if (check.kind !== "support-script") continue;
    if (!scriptPaths.has(check.path)) {
      context.error(
        "invalid-value",
        `${path}.activation.verification`,
        `support-script check "${check.id}" names ${check.path}, which is not an included script resource`
      );
      ok = false;
    }
  }
  if (!ok) return undefined;

  return { identity, catalog, activation, content };
}

function decodeBinding(context: DecodeContext, value: unknown, path: string): SkillPackageBindingV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["skillId", "workspaceId", "scope", "projectId"], path);
  const skillId = requireString(context, record.skillId, `${path}.skillId`);
  const workspaceId = requireString(context, record.workspaceId, `${path}.workspaceId`);
  const scope = requireEnum(context, record.scope, `${path}.scope`, RESOURCE_SCOPES);
  const projectId = optionalString(context, record.projectId, `${path}.projectId`);
  if (record.projectId !== undefined && projectId === undefined) return undefined;
  if (scope === "project" && projectId === undefined) {
    return context.error("scope-invariant", `${path}.projectId`, "project scope requires projectId");
  }
  if (scope === "global" && projectId !== undefined) {
    return context.error("scope-invariant", `${path}.projectId`, "global scope forbids projectId");
  }
  if (skillId === undefined || workspaceId === undefined || scope === undefined) return undefined;
  return { skillId, workspaceId, scope, ...(projectId ? { projectId } : {}) };
}

function decodeSource(context: DecodeContext, value: unknown, path: string): SkillPackageSourceV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  const kind = requireEnum(context, record.kind, `${path}.kind`, [
    "connected-agent",
    "filesystem-import",
    "git",
    "template-install",
    "legacy-migration"
  ] as const);
  if (kind === undefined) return undefined;
  const receiptIds = requireStringArray(context, record.receiptIds, `${path}.receiptIds`);
  if (receiptIds === undefined) return undefined;

  switch (kind) {
    case "connected-agent": {
      context.unknownKeys(record, ["kind", "actorId", "sessionId", "authoredAt", "receiptIds"], path);
      const actorId = requireString(context, record.actorId, `${path}.actorId`);
      const sessionId = optionalString(context, record.sessionId, `${path}.sessionId`);
      const authoredAt = requireTimestamp(context, record.authoredAt, `${path}.authoredAt`);
      if (actorId === undefined || authoredAt === undefined) return undefined;
      if (record.sessionId !== undefined && sessionId === undefined) return undefined;
      return { kind, actorId, ...(sessionId ? { sessionId } : {}), authoredAt, receiptIds };
    }
    case "filesystem-import": {
      context.unknownKeys(record, ["kind", "surface", "locator", "observedDigest", "importedAt", "receiptIds"], path);
      const surface = requireString(context, record.surface, `${path}.surface`);
      const locator = requireString(context, record.locator, `${path}.locator`);
      const observedDigest = requireDigest(context, record.observedDigest, `${path}.observedDigest`);
      const importedAt = requireTimestamp(context, record.importedAt, `${path}.importedAt`);
      if (surface === undefined || locator === undefined || observedDigest === undefined || importedAt === undefined) {
        return undefined;
      }
      return { kind, surface, locator, observedDigest, importedAt, receiptIds };
    }
    case "git": {
      context.unknownKeys(record, ["kind", "uri", "commit", "observedDigest", "receiptIds"], path);
      const uri = requireString(context, record.uri, `${path}.uri`);
      const commit = requireString(context, record.commit, `${path}.commit`);
      const observedDigest = requireDigest(context, record.observedDigest, `${path}.observedDigest`);
      if (uri === undefined || commit === undefined || observedDigest === undefined) return undefined;
      return { kind, uri, commit, observedDigest, receiptIds };
    }
    case "template-install": {
      context.unknownKeys(record, ["kind", "templateId", "templateVersion", "sourceArtifactDigest", "installedAt", "receiptIds"], path);
      const templateId = requireString(context, record.templateId, `${path}.templateId`);
      const templateVersion = requireString(context, record.templateVersion, `${path}.templateVersion`);
      const sourceArtifactDigest = requireDigest(context, record.sourceArtifactDigest, `${path}.sourceArtifactDigest`);
      const installedAt = requireTimestamp(context, record.installedAt, `${path}.installedAt`);
      if (
        templateId === undefined ||
        templateVersion === undefined ||
        sourceArtifactDigest === undefined ||
        installedAt === undefined
      ) {
        return undefined;
      }
      return { kind, templateId, templateVersion, sourceArtifactDigest, installedAt, receiptIds };
    }
    case "legacy-migration": {
      context.unknownKeys(record, ["kind", "candidateId", "migratedAt", "receiptIds"], path);
      const candidateId = requireString(context, record.candidateId, `${path}.candidateId`);
      const migratedAt = requireTimestamp(context, record.migratedAt, `${path}.migratedAt`);
      if (candidateId === undefined || migratedAt === undefined) return undefined;
      return { kind, candidateId, migratedAt, receiptIds };
    }
    default:
      return undefined;
  }
}

function decodeAttestation(context: DecodeContext, value: unknown, path: string): SkillPackageAttestationV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  const kind = requireEnum(context, record.kind, `${path}.kind`, ["validation", "trust-scan"] as const);
  if (kind === undefined) return undefined;
  const subjectDigest = requireDigest(context, record.subjectDigest, `${path}.subjectDigest`);
  const findingCodes = requireStringArray(context, record.findingCodes, `${path}.findingCodes`);
  const issuedAt = requireTimestamp(context, record.issuedAt, `${path}.issuedAt`);
  const receiptIds = requireStringArray(context, record.receiptIds, `${path}.receiptIds`);
  if (subjectDigest === undefined || findingCodes === undefined || issuedAt === undefined || receiptIds === undefined) {
    return undefined;
  }

  if (kind === "validation") {
    context.unknownKeys(record, ["kind", "subjectDigest", "validatorVersion", "valid", "findingCodes", "issuedAt", "receiptIds"], path);
    const validatorVersion = requireString(context, record.validatorVersion, `${path}.validatorVersion`);
    const valid = requireBoolean(context, record.valid, `${path}.valid`);
    if (validatorVersion === undefined || valid === undefined) return undefined;
    return { kind, subjectDigest, validatorVersion, valid, findingCodes, issuedAt, receiptIds };
  }

  context.unknownKeys(record, ["kind", "subjectDigest", "scannerVersion", "verdict", "findingCodes", "issuedAt", "receiptIds"], path);
  const scannerVersion = requireString(context, record.scannerVersion, `${path}.scannerVersion`);
  const verdict = requireEnum(context, record.verdict, `${path}.verdict`, ["clean", "warn", "blocked"] as const);
  if (scannerVersion === undefined || verdict === undefined) return undefined;
  return { kind, subjectDigest, scannerVersion, verdict, findingCodes, issuedAt, receiptIds };
}

function decodeProvenance(context: DecodeContext, value: unknown, path: string): SkillPackageProvenanceV1 | undefined {
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["source", "attestations"], path);
  const source = decodeSource(context, record.source, `${path}.source`);
  const rawAttestations = requireArrayOrDefault(context, record.attestations, `${path}.attestations`);
  if (rawAttestations === undefined) return undefined;
  const attestations: SkillPackageAttestationV1[] = [];
  let ok = true;
  rawAttestations.forEach((entry, index) => {
    const attestation = decodeAttestation(context, entry, `${path}.attestations[${index}]`);
    if (attestation === undefined) ok = false;
    else attestations.push(attestation);
  });
  if (!ok || source === undefined) return undefined;
  return { source, attestations };
}

function decodeLineage(context: DecodeContext, value: unknown, path: string): SkillPackageLineageV1 | undefined {
  if (value === undefined && context.mode === "legacy-migration") {
    context.warn("legacy-default-applied", path, "missing lineage defaulted to {parents:[]}");
    return { parents: [] };
  }
  const record = requireRecord(context, value, path);
  if (record === undefined) return undefined;
  context.unknownKeys(record, ["parents"], path);
  const rawParents = requireArrayOrDefault(context, record.parents, `${path}.parents`);
  if (rawParents === undefined) return undefined;
  const parents: SkillPackageParentV1[] = [];
  let ok = true;
  rawParents.forEach((entry, index) => {
    const parentPath = `${path}.parents[${index}]`;
    const parentRecord = requireRecord(context, entry, parentPath);
    if (parentRecord === undefined) {
      ok = false;
      return;
    }
    context.unknownKeys(parentRecord, ["relation", "skillId", "packageId", "artifactDigest", "slug"], parentPath);
    const relation = requireEnum(context, parentRecord.relation, `${parentPath}.relation`, [
      "revision-of",
      "fork-of",
      "merged-from",
      "restored-from",
      "supersedes"
    ] as const);
    const skillId = optionalString(context, parentRecord.skillId, `${parentPath}.skillId`);
    const packageId = optionalString(context, parentRecord.packageId, `${parentPath}.packageId`);
    const artifactDigest =
      parentRecord.artifactDigest === undefined
        ? undefined
        : requireDigest(context, parentRecord.artifactDigest, `${parentPath}.artifactDigest`);
    const slug = optionalString(context, parentRecord.slug, `${parentPath}.slug`);
    if (relation === undefined) {
      ok = false;
      return;
    }
    if (skillId === undefined && packageId === undefined && artifactDigest === undefined && slug === undefined) {
      context.error("invalid-value", parentPath, "lineage parent requires at least one locator (skillId, packageId, artifactDigest, or slug)");
      ok = false;
      return;
    }
    parents.push({
      relation,
      ...(skillId ? { skillId } : {}),
      ...(packageId ? { packageId } : {}),
      ...(artifactDigest ? { artifactDigest } : {}),
      ...(slug ? { slug } : {})
    });
  });

  const seen = new Set<string>();
  for (const parent of parents) {
    const key = parentSortKey(parent);
    if (seen.has(key)) {
      context.error("duplicate-id", `${path}.parents`, `duplicate lineage reference for relation "${parent.relation}"`);
      ok = false;
    }
    seen.add(key);
  }
  return ok ? { parents } : undefined;
}

/**
 * Runs the existing Skill Forge validation envelope (kebab-case name, 100k body, secret
 * detection, support directories, 1 MiB support bytes) over the decoded artifact and maps its
 * errors into typed diagnostics.
 *
 * DELIBERATELY EXCLUDES the content contract (`contentContract: false`). `SKILL_PACKAGE_MAX_PROCEDURE_CHARS`
 * (100k) is the storage ceiling — the point past which a procedure is a transport hazard — and it
 * belongs here. The body budget does not: this is the DECODE path, and reading an already-published
 * package must not start failing because an authoring rule changed later. Enforcing it here would
 * be a backward-incompatible codec change with no version bump, and it would let a foreign package
 * be judged by a contract it was never authored against. The budget is applied at the authoring,
 * validation and import entry points instead (`hub skill-validate`, the forge draft seam,
 * `hub sync-skills`).
 */
function applyExistingValidationEnvelope(context: DecodeContext, artifact: SkillPackageArtifactV1, path: string): void {
  const result = validateSkillPackage({
    name: artifact.identity.slug,
    description: artifact.catalog.description,
    content: artifact.content.procedure.text,
    // The procedure text IS the body a future session loads; naming it explicitly keeps any
    // body-scoped check measuring the SKILL.md rather than whatever `content` grows into later.
    body: artifact.content.procedure.text,
    contentContract: false,
    // Base64 assets are never handed to the utf-8 text scanner; their decoded-byte
    // limit is enforced during support decoding.
    supportFiles: artifact.content.support
      .filter((resource) => resource.content.encoding === "utf-8")
      .map((resource) => ({
        path: resource.path,
        kind: resource.kind,
        purpose: resource.purpose,
        content: resource.content.encoding === "utf-8" ? resource.content.text : ""
      }))
  });
  for (const error of result.errors) {
    const code: SkillPackageDiagnosticCode = /secret|credential/i.test(error)
      ? "secret-detected"
      : /exceeds/i.test(error)
        ? "limit-exceeded"
        : "invalid-value";
    context.error(code, path, error);
  }
}

export function parseSkillPackageV1(
  input: unknown,
  options: { mode: SkillPackageParserMode }
): SkillPackageParseResultV1 {
  const context = new DecodeContext(options.mode);
  const record = requireRecord(context, input, "manifest");
  if (record === undefined) return { diagnostics: context.diagnostics };

  if (record.schema !== SKILL_PACKAGE_SCHEMA_V1) {
    context.error(
      "unsupported-schema",
      "manifest.schema",
      `expected ${SKILL_PACKAGE_SCHEMA_V1} but received ${JSON.stringify(record.schema)}`
    );
    return { diagnostics: context.diagnostics };
  }

  context.unknownKeys(record, ["schema", "binding", "artifactDigest", "artifact", "lineage", "provenance"], "manifest");
  const binding = decodeBinding(context, record.binding, "manifest.binding");
  const artifact = decodeArtifact(context, record.artifact, "manifest.artifact");
  const lineage = decodeLineage(context, record.lineage, "manifest.lineage");
  const provenance = decodeProvenance(context, record.provenance, "manifest.provenance");

  let artifactDigest: Sha256Hex | undefined;
  if (record.artifactDigest === undefined && context.mode === "legacy-migration" && artifact !== undefined) {
    artifactDigest = skillArtifactDigest(artifact);
    context.warn("legacy-default-applied", "manifest.artifactDigest", "missing artifact digest recomputed from the normalized artifact");
  } else {
    artifactDigest = requireDigest(context, record.artifactDigest, "manifest.artifactDigest");
    if (artifactDigest !== undefined && artifact !== undefined) {
      const computed = skillArtifactDigest(artifact);
      if (computed !== artifactDigest) {
        context.error(
          "digest-mismatch",
          "manifest.artifactDigest",
          `declared ${artifactDigest} but the normalized artifact hashes to ${computed}`
        );
        artifactDigest = undefined;
      }
    }
  }

  if (artifact !== undefined) applyExistingValidationEnvelope(context, artifact, "manifest.artifact");

  if (
    binding === undefined ||
    artifact === undefined ||
    lineage === undefined ||
    provenance === undefined ||
    artifactDigest === undefined ||
    context.failed
  ) {
    return { diagnostics: context.diagnostics };
  }

  return {
    package: normalizeSkillPackageManifestV1({
      schema: SKILL_PACKAGE_SCHEMA_V1,
      binding,
      artifactDigest,
      artifact,
      lineage,
      provenance
    }),
    diagnostics: context.diagnostics
  };
}

export function parseSkillPackageRecordV1(
  input: unknown,
  options: { mode: SkillPackageParserMode }
): SkillPackageRecordParseResultV1 {
  const context = new DecodeContext(options.mode);
  const row = requireRecord(context, input, "record");
  if (row === undefined) return { diagnostics: context.diagnostics };

  context.unknownKeys(
    row,
    [
      "id",
      "workspaceId",
      "scope",
      "projectId",
      "candidateId",
      "name",
      "version",
      "status",
      "origin",
      "sourceUri",
      "packageDigest",
      "sourceReceiptIds",
      "manifest",
      "createdAt"
    ],
    "record"
  );

  const id = requireString(context, row.id, "record.id");
  const workspaceId = requireString(context, row.workspaceId, "record.workspaceId");
  const scope = requireEnum(context, row.scope, "record.scope", RESOURCE_SCOPES);
  const projectId = optionalString(context, row.projectId, "record.projectId");
  const candidateId = requireString(context, row.candidateId, "record.candidateId");
  const name = requireString(context, row.name, "record.name");
  const version = requireString(context, row.version, "record.version");
  const status = requireEnum(context, row.status, "record.status", SKILL_STATUSES);
  const origin = requireEnum(context, row.origin, "record.origin", SKILL_ORIGINS);
  const sourceUri = requireString(context, row.sourceUri, "record.sourceUri");
  const sourceReceiptIds = requireStringArray(context, row.sourceReceiptIds, "record.sourceReceiptIds");
  const createdAt = requireTimestamp(context, row.createdAt, "record.createdAt");

  if (scope === "project" && projectId === undefined) {
    context.error("scope-invariant", "record.projectId", "project scope requires projectId");
  }
  if (scope === "global" && projectId !== undefined) {
    context.error("scope-invariant", "record.projectId", "global scope forbids projectId");
  }

  const manifestResult = parseSkillPackageV1(row.manifest, options);
  context.diagnostics.push(...manifestResult.diagnostics);
  const manifest = manifestResult.package;

  let packageDigest = requireDigest(context, row.packageDigest, "record.packageDigest");
  if (manifest !== undefined) {
    const computed = skillPackageDigest(manifest);
    if (packageDigest !== undefined && packageDigest !== computed) {
      context.error(
        "digest-mismatch",
        "record.packageDigest",
        `declared ${packageDigest} but the normalized manifest hashes to ${computed}`
      );
      packageDigest = undefined;
    }

    if (name !== undefined && name !== manifest.artifact.identity.slug) {
      context.error("row-mirror-mismatch", "record.name", `row name "${name}" does not mirror artifact slug "${manifest.artifact.identity.slug}"`);
    }
    if (version !== undefined && version !== manifest.artifact.identity.semanticVersion) {
      context.error(
        "row-mirror-mismatch",
        "record.version",
        `row version "${version}" does not mirror semantic version "${manifest.artifact.identity.semanticVersion}"`
      );
    }
    if (candidateId !== undefined && candidateId !== manifest.binding.skillId) {
      context.error(
        "row-mirror-mismatch",
        "record.candidateId",
        `row candidateId "${candidateId}" does not mirror binding skillId "${manifest.binding.skillId}"`
      );
    }
    if (workspaceId !== undefined && workspaceId !== manifest.binding.workspaceId) {
      context.error("row-mirror-mismatch", "record.workspaceId", "row workspaceId does not mirror binding workspaceId");
    }
    if (scope !== undefined && scope !== manifest.binding.scope) {
      context.error("row-mirror-mismatch", "record.scope", "row scope does not mirror binding scope");
    }
    if (projectId !== manifest.binding.projectId) {
      context.error("row-mirror-mismatch", "record.projectId", "row projectId does not mirror binding projectId");
    }
    if (id !== undefined && sourceUri !== undefined) {
      const canonical = skillPackageSourceUriV1(manifest.binding.skillId, id);
      if (sourceUri !== canonical) {
        context.error("row-mirror-mismatch", "record.sourceUri", `expected canonical source URI ${canonical}`);
      }
    }
    if (origin !== undefined) {
      const family = SKILL_PACKAGE_ORIGIN_SOURCE_FAMILIES[manifest.provenance.source.kind];
      if (!family.includes(origin)) {
        context.error(
          "row-mirror-mismatch",
          "record.origin",
          `origin "${origin}" is not a valid family for provenance source kind "${manifest.provenance.source.kind}" (expected one of ${family.join(", ")})`
        );
      }
    }
  }

  if (
    id === undefined ||
    workspaceId === undefined ||
    scope === undefined ||
    candidateId === undefined ||
    name === undefined ||
    version === undefined ||
    status === undefined ||
    origin === undefined ||
    sourceUri === undefined ||
    packageDigest === undefined ||
    sourceReceiptIds === undefined ||
    createdAt === undefined ||
    manifest === undefined ||
    context.failed
  ) {
    return { diagnostics: context.diagnostics };
  }

  return {
    record: normalizeSkillPackageRecordV1({
      id,
      workspaceId,
      scope,
      ...(projectId ? { projectId } : {}),
      candidateId,
      name,
      version,
      status,
      origin,
      sourceUri,
      packageDigest,
      sourceReceiptIds,
      manifest,
      createdAt
    }),
    diagnostics: context.diagnostics
  };
}

/** Fail-loud strict decode: throws `SkillPackageCodecError` on any error diagnostic. */
export function decodeSkillPackageManifestV1(input: unknown): SkillPackageManifestV1 {
  const result = parseSkillPackageV1(input, { mode: "strict" });
  if (result.package === undefined) throw new SkillPackageCodecError("skill package manifest", result.diagnostics);
  return result.package;
}

/** Fail-loud strict decode of a full scoped release row. */
export function decodeSkillPackageRecordV1(input: unknown): SkillPackageRecordV1 {
  const result = parseSkillPackageRecordV1(input, { mode: "strict" });
  if (result.record === undefined) throw new SkillPackageCodecError("skill package record", result.diagnostics);
  return result.record;
}
