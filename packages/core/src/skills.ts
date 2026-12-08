import { createHash, randomUUID } from "node:crypto";
import type {
  HubPackageManifest,
  HubDataset,
  ResourceScope,
  ResourceVersionRecord,
  SkillCandidate,
  SkillExport,
  SkillOrigin,
  SkillStatus,
  UUID
} from "./types.js";
import { sha256 } from "./receipt.js";
import { isAudienceReadable, resolveResourceViewer } from "./sharing/visibility.js";

export interface SkillCandidateInput {
  id?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  sessionId?: UUID;
  name: string;
  description: string;
  triggerReason: string;
  canonicalKey?: string;
  sourceReceiptIds?: UUID[];
  evidence?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  status?: SkillStatus;
  origin?: SkillOrigin;
  draftManifest?: Record<string, unknown>;
  draftContent?: string;
  embedding?: number[];
  embeddingMetadata?: SkillCandidate["embeddingMetadata"];
  duplicateOf?: UUID;
  modelProvider?: SkillCandidate["modelProvider"];
  modelName?: string;
  draftPromptHash?: string;
  validationResult?: SkillCandidate["validationResult"];
}

export function createSkillCandidate(input: SkillCandidateInput): SkillCandidate {
  const now = new Date().toISOString();
  const scope: ResourceScope = input.projectId ? "project" : "global";

  return {
    id: input.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    sessionId: input.sessionId,
    actorId: input.actorId,
    name: input.name,
    description: input.description,
    triggerReason: input.triggerReason,
    canonicalKey: input.canonicalKey ?? `${input.workspaceId}:${input.projectId ?? "global"}:${slugifySkillName(input.name)}`,
    status: input.status ?? "candidate",
    origin: input.origin ?? "agent",
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    evidence: input.evidence ?? {},
    metadata: input.metadata,
    draftManifest: input.draftManifest,
    draftContent: input.draftContent,
    embedding: input.embedding,
    embeddingMetadata: input.embeddingMetadata,
    duplicateOf: input.duplicateOf,
    modelProvider: input.modelProvider,
    modelName: input.modelName,
    draftPromptHash: input.draftPromptHash,
    validationResult: input.validationResult,
    createdAt: now,
    updatedAt: now
  };
}

export interface SkillReadRecord {
  id: UUID;
  name: string;
  slug: string;
  description: string;
  triggerReason: string;
  scope: ResourceScope;
  status: SkillStatus;
  body: string;
  bodySize: number;
  version: string;
  provenance: string;
  contentHash: string;
  sourceOfTruth: "hub-store" | "local-file";
  sourcePath?: string;
  drift?: boolean;
  lineage?: unknown;
  useCount: number;
  lastUsedAt?: string;
}

export interface SkillListSummary {
  id: UUID;
  name: string;
  slug: string;
  description: string;
  version: string;
  provenance: string;
  sourceOfTruth: SkillReadRecord["sourceOfTruth"];
  sourcePath?: string;
  scope: ResourceScope;
  status: SkillStatus;
  bodySize: number | null;
  useCount: number;
  lastUsedAt?: string;
  drift?: boolean;
}

/**
 * Read surfaces must prefer a current lifecycle record over its retained history.
 * Active remains the strongest current state; deprecated/archived rows are audit
 * history and must never shadow any readable live candidate for the same skill.
 */
export function skillStatusReadRank(status: SkillStatus): number {
  if (status === "active") return 0;
  if (status === "deprecated" || status === "archived") return 2;
  return 1;
}

export interface SkillReadInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skillId: UUID;
}

type SkillRecordDataset = {
    skills: SkillCandidate[];
    skillUsage?: Array<{ skillId: UUID; useCount?: number; lastUsedAt?: string }>;
};

export interface SkillListInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  scope?: ResourceScope;
  query?: string;
}

function skillInScope(skill: SkillCandidate, workspaceId: UUID, projectId?: UUID): boolean {
  if (skill.workspaceId !== workspaceId) return false;
  if (skill.scope === "global") return true;
  return Boolean(projectId && skill.projectId === projectId);
}

function usageFor(input: SkillRecordDataset, skillId: UUID): { useCount: number; lastUsedAt?: string } {
  const usage = input.skillUsage?.find((record) => record.skillId === skillId);
  return { useCount: usage?.useCount ?? 0, lastUsedAt: usage?.lastUsedAt };
}

export function skillCandidateVersion(candidate: Pick<SkillCandidate, "draftManifest">): string {
  return manifestVersion(candidate as SkillCandidate);
}

export function oneLineSkillDescription(value: string): string {
  return value.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

export function skillReadRecordFromCandidate(
  input: SkillRecordDataset,
  skill: SkillCandidate,
  options: { body?: string; sourceOfTruth?: SkillReadRecord["sourceOfTruth"]; sourcePath?: string } = {}
): SkillReadRecord {
  const usage = usageFor(input, skill.id);
  const body = options.body ?? renderSkillMarkdown(skill);
  const sourceOfTruth = options.sourceOfTruth ?? "hub-store";
  return {
    id: skill.id,
    name: skill.name,
    slug: slugifySkillName(skill.name),
    description: skill.description,
    triggerReason: skill.triggerReason,
    scope: skill.scope,
    status: skill.status,
    body,
    bodySize: Buffer.byteLength(body, "utf8"),
    version: skillCandidateVersion(skill),
    provenance: `${skill.origin}:${sourceOfTruth}`,
    contentHash: sha256(body),
    sourceOfTruth,
    ...(options.sourcePath ? { sourcePath: options.sourcePath } : {}),
    lineage: skill.draftManifest?.lineage,
    useCount: usage.useCount,
    lastUsedAt: usage.lastUsedAt
  };
}

/** Where a skill status sits relative to publication, for SEC-05A. */
export type SkillPublicationStatusClass = "retired" | "pre-publication" | "published";

/**
 * The ONE SEC-05A status classification (S3-F1), as a TOTAL map rather than a ladder.
 *
 * This list was written out twice — here and in the closeout ledger reader — with two different
 * ownership checks hanging off it, so the two surfaces could drift on which statuses are even
 * subject to the rule while each looked locally correct. The ownership check stays per-reader
 * (they hold different signals); the classification does not.
 *
 * `satisfies Record<SkillStatus, …>` is the load-bearing part. Both earlier copies ended in a
 * trailing `return "published"`, so a status added to the enum — or arriving off a live row written
 * by newer code — was PUBLISHED by default: the body served to any seat in scope and the slug named
 * in the closeout. A new enum member is now a compile error here, and an unrecognised string yields
 * `undefined`, which is neither `retired` nor `published` and therefore drops every reader through
 * to its ownership check. Fail closed, both ways.
 */
export const SKILL_PUBLICATION_STATUS_CLASSES = {
  candidate: "pre-publication",
  draft: "pre-publication",
  testing: "pre-publication",
  approved: "published",
  active: "published",
  deprecated: "retired",
  archived: "retired"
} as const satisfies Record<SkillStatus, SkillPublicationStatusClass>;

/**
 * `undefined` means "a status this classification does not know". Every caller must treat that as
 * neither retired nor published and fall through to its own ownership check — never as publication.
 */
export function classifySkillPublicationStatus(
  status: SkillCandidate["status"]
): SkillPublicationStatusClass | undefined {
  return SKILL_PUBLICATION_STATUS_CLASSES[status];
}

/**
 * SEC-05A pre-publication quarantine shared by every passive skill surface.
 *
 * Audience markings answer who may review a resource. They do not make an unpublished
 * candidate safe to advertise or load: candidate/draft/testing skills are visible only to
 * agents owned by the same user as the authoring actor. Unattributed candidates fail closed,
 * while deprecated/archived skills never re-enter an actor-facing skill surface.
 */
export function isSkillPrePublicationReadable(input: {
  dataset: Pick<HubDataset, "actors">;
  workspaceId: UUID;
  viewerOwnerId?: UUID;
  skill: Pick<SkillCandidate, "actorId" | "status">;
}): boolean {
  const statusClass = classifySkillPublicationStatus(input.skill.status);
  if (statusClass === "retired") return false;
  if (statusClass === "published") return true;
  if (!input.viewerOwnerId || !input.skill.actorId) return false;
  const candidateActor = input.dataset.actors.find((actor) =>
    actor.workspaceId === input.workspaceId && actor.id === input.skill.actorId
  );
  return candidateActor?.ownerId === input.viewerOwnerId;
}

export function isSkillReadableToActor(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skill: SkillCandidate;
}): boolean {
  const viewer = resolveResourceViewer(input.dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return isAudienceReadable({
    dataset: input.dataset,
    viewer,
    resource: input.skill,
    resourceKind: "skill"
  });
}

/** Shared audience + SEC-05A composition for every actor-facing skill surface. */
function isSkillVisibleToActor(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skill: SkillCandidate;
}): boolean {
  if (!isSkillReadableToActor(input)) return false;
  const viewer = resolveResourceViewer(input.dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return isSkillPrePublicationReadable({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    viewerOwnerId: viewer.ownerId,
    skill: input.skill
  });
}

/** Composed audience + SEC-05A predicate for explicit body loads and read surfaces. */
export function isSkillLoadableByActor(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skill: SkillCandidate;
}): boolean {
  return isSkillVisibleToActor(input);
}

/** Composed audience + SEC-05A predicate for passive hints, shortlists, and frames. */
export function isSkillHintPublishableToActor(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skill: SkillCandidate;
}): boolean {
  return isSkillVisibleToActor(input);
}

export function summarizeSkillReadRecord(skill: SkillReadRecord): SkillListSummary {
  return {
    id: skill.id,
    name: skill.name,
    slug: skill.slug,
    description: oneLineSkillDescription(skill.description),
    version: skill.version,
    provenance: skill.provenance,
    sourceOfTruth: skill.sourceOfTruth,
    ...(skill.sourcePath ? { sourcePath: skill.sourcePath } : {}),
    scope: skill.scope,
    status: skill.status,
    bodySize: skill.bodySize,
    useCount: skill.useCount,
    ...(skill.lastUsedAt ? { lastUsedAt: skill.lastUsedAt } : {}),
    ...(skill.drift !== undefined ? { drift: skill.drift } : {})
  };
}

export function skillListSummaryFromCandidate(
  skill: SkillCandidate,
  options: { bodySize?: number | null; useCount?: number; lastUsedAt?: string } = {}
): SkillListSummary {
  return {
    id: skill.id,
    name: skill.name,
    slug: slugifySkillName(skill.name),
    description: oneLineSkillDescription(skill.description),
    version: skillCandidateVersion(skill),
    provenance: `${skill.origin}:hub-store`,
    sourceOfTruth: "hub-store",
    scope: skill.scope,
    status: skill.status,
    bodySize: options.bodySize ?? null,
    useCount: options.useCount ?? 0,
    ...(options.lastUsedAt ? { lastUsedAt: options.lastUsedAt } : {})
  };
}

export function getSkill(input: SkillReadInput): SkillReadRecord | undefined {
  const skill = input.dataset.skills.find(
    (item) =>
      item.id === input.skillId &&
      skillInScope(item, input.workspaceId, input.projectId) &&
      isSkillLoadableByActor({ ...input, skill: item })
  );
  return skill ? skillReadRecordFromCandidate(input.dataset, skill) : undefined;
}

export function listSkills(input: SkillListInput): SkillReadRecord[] {
  const query = input.query?.trim().toLowerCase();
  return input.dataset.skills
    .filter((skill) => skillInScope(skill, input.workspaceId, input.projectId))
    .filter((skill) => isSkillLoadableByActor({ ...input, skill }))
    .filter((skill) => !input.scope || skill.scope === input.scope)
    .filter((skill) => {
      if (!query) return true;
      return [skill.name, skill.description, skill.triggerReason, skill.draftContent]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(query);
    })
    .map((skill) => skillReadRecordFromCandidate(input.dataset, skill))
    .sort((left, right) => {
      const lifecycleRank = skillStatusReadRank(left.status) - skillStatusReadRank(right.status);
      if (lifecycleRank !== 0) return lifecycleRank;
      if (right.useCount !== left.useCount) return right.useCount - left.useCount;
      return left.name.localeCompare(right.name);
    });
}

export function listSkillSummaries(input: SkillListInput): SkillListSummary[] {
  return listSkills(input).map(summarizeSkillReadRecord);
}

/**
 * Kebab-case a human-readable skill name into a directory-safe slug. Same
 * transform used for the manifest `name`, the discovered `.agents/skills/<slug>`
 * install path, and the cross-actor shared path (P1.R6) — kept in one place so
 * the manifest URI and the on-disk directory can never drift apart.
 */
export function slugifySkillName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return slug || "agent-skill";
}

// FORGE-NOISE-0925. Hook observations summarize themselves as `<Event> · task <prompt> · tool <tool>`,
// so a name slugged from one starts with the event and carries the tool name or pasted prompt text.
// `stop` is also an English word, so only the exact event and its summary shapes count for it.
const HOOK_EVENT_SLUG = /^(?:pretooluse|posttooluse|posttoolusefailure|userpromptsubmit|precompact|sessionstart|sessionend|subagentstart|subagentstop)(?:-|$)/;
const STOP_EVENT_SLUG = /^stop(?:$|-(?:task|tool|session-tools)(?:-|$))/;
const HARNESS_TEXT_SLUG = /(?:^|-)(?:task-notification|tool-use-id|system-reminder)(?:-|$)|^you-are-/;
// The pre-2026-06-12 hook summary templates ("Session stopped for untitled task", …) and the
// misled/stale rating correction summary ("Skill rated misled for <slug>", skill-forge/usage.ts).
const LEGACY_HOOK_TEMPLATE_SLUG = /^(?:session-stopped|prompt-submitted|tool-result-recorded|session-compacted)-for-|^skill-rated-(?:misled|stale)-for-/;
const TASK_REFERENCE_SLUG = /(?:^|-)(?:pr|issue)-\d+(?:-|$)/;
const BARE_TOOL_SLUGS = new Set([
  "bash", "edit", "multiedit", "write", "read", "glob", "grep", "webfetch", "websearch", "todowrite",
  "notebookedit", "skill", "task", "taskstop", "apply-patch", "exec-command", "shell"
]);

/**
 * A run, task or commit id: a long token mixing letters and digits, or a long run of digits.
 * A heuristic: a word with a short number on one end (`python311`, `1password`) is kept as a word,
 * so a hex id of that shape (`fbbaecec6528`, about 1 in 3,500 fingerprints) passes. The Forge's own
 * fingerprint fallback names are therefore refused by construction (`forgeClusterProposalName`),
 * never by this test.
 */
function isIdentifierToken(token: string): boolean {
  if (/^\d{6,}$/.test(token)) return true;
  if (token.length < 8 || !/\d/.test(token) || !/[a-z]/.test(token)) return false;
  return !/^[a-z]{3,}\d{1,4}$/.test(token) && !/^\d{1,4}[a-z]{3,}$/.test(token);
}

/**
 * True when `value` has a shape the Skill Forge naming rules forbid for a NEW skill: a hook event
 * summary, harness or pasted prompt text, a bare tool name, or a task/run/PR identifier. Judged on
 * the raw value (for `mcp__server__tool` ids) and on the slug {@link slugifySkillName} would install.
 *
 * Only for names the Forge would MINT (review F1). A saved skill may legitimately be named
 * `precompact-handoff` or `secp256k1-signing`, so a row or cluster that targets an existing skill
 * is never judged by its real name.
 */
export function isNoiseSkillCandidateName(value: string): boolean {
  if (!/[a-z0-9]/i.test(value)) return true;
  if (/^\s*mcp__/i.test(value)) return true;
  const slug = slugifySkillName(value);
  if (BARE_TOOL_SLUGS.has(slug)) return true;
  if (HOOK_EVENT_SLUG.test(slug) || STOP_EVENT_SLUG.test(slug)) return true;
  if (HARNESS_TEXT_SLUG.test(slug) || TASK_REFERENCE_SLUG.test(slug) || LEGACY_HOOK_TEMPLATE_SLUG.test(slug)) return true;
  return slug.split("-").some(isIdentifierToken);
}

/**
 * The name a Forge cluster proposes for a NEW skill (`metadata.candidateName`, else
 * `metadata.candidateSlug`), or undefined when it has none or the name fails
 * {@link isNoiseSkillCandidateName}. A cluster without one cannot propose a skill: there is no
 * fingerprint fallback, so a nameless cluster is refused by construction, not by name shape.
 * The gardener inbox projection and the coach share this; the cross-actor emitter checks the
 * `candidateSlug` its shared path is built from.
 */
export function forgeClusterProposalName(cluster: { metadata?: Record<string, unknown> }): string | undefined {
  const value = cluster.metadata?.candidateName ?? cluster.metadata?.candidateSlug;
  if (typeof value !== "string" || !value.trim()) return undefined;
  return isNoiseSkillCandidateName(value) ? undefined : value.trim();
}

export function formatSkillCandidateLabel(candidate: Pick<SkillCandidate, "id" | "name">): string {
  return `${candidate.name} (${candidate.id})`;
}

function recordField(record: Record<string, unknown> | undefined, key: string): unknown {
  return record?.[key];
}

function semver(value: unknown): string | undefined {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value) ? value : undefined;
}

function manifestVersion(candidate: SkillCandidate): string {
  return semver(recordField(candidate.draftManifest, "version")) ??
    semver(recordField(recordField(candidate.draftManifest, "semver") as Record<string, unknown> | undefined, "version")) ??
    "0.1.0";
}

function manifestVersionValue(candidate: SkillCandidate): HubPackageManifest["version"] {
  const rawVersion = recordField(candidate.draftManifest, "version");
  return typeof rawVersion === "number" && Number.isFinite(rawVersion) ? rawVersion : manifestVersion(candidate);
}

function manifestStringList(candidate: SkillCandidate, key: string): string[] | undefined {
  const value = recordField(candidate.draftManifest, key);
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const strings = values
    .map((item) => typeof item === "string" || typeof item === "number" ? String(item).trim() : "")
    .filter((item) => item.length > 0);
  return strings.length > 0 ? strings : undefined;
}

function manifestScalar(candidate: SkillCandidate, key: string): string | number | undefined {
  const value = recordField(candidate.draftManifest, key);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function manifestLineage(candidate: SkillCandidate): HubPackageManifest["lineage"] | undefined {
  const lineage = recordField(candidate.draftManifest, "lineage");
  if (!lineage || typeof lineage !== "object" || Array.isArray(lineage)) return undefined;
  return lineage as HubPackageManifest["lineage"];
}

export function createSkillManifest(candidate: SkillCandidate): HubPackageManifest {
  const slug = slugifySkillName(candidate.name);
  const manifest: HubPackageManifest = {
    name: slug,
    version: manifestVersionValue(candidate),
    description: candidate.description,
    scope: candidate.scope,
    workspaceId: candidate.workspaceId,
    projectId: candidate.projectId,
    source: {
      type: "local",
      // P1.R1: the manifest URI points at the agent-discovered path
      // (`.agents/skills/<slug>`), not the legacy un-discovered
      // `.agent-hub/skills/<id>` that no surface ever loads.
      uri: `.agents/skills/${slug}`
    },
    compatibility: ["codex", "claude-code", "hermes", "flowly", "openclaw", "mcp"],
    requiredSecrets: [],
    requiredTools: [],
    riskLevel: "write",
    status: candidate.status,
    origin: candidate.origin,
    sourceReceiptIds: candidate.sourceReceiptIds,
    license: "private",
    lineage: manifestLineage(candidate)
  };
  const triggers = manifestStringList(candidate, "triggers");
  const tags = manifestStringList(candidate, "tags");
  const relatedSkills = manifestStringList(candidate, "relatedSkills") ?? manifestStringList(candidate, "related_skills");
  const category = manifestScalar(candidate, "category");
  if (triggers) manifest.triggers = triggers;
  if (tags) manifest.tags = tags;
  if (relatedSkills) manifest.relatedSkills = relatedSkills;
  if (typeof category === "string") manifest.category = category;
  return manifest;
}

export function renderSkillMarkdown(candidate: SkillCandidate): string {
  if (candidate.draftContent) return candidate.draftContent;

  const receipts = candidate.sourceReceiptIds.length > 0 ? candidate.sourceReceiptIds.map((id) => `- ${id}`).join("\n") : "- none yet";
  const frontmatterLines: string[] = [];
  const manifest = createSkillManifest(candidate);
  const pushScalar = (key: string, value: string | number | undefined) => {
    if (value === undefined) return;
    frontmatterLines.push(`${key}: ${JSON.stringify(value)}`);
  };
  const pushList = (key: string, values: string[] | undefined) => {
    if (!values?.length) return;
    frontmatterLines.push(`${key}: [${values.map((value) => JSON.stringify(value)).join(", ")}]`);
  };
  pushScalar("version", manifest.version === "0.1.0" ? undefined : manifest.version);
  pushList("triggers", manifest.triggers);
  pushList("tags", manifest.tags);
  pushList("related_skills", manifest.relatedSkills);
  pushScalar("category", manifest.category);
  const frontmatter = frontmatterLines.length > 0
    ? `---\n${[
        `name: ${JSON.stringify(manifest.name)}`,
        `description: ${JSON.stringify(manifest.description)}`,
        ...frontmatterLines
      ].join("\n")}\n---\n\n`
    : "";

  return `${frontmatter}# ${candidate.name}

## Trigger

${candidate.triggerReason}

## Purpose

${candidate.description}

## Procedure

1. Request a fresh Serai context bundle for the workspace and project.
2. Inspect active memories, facts, tools, approvals, and receipts before acting.
3. Use hub-routed tools only; never call provider credentials directly.
4. Open approval requests for write, external, or destructive actions.
5. Record receipts and durable memories after verified work.

## Verification

- Confirm relevant receipts exist.
- Confirm no pending approval is bypassed.
- Confirm the final output cites the workspace/project context used.

## Evidence Receipts

${receipts}
`;
}

export function exportSkill(candidate: SkillCandidate): SkillExport {
  return {
    manifest: createSkillManifest(candidate),
    markdown: renderSkillMarkdown(candidate)
  };
}

export interface ApprovedSkillInstall {
  /** Intermediate lifecycle value proving the testing stage was actuated before activation. */
  testing: SkillCandidate;
  /** The candidate flipped to status "active" — a NEW object; the input is never mutated. */
  updated: SkillCandidate;
  /** Manifest whose source.uri points at the discovered `.agents/skills/<slug>` path. */
  manifest: HubPackageManifest;
  /** The SKILL.md body to write, verbatim — the agent's authored draftContent. */
  markdown: string;
  /** Repo-relative path the agent/CLI writes the body to. */
  installRelPath: string;
}

export function hasUneditedSkillForgeScaffold(candidate: SkillCandidate): boolean {
  const manifest = candidate.draftManifest;
  if (!manifest || manifest.connectedAgentAuthoredBody === true) return false;
  return manifest.contract === "connected-agent-drafts" && (manifest.hubGeneratedDraftContent === true || Boolean(manifest.scaffold));
}

/** Raw SHA-256 of exact authored UTF-8 bytes, matching SSPP procedure digest semantics. */
export function skillAuthoredBodyDigest(candidate: SkillCandidate): string | undefined {
  const body = candidate.draftContent;
  if (typeof body !== "string" || !body.trim() || hasUneditedSkillForgeScaffold(candidate)) return undefined;
  const bytes = Buffer.from(body, "utf8");
  // Encoding a lone surrogate replaces it. Such input has no exact UTF-8 identity.
  if (bytes.toString("utf8") !== body) return undefined;
  return createHash("sha256").update(bytes).digest("hex");
}

/** Stable identifiers for the deliberate refusals {@link approveSkillCandidate} can raise. */
export type SkillApprovalRefusalCode = "authored_body_required" | "generated_scaffold_unedited";

/**
 * A deliberate authored-body gate refusal, as opposed to an unexpected approval failure.
 *
 * `message` is unchanged diagnostic text for the CLI, MCP and logs. A surface that answers an
 * untrusted client classifies by `instanceof` and `code` and renders `publicMessage`, which is
 * hub-authored and never carries candidate content, so it never has to judge an arbitrary
 * exception by its wording. Anything that is not an instance of this class is not a refusal.
 */
export class SkillApprovalRefusalError extends Error {
  constructor(
    readonly code: SkillApprovalRefusalCode,
    message: string,
    readonly publicMessage: string = message
  ) {
    super(message);
    this.name = "SkillApprovalRefusalError";
  }
}

function assertCandidateHasAuthoredBody(candidate: SkillCandidate): void {
  if (!candidate.draftContent?.trim()) {
    throw new SkillApprovalRefusalError(
      "authored_body_required",
      "Skill candidate approval requires agent-authored draftContent; refusing to activate a generated scaffold."
    );
  }
  if (hasUneditedSkillForgeScaffold(candidate)) {
    throw new SkillApprovalRefusalError(
      "generated_scaffold_unedited",
      "Skill candidate draftContent is still the generated Skill Forge scaffold; the connected agent must author the final body before approval."
    );
  }
}

/**
 * P1.R1 — promote a reviewed skill candidate to `active` and compute the install plan.
 *
 * This is a PURE function: it does NOT touch the filesystem, run any model, or
 * decide whether the candidate *should* be approved (the human/admin gate lives
 * in the calling actuation layer). It only computes the value-objects the
 * actuation layer needs — mirroring the `planOnboard` / `applyOnboardPlan`
 * contract. The hub never authors the body: `markdown` is the candidate's own
 * authored `draftContent` verbatim (via {@link renderSkillMarkdown}), so
 * `connectedAgentMustAuthorBody` stays intact.
 */
export function approveSkillCandidate(candidate: SkillCandidate, options?: { now?: string }): ApprovedSkillInstall {
  assertCandidateHasAuthoredBody(candidate);
  const slug = slugifySkillName(candidate.name);
  const now = options?.now ?? new Date().toISOString();
  const action = typeof candidate.draftManifest?.action === "string" ? candidate.draftManifest.action : undefined;
  const targetSkillId = typeof candidate.draftManifest?.targetSkillId === "string" ? candidate.draftManifest.targetSkillId : undefined;
  const version = manifestVersionValue(candidate);
  const testing: SkillCandidate = {
    ...candidate,
    status: "testing",
    draftManifest: {
      ...(candidate.draftManifest ?? {}),
      version,
      lifecycleStage: "testing",
      lineage: {
        candidateId: candidate.id,
        previousStatus: candidate.status,
        testingAt: now,
        action,
        targetSkillId,
        sourceReceiptIds: candidate.sourceReceiptIds
      }
    },
    updatedAt: now
  };
  const updated: SkillCandidate = {
    ...testing,
    status: "active",
    draftManifest: {
      ...(testing.draftManifest ?? {}),
      lifecycleStage: "active",
      lineage: {
        candidateId: candidate.id,
        previousStatus: candidate.status,
        testingAt: now,
        approvedAt: now,
        action,
        targetSkillId,
        sourceReceiptIds: candidate.sourceReceiptIds
      }
    },
    updatedAt: now
  };
  return {
    testing,
    updated,
    manifest: createSkillManifest(updated),
    markdown: renderSkillMarkdown(updated),
    installRelPath: `.agents/skills/${slug}/SKILL.md`
  };
}

// The skill body ledger's version read gate lives beside `isSkillLoadableByActor`, the
// predicate it applies, so the context bundle (on the slim hook import graph) reaches it without
// linking `skill-body-versions.ts` and its content-digest/provenance chain into every hook process.

/**
 * Who is reading a version ledger. The live hub reads `resource_versions` with the service role,
 * so row-level security never applies there: this is the gate.
 */
export interface ResourceVersionReader {
  workspaceId: UUID;
  projectId?: UUID;
  /** Absent when the caller is not bound to an actor: then no skill version is readable. */
  actorId?: UUID;
}

/**
 * May this reader see this version's snapshot? A skill version carries the skill's body (and, for
 * every recorded write, its description and trigger), so it is exactly as readable as the skill:
 * the SKR-36 predicate `isSkillLoadableByActor` (audience marking plus SEC-05A pre-publication
 * isolation) the body read and `saveSkillBody` already apply. A skill version whose skill the
 * reader's dataset does not hold is refused — its audience cannot be decided, and the body must
 * not leak on a guess. Every other resource kind is left to the caller's existing filters.
 */
export function isResourceVersionReadableByActor(
  dataset: HubDataset,
  reader: ResourceVersionReader,
  version: Pick<ResourceVersionRecord, "resourceKind" | "resourceId" | "workspaceId">
): boolean {
  if (version.resourceKind !== "skill") return true;
  if (!reader.actorId || version.workspaceId !== reader.workspaceId) return false;
  const skill = dataset.skills.find(
    (candidate) => candidate.id === version.resourceId && candidate.workspaceId === reader.workspaceId
  );
  if (!skill) return false;
  return isSkillLoadableByActor({
    dataset,
    workspaceId: reader.workspaceId,
    projectId: reader.projectId,
    actorId: reader.actorId,
    skill
  });
}

/** `versions` without the skill rows this reader may not see (`isResourceVersionReadableByActor`). */
export function filterReadableResourceVersions<T extends Pick<ResourceVersionRecord, "resourceKind" | "resourceId" | "workspaceId">>(
  dataset: HubDataset,
  reader: ResourceVersionReader,
  versions: readonly T[]
): T[] {
  return versions.filter((version) => isResourceVersionReadableByActor(dataset, reader, version));
}
