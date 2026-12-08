import type { FlowlyPathOptions } from "./skill-roots.js";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type Dirent } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ALL_SKILLS,
  applyPreparedSkillForgeEmbeddings,
  applySkillPull,
  applySkillSyncPlan,
  DeterministicEmbeddingProvider,
  prepareSkillForgeEmbeddings,
  planSkillPull,
  planSkillSync,
  buildSkillProvenanceStamp,
  parseSkillMarkdown,
  readSkillProvenanceStamp,
  renderSkillMarkdown,
  redactSecretsForEmbedding,
  skillContentDigest,
  skillForgeEmbeddingDimensions,
  skillSyncEmbeddingText,
  sha256,
  slugifySkillName,
  stampSkillProvenance,
  validateSkillPackage,
  type EmbeddingProvider,
  type HubDataset,
  type ImportSurface,
  type NormalizedSkill,
  type PreparedSkillForgeEmbeddings,
  type SkillCandidate,
  type SkillLayout,
  type SkillPackageValidationFinding,
  type SkillProvenanceOrigin,
  type SkillPullPlan,
  type SkillPullPlanItem,
  type SkillSyncPlan,
  type SkillSyncPlanItem
} from "@serai/core";
import { normalizeImportedSkill } from "@serai/core";
import { scanImportableSkills, scanSkillRoot, skillScanRootForSurface } from "./import-scan.js";
import { applyOnboardPlan, defaultRepoRoot, loadAllSkillPackages, planSkillCopy, readSkillLayout, skillPackageInstallDir, type OnboardSurface } from "./onboard.js";
import { shippedBundleDigests } from "./local-skill-outcome-overlay.js";
import { flushRuntimeStore, runtimeStore } from "./runtime-store.js";
import { hermesHubSkillsRoot } from "./hermes-skill-paths.js";

export { hermesHubSkillsRoot } from "./hermes-skill-paths.js";

const MANIFEST_DIR = ".serai";
const MANIFEST_BASENAME = "skill-sync-manifest";
const MAX_PREFLIGHT_SKILL_BYTES = 100_000;
const MAX_PREFLIGHT_SKILL_COUNT = 500;
export const SYNC_SKILLS_COMPACT_ITEM_LIMIT = 100;
const SYNC_SKILLS_COMPACT_FINDING_LIMIT = 20;

export interface RunSyncSkillsInput extends FlowlyPathOptions {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  homeDir: string;
  surface?: ImportSurface;
  pull?: boolean;
  /** Internal target-root override used by Hub-owned external materializers. */
  pullRootPath?: string;
  apply: boolean;
  /** Bulk fork decision for sibling-skill estates; see applySkillSyncPlan. */
  dedupDecision?: "create-new";
  acceptLocalContributions?: boolean | "self-originated";
  extractSecrets?: boolean;
  rewriteLocal?: boolean;
  /** D6: pin every freshly-imported skill to a seat-private marking (mirror-on-connect custody). */
  markImportedSeatPrivate?: boolean;
  /** D6: slugs to skip when scanning local roots (e.g. Serai's own hub-provided skills). */
  excludeSlugs?: readonly string[];
  /**
   * Adopt unmanaged Serai-owned local skills whose bytes differ from the shipped bundle.
   * Shipped-bundle byte matches are adopted by default because the bundle hash proves provenance.
   */
  adoptUnmanaged?: boolean;
  now?: string;
  embeddingProvider?: EmbeddingProvider;
}

export type PlannedSkillFileExpectation =
  | { kind: "missing" }
  | { kind: "content"; contentSha: string };

export function writePlannedSkillFileAtomically(input: {
  sourcePath: string;
  body: string;
  expectation: PlannedSkillFileExpectation;
  /** Managed destination boundary, checked before creating files and again at replacement. */
  ownedRoot?: { homeDir: string; rootPath: string };
  /** Deterministic test seam for the expectation-check/replacement race. */
  beforeReplace?: () => void;
}): void {
  const assertOwnedPath = () => {
    if (input.ownedRoot) assertHubMaterializationPath(input.ownedRoot.homeDir, input.ownedRoot.rootPath, input.sourcePath);
  };
  assertOwnedPath();
  const parent = dirname(input.sourcePath);
  mkdirSync(parent, { recursive: true });
  assertOwnedPath();
  const operationId = `${process.pid}-${randomUUID()}`;
  const temporaryPath = `${input.sourcePath}.serai-tmp-${operationId}`;
  const displacedPath = `${input.sourcePath}.serai-prev-${operationId}`;
  const changedError = () => new Error(
    `Skill pull target changed after the pull plan; refusing to replace ${input.sourcePath}. Re-run sync-skills to review the concurrent local edit.`
  );
  const matchesExpectation = () => {
    if (input.expectation.kind === "missing") return !existsSync(input.sourcePath);
    try {
      return sha256(readFileSync(input.sourcePath, "utf8")) === input.expectation.contentSha;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };
  let displaced = false;
  try {
    writeFileSync(temporaryPath, input.body, { encoding: "utf8", flag: "wx" });
    if (!matchesExpectation()) throw changedError();
    input.beforeReplace?.();
    assertOwnedPath();

    if (input.expectation.kind === "missing") {
      try {
        // A hard link is an atomic create-if-absent: a local file created after the plan wins.
        linkSync(temporaryPath, input.sourcePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw changedError();
        throw error;
      }
      return;
    }

    try {
      // Capture the exact file present at replacement time, then verify the captured bytes.
      // A path-based editor that landed after the first check is moved aside and restored.
      renameSync(input.sourcePath, displacedPath);
      displaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw changedError();
      throw error;
    }
    if (sha256(readFileSync(displacedPath, "utf8")) !== input.expectation.contentSha) {
      try {
        linkSync(displacedPath, input.sourcePath);
        rmSync(displacedPath, { force: true });
        displaced = false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // A still-newer path already exists. Preserve that canonical edit and discard only
        // the displaced predecessor that it superseded.
      }
      throw changedError();
    }
    try {
      // Install only while the captured path remains absent. A concurrent editor recreating
      // it wins rather than being overwritten by an unconditional rename.
      linkSync(temporaryPath, input.sourcePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw changedError();
      try {
        linkSync(displacedPath, input.sourcePath);
      } catch {
        // Preserve the original exception; the displaced path remains for manual recovery.
      }
      throw error;
    }
  } finally {
    // A renamed parent may now be a symlink to operator files. Never clean up through it;
    // temporary/displaced files in the original directory remain available for recovery.
    let safeToClean = true;
    try { assertOwnedPath(); } catch { safeToClean = false; }
    if (safeToClean) {
      rmSync(temporaryPath, { force: true });
      if (displaced && existsSync(input.sourcePath)) rmSync(displacedPath, { force: true });
    }
  }
}

/**
 * v2 skill-sync fingerprint: a real content hash (sha256 of file bytes) keyed by path.
 * Replaces the v1 `${size}:${mtimeMs}` heuristic, which both false-positived on
 * touch/rebuild (identical bytes, new mtime) and false-negatived on content edits that
 * preserved size and mtime.
 */
interface SkillFingerprintEntry {
  path: string;
  hash: string;
}

/**
 * A raw manifest record as read off disk. v2 records carry `hash`; legacy (v1) records
 * instead carry `size`/`mtimeMs` and no hash. Kept permissive so a pre-upgrade manifest
 * parses without throwing and migrates gracefully (see computeSkillSyncDrift).
 */
interface PriorManifestEntry {
  path: string;
  hash?: string;
  size?: number;
  mtimeMs?: number;
}

function skillsForForgeDedup(snapshot: HubDataset, workspaceId: string, projectId?: string): SkillCandidate[] {
  return snapshot.skills.filter((skill) =>
    skill.workspaceId === workspaceId &&
    (skill.scope === "global" || skill.projectId === projectId) &&
    skill.status !== "archived"
  );
}

function cachePreparedSkillEmbeddings(skills: SkillCandidate[], prepared: PreparedSkillForgeEmbeddings): void {
  for (const skill of applyPreparedSkillForgeEmbeddings({ skills, prepared })) {
    runtimeStore.appendSkillCandidate(skill);
  }
}

function findingKey(finding: SkillPackageValidationFinding): string {
  return `${finding.kind}:${finding.severity}:${finding.detail}`;
}

function dedupeFindings(findings: SkillPackageValidationFinding[]): SkillPackageValidationFinding[] {
  const seen = new Set<string>();
  return findings.filter((finding) => {
    const key = findingKey(finding);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isTrustAllowlisted(skill: NormalizedSkill): boolean {
  return skill.surface === "claude-code" || skill.surface === "hermes";
}

function preflightTrustLevel(skill: NormalizedSkill): "allowlisted" | "unknown" {
  return isTrustAllowlisted(skill) ? "allowlisted" : "unknown";
}

function isWithinPath(child: string, parent: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== "" && !path.startsWith("..") && !isAbsolute(path));
}

function rootContainmentFinding(homeDir: string, skill: NormalizedSkill, options: FlowlyPathOptions = {}): SkillPackageValidationFinding | undefined {
  const root = skillScanRootForSurface(homeDir, skill.surface, options);
  if (!root) return undefined;
  try {
    const rootRealpath = realpathSync(root);
    if (isWithinPath(skill.realpath, rootRealpath)) return undefined;
    return {
      kind: "path-escape",
      severity: "block",
      detail: `${skill.sourcePath} resolves outside ${root}`
    };
  } catch {
    return undefined;
  }
}

function sizeFinding(skill: NormalizedSkill): SkillPackageValidationFinding | undefined {
  const bytes = Buffer.byteLength(skill.rawBody, "utf8");
  if (bytes <= MAX_PREFLIGHT_SKILL_BYTES) return undefined;
  return {
    kind: "size-limit",
    severity: "block",
    detail: `SKILL.md is ${bytes} bytes; maximum before remote embedding is ${MAX_PREFLIGHT_SKILL_BYTES}`
  };
}

function secretFinding(skill: NormalizedSkill): SkillPackageValidationFinding | undefined {
  const redacted = redactSecretsForEmbedding(skillSyncEmbeddingText(skill));
  if (!redacted.redacted) return undefined;
  return {
    kind: "secret",
    severity: "block",
    detail: `matched secret-looking material (${redacted.types.sort().join(", ")})`
  };
}

function scanCountFinding(total: number): SkillPackageValidationFinding | undefined {
  if (total <= MAX_PREFLIGHT_SKILL_COUNT) return undefined;
  return {
    kind: "scan-count",
    severity: "block",
    detail: `skill scan contains ${total} items; maximum before remote embedding is ${MAX_PREFLIGHT_SKILL_COUNT}`
  };
}

function preflightSkillBeforeEmbedding(input: {
  homeDir: string;
  skill: NormalizedSkill;
  totalSkills: number;
} & FlowlyPathOptions): NormalizedSkill {
  const validation = validateSkillPackage({
    name: input.skill.name,
    description: input.skill.description,
    content: input.skill.rawBody,
    trustLevel: preflightTrustLevel(input.skill),
    findings: input.skill.findings
  });
  const findings = dedupeFindings([
    ...input.skill.findings,
    ...(validation.findings ?? []),
    ...[
      secretFinding(input.skill),
      rootContainmentFinding(input.homeDir, input.skill, input),
      sizeFinding(input.skill),
      scanCountFinding(input.totalSkills)
    ].filter((finding): finding is SkillPackageValidationFinding => Boolean(finding))
  ]);
  return findings.length === input.skill.findings.length
    ? input.skill
    : { ...input.skill, findings };
}

function preflightSkillsBeforeEmbedding(input: { homeDir: string; skills: NormalizedSkill[] } & FlowlyPathOptions): NormalizedSkill[] {
  return input.skills.map((skill) => preflightSkillBeforeEmbedding({
    homeDir: input.homeDir,
    skill,
    flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
    totalSkills: input.skills.length
  }));
}

function blocksRemoteEmbedding(skill: NormalizedSkill): boolean {
  return skill.findings.some((finding) => finding.severity === "block");
}

const offlineEmbeddingProvider = new DeterministicEmbeddingProvider(skillForgeEmbeddingDimensions);

async function prepareDedup(input: {
  skills: NormalizedSkill[];
  dataset: HubDataset;
  workspaceId: string;
  projectId?: string;
  embeddingProvider?: EmbeddingProvider;
}): Promise<Map<string, {
  preparedQueryEmbedding?: PreparedSkillForgeEmbeddings["queryEmbedding"];
  preparedSkillEmbeddings?: PreparedSkillForgeEmbeddings["skillEmbeddings"];
  preparedEmbeddingsLowConfidence?: boolean;
}>> {
  const existing = skillsForForgeDedup(input.dataset, input.workspaceId, input.projectId);
  const out = new Map<string, {
    preparedQueryEmbedding?: PreparedSkillForgeEmbeddings["queryEmbedding"];
    preparedSkillEmbeddings?: PreparedSkillForgeEmbeddings["skillEmbeddings"];
    preparedEmbeddingsLowConfidence?: boolean;
  }>();
  for (const skill of input.skills) {
    const provider = blocksRemoteEmbedding(skill) ? offlineEmbeddingProvider : input.embeddingProvider;
    const prepared = await prepareSkillForgeEmbeddings({
      queryText: skillSyncEmbeddingText(skill),
      skills: existing,
      ...(provider ? { provider } : {})
    });
    cachePreparedSkillEmbeddings(existing, prepared);
    out.set(skill.dedupeKey, {
      preparedQueryEmbedding: prepared.queryEmbedding,
      preparedSkillEmbeddings: prepared.skillEmbeddings,
      preparedEmbeddingsLowConfidence: prepared.lowConfidence
    });
  }
  return out;
}

function normalizeScannedSkills(input: RunSyncSkillsInput): NormalizedSkill[] {
  const excluded = input.excludeSlugs && input.excludeSlugs.length ? new Set(input.excludeSlugs) : undefined;
  const scanned = input.pullRootPath && input.surface
    ? scanSkillRoot(input.pullRootPath, input.surface)
    : scanImportableSkills(input.homeDir, input.surface, { flowlyHome: input.flowlyHome, hermesHome: input.hermesHome, includeLegacyLayout: input.pull === true });
  return scanned
    .map((scanned) => normalizeImportedSkill({
      scanned,
      workspaceId: input.workspaceId,
      now: input.now
    }))
    .filter((result): result is Extract<typeof result, { ok: true }> => result.ok)
    .map((result) => result.candidate)
    .filter((candidate) => !excluded || !excluded.has(candidate.slug));
}

function assertHubMaterializationPath(homeDir: string, rootPath: string, sourcePath?: string): void {
  const home = resolve(homeDir);
  const root = resolve(rootPath);
  const homeRelative = relative(home, root);
  if (!homeRelative || homeRelative === ".." || homeRelative.startsWith(`..${sep}`) || isAbsolute(homeRelative)) {
    throw new Error(`Hermes Hub materialization root must be a child of the configured home: ${rootPath}`);
  }
  const target = sourcePath ? resolve(sourcePath) : root;
  const rootRelative = relative(root, target);
  if (rootRelative === ".." || rootRelative.startsWith(`..${sep}`) || isAbsolute(rootRelative)) {
    throw new Error(`Hermes Hub materialization path escapes its owned root: ${target}`);
  }

  let cursor = home;
  const parent = sourcePath ? dirname(target) : root;
  for (const segment of relative(home, parent).split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    let stat;
    try { stat = lstatSync(cursor); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Hermes Hub materialization refuses symlink path component: ${cursor}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Hermes Hub materialization expected a directory path component: ${cursor}`);
    }
  }
  if (sourcePath) {
    let stat;
    try { stat = lstatSync(target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Hermes Hub materialization refuses symlink target: ${target}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Hermes Hub materialization expected a regular file target: ${target}`);
    }
  }
}

export interface RunHermesHubGlobalSkillPullInput {
  workspaceId: string;
  /** Accepted for call-site symmetry but deliberately excluded from pull scope. */
  projectId?: string;
  actorId: string;
  homeDir: string;
  apply: boolean;
  now?: string;
}

interface HermesRetiredSkillRemoval {
  slug: string;
  sourcePath: string;
  contentSha: string;
  status: "archived" | "deprecated";
}

function planHermesRetiredSkillRemovals(input: {
  workspaceId: string;
  homeDir: string;
  rootPath: string;
}): HermesRetiredSkillRemoval[] {
  const snapshot = runtimeStore.snapshot();
  const skillsById = new Map(snapshot.skills.map((skill) => [skill.id, skill]));
  const removals: HermesRetiredSkillRemoval[] = [];
  for (const state of snapshot.skillSyncStates) {
    if (
      state.workspaceId !== input.workspaceId
      || state.scope !== "global"
      || state.projectId !== undefined
      || state.surface !== "hermes"
    ) continue;
    if (!state.hubSkillId) continue;
    const skill = skillsById.get(state.hubSkillId);
    if (!skill || (skill.status !== "archived" && skill.status !== "deprecated")) continue;
    const sourcePath = join(input.rootPath, state.slug, "SKILL.md");
    if (!existsSync(sourcePath)) continue;
    assertHubMaterializationPath(input.homeDir, input.rootPath, sourcePath);
    if (state.rootPath !== dirname(sourcePath)) {
      throw new Error(`Hermes retired skill ${state.slug} has a sync ledger outside its managed slug directory.`);
    }
    const directory = dirname(sourcePath);
    const directoryStat = lstatSync(directory);
    const sourceStat = lstatSync(sourcePath);
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory() || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      throw new Error(`Hermes retired skill ${state.slug} is not a regular managed skill directory.`);
    }
    const entries = readdirSync(directory).sort();
    if (entries.length !== 1 || entries[0] !== "SKILL.md") {
      throw new Error(`Hermes retired skill ${state.slug} contains unmanaged files; refusing automatic removal.`);
    }
    // Canonical digest: the ledger stores the stamp-free sha, and this managed file carries the
    // provenance stamp the pull wrote, so a verbatim `sha256` here would refuse every removal.
    const contentSha = skillContentDigest(readFileSync(sourcePath, "utf8"));
    if (contentSha !== state.contentSha) {
      throw new Error(`Hermes retired skill ${state.slug} changed since its last Hub sync; refusing automatic removal.`);
    }
    removals.push({ slug: state.slug, sourcePath, contentSha, status: skill.status });
  }
  return removals.sort((left, right) => left.slug.localeCompare(right.slug));
}

function applyHermesRetiredSkillRemovals(rootPath: string, removals: HermesRetiredSkillRemoval[]): void {
  for (const removal of removals) {
    const directory = dirname(removal.sourcePath);
    const staged = join(rootPath, `.${removal.slug}.serai-retired-${process.pid}`);
    if (existsSync(staged)) throw new Error(`Hermes retired skill staging path already exists: ${staged}`);
    renameSync(directory, staged);
    try {
      const stagedFile = join(staged, "SKILL.md");
      const entries = readdirSync(staged).sort();
      const contentSha = skillContentDigest(readFileSync(stagedFile, "utf8"));
      if (entries.length !== 1 || entries[0] !== "SKILL.md" || contentSha !== removal.contentSha) {
        throw new Error(`Hermes retired skill ${removal.slug} changed during removal.`);
      }
      rmSync(staged, { recursive: true });
    } catch (error) {
      if (!existsSync(directory) && existsSync(staged)) renameSync(staged, directory);
      throw error;
    }
  }
}

export async function runHermesHubGlobalSkillPull(input: RunHermesHubGlobalSkillPullInput) {
  const rootPath = hermesHubSkillsRoot(input.homeDir);
  assertHubMaterializationPath(input.homeDir, rootPath);
  const retiredRemovals = planHermesRetiredSkillRemovals({
    workspaceId: input.workspaceId,
    homeDir: input.homeDir,
    rootPath
  });
  const hubSlugs = new Set(runtimeStore.snapshot().skills
    .filter((skill) =>
      skill.workspaceId === input.workspaceId &&
      skill.scope === "global" &&
      skill.status === "active"
    )
    .map((skill) => slugifySkillName(skill.name)));
  for (const slug of hubSlugs) {
    assertHubMaterializationPath(input.homeDir, rootPath, join(rootPath, slug, "SKILL.md"));
  }
  const localSlugs = new Set(scanImportableSkills(input.homeDir, "hermes")
    .map((scanned) => normalizeImportedSkill({
      scanned,
      workspaceId: input.workspaceId,
      now: input.now
    }))
    .filter((result): result is Extract<typeof result, { ok: true }> => result.ok)
    // Hermes resolves the runtime identity from frontmatter `name`, not the
    // containing directory. Compare the same identity the host will load.
    .map((result) => slugifySkillName(result.candidate.name)));
  const collisions = Array.from(hubSlugs).filter((slug) => localSlugs.has(slug)).sort();
  if (collisions.length > 0) {
    throw new Error(`Hermes Hub skill collision with mutable ~/.hermes/skills: ${collisions.join(", ")}. Rename or archive one side; no external skills were written.`);
  }
  const result = await runSyncSkillsCommand({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    homeDir: input.homeDir,
    surface: "hermes",
    pull: true,
    pullRootPath: rootPath,
    apply: input.apply,
    now: input.now
  });
  if (input.apply) applyHermesRetiredSkillRemovals(rootPath, retiredRemovals);
  return {
    ...result,
    retiredRemovals: retiredRemovals.map(({ slug, sourcePath, status }) => ({ slug, sourcePath, status }))
  };
}

function onboardSurface(value: string): OnboardSurface | undefined {
  return value === "claude-code" || value === "codex" || value === "hermes" ? value : undefined;
}

/**
 * SKR-12 — stamp the hub's provenance into a body about to be written to a filesystem SURFACE
 * install (`~/.claude/skills`, `~/.agents/skills`, the hermes/openclaw roots, …).
 *
 * Repo-canonical files under `<checkout>/.agents/skills` are deliberately NOT stamped: they are
 * the source of truth the stamp points AT, and stamping them would make the shipped bundle differ
 * from what git tracks. Only copies the hub places on a surface carry the marker.
 *
 * `contentSha` is the digest of the body BEFORE the stamp, which — because `skillContentDigest`
 * strips the stamp — is also its digest after. That is what keeps a stamped install from reading
 * back as a local modification on the next scan, and what a consumer re-derives rather than
 * trusting: a hand-edited stamp claiming a bundle sha cannot make the body hash to it.
 */
function stampSurfaceSkillBody(input: {
  body: string;
  slug: string;
  hubSkill?: SkillCandidate;
  hubRevision?: number;
  now: string;
}): string {
  const origin: SkillProvenanceOrigin = input.hubSkill?.origin ?? "hub-provided";
  return stampSkillProvenance(input.body, buildSkillProvenanceStamp({
    contentSha: skillContentDigest(input.body),
    origin,
    status: input.hubSkill?.status ?? "active",
    skillId: input.hubSkill?.id ?? null,
    // Free-form version marker: `hub-rev-<n>` for a hub-owned body, the bundle canonical hash for
    // an installer copy. Both answer "which version of the canonical source produced these bytes".
    bundleVersion: input.hubRevision === undefined ? null : `hub-rev-${input.hubRevision}`,
    verifiedAt: input.now
  }));
}

/**
 * SKR-16. The shipped-bundle digest map `planSkillSync` compares scanned bodies against.
 *
 * This used to compute its own `createHash("sha256").update(content)` over the RAW bytes while
 * `normalizeImportedSkill` derived `contentSha` from core `sha256` (which hashes `stableJson`, i.e.
 * the JSON-QUOTED string). `canonicalMatchesLocal` (skill-sync.ts) compares the two, so it was
 * structurally false on every machine and `adopt-local-canonical` / `shipped-bundle` adoption never
 * fired once since `c779e50d9`. Both sides now go through `skillContentDigest`, and there is one
 * implementation of the map (`shippedBundleDigests`) rather than two that can drift apart again.
 */
export function canonicalLocalSkills(repoRoot?: string, layout: SkillLayout = "flat"): Map<string, { contentSha: string; sourcePath: string }> {
  return shippedBundleDigests(repoRoot, layout);
}

/** Render only byte-recognized shipped entrypoints for the destination before pull planning.
 * The stored hub row stays unchanged; desired hashes and subsequent ledger comparisons use
 * the same local rendering. A shipped slug or editable provenance stamp alone proves nothing.
 */
function skillPullDatasetForLayout(
  dataset: HubDataset,
  layout: SkillLayout,
  destinations: Map<string, string>,
  rootPath: string,
  scanned: NormalizedSkill[]
): HubDataset {
  const repoRoot = defaultRepoRoot();
  let packages;
  let otherPackages;
  try {
    packages = loadAllSkillPackages(repoRoot, layout);
    otherPackages = loadAllSkillPackages(repoRoot, layout === "flat" ? "nested" : "flat");
  } catch {
    // A standalone CLI without a shipped bundle cannot prove body identity.
    return dataset;
  }
  const localBySlug = new Map(scanned.map((skill) => [skill.slug, skill]));
  const destination = new Map(packages.map((pkg) => [pkg.slug, pkg]));
  const other = new Map(otherPackages.map((pkg) => [pkg.slug, pkg]));
  return { ...dataset, skills: dataset.skills.map((skill) => {
    const slug = slugifySkillName(skill.name);
    const preferred = destination.get(slug);
    const previous = other.get(slug);
    if (!preferred || !previous) return skill;
    const entrypoint = (pkg: typeof preferred) => pkg.files.find((file) => file.relPath === "SKILL.md")!.content;
    const digest = skillContentDigest(renderSkillMarkdown(skill));
    if (![preferred, previous].some((pkg) => digest === skillContentDigest(entrypoint(pkg)))) return skill;
    // The observed path wins over the home preference during sequential surface migration.
    // Shared top-level paths (notably the router) retain a recognized local rendering.
    const candidates = [preferred, previous].filter((pkg) =>
      resolve(rootPath, pkg.installDir, "SKILL.md") === resolve(destinations.get(slug)!)
    );
    const local = localBySlug.get(slug);
    const chosen = candidates.find((pkg) => local?.contentSha === skillContentDigest(entrypoint(pkg))) ?? candidates[0];
    if (!chosen) throw new Error(`Cannot resolve shipped skill layout for destination ${destinations.get(slug)}.`);
    return { ...skill, draftContent: entrypoint(chosen) };
  }) };
}

export async function runSyncSkillsCommand(input: RunSyncSkillsInput) {
  if (input.rewriteLocal === true && input.extractSecrets !== true) {
    throw new Error("sync-skills --rewriteLocal requires --extractSecrets.");
  }
  const now = input.now ?? new Date().toISOString();
  if (input.pull === true) {
    const surface = input.surface ?? "codex";
    const rootPath = input.pullRootPath ?? skillScanRootForSurface(input.homeDir, surface, input);
    if (!rootPath) throw new Error(`sync-skills --pull cannot resolve a skill root for surface ${surface}.`);
    assertHubMaterializationPath(input.homeDir, rootPath);
    const scanned = normalizeScannedSkills({ ...input, surface, now });
    const layout = input.pullRootPath || surface === "openclaw" ? "flat" : readSkillLayout(input.homeDir);
    const snapshot = runtimeStore.snapshot();
    // Match the planner's last observed candidate per slug, and decide missing-file paths once.
    const observed = new Map(scanned.map((skill) => [skill.slug, skill.sourcePath]));
    const destinations = new Map(snapshot.skills.map((skill) => {
      const slug = slugifySkillName(skill.name);
      const directory = !input.pullRootPath && surface !== "openclaw"
        ? skillPackageInstallDir(input.homeDir, surface, slug, layout, input)
        : undefined;
      return [slug, observed.get(slug) ?? join(directory ?? join(rootPath, slug), "SKILL.md")];
    }));
    const dataset = skillPullDatasetForLayout(snapshot, layout, destinations, rootPath, scanned);
    const plan = planSkillPull({
      dataset,
      scanned,
      surfaceRoots: [{ surface, rootPath }],
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      now
    });
    for (const item of plan.items) {
      item.sourcePath = destinations.get(item.slug)!;
      item.rootPath = dirname(item.sourcePath);
    }
    if (!input.apply) {
      return {
        mode: "plan" as const,
        direction: "pull" as const,
        plan,
        note: "Preview only (dry run) — nothing was written. Re-run with --pull --apply to materialize hub-owned skill updates."
      };
    }
    // Resolved once: the provenance stamp needs each hub row's id/status/origin, and the writer
    // callback runs per file. Snapshotting here also keeps the stamp consistent across the batch.
    const hubSkillById = new Map(runtimeStore.snapshot().skills.map((skill) => [skill.id, skill]));
    const applied = applySkillPull(runtimeStore, plan, {
      actorId: input.actorId,
      now,
      writeSkillFile: (write) => {
        assertHubMaterializationPath(input.homeDir, rootPath, write.sourcePath);
        const planned = plan.items.find((item) =>
          item.sourcePath === write.sourcePath && item.slug === write.slug && item.surface === write.surface
        );
        if (!planned || (planned.action !== "materialize-new" && planned.action !== "update-local")) {
          throw new Error(`Skill pull write has no eligible plan item for ${write.sourcePath}.`);
        }
        if (planned.action === "update-local" && planned.localBody === undefined) {
          throw new Error(`Skill pull update has no observed local bytes for ${write.sourcePath}.`);
        }
        writePlannedSkillFileAtomically({
          sourcePath: write.sourcePath,
          ownedRoot: { homeDir: input.homeDir, rootPath },
          // SKR-12: the pull write site. `expectation` still hashes the file VERBATIM (both sides
          // of that TOCTOU check are raw disk bytes), so stamping the outgoing body is safe.
          body: stampSurfaceSkillBody({
            body: write.body,
            slug: write.slug,
            hubSkill: hubSkillById.get(planned.hubSkillId),
            hubRevision: planned.hubRevision,
            now
          }),
          expectation: planned.action === "materialize-new"
            ? { kind: "missing" }
            : { kind: "content", contentSha: sha256(planned.localBody!) }
        });
      }
    });
    await flushRuntimeStore();
    return {
      mode: "apply" as const,
      direction: "pull" as const,
      writtenPaths: applied.writes.map((write) => write.sourcePath),
      plan,
      note: "Apply mode — eligible hub-owned skill updates were materialized; conflicts and no-op items were not written.",
      applied: {
        ledger: applied.ledger.length,
        writes: applied.writes,
        receipts: applied.receipts,
        conflicts: applied.conflicts.map((item) => ({ slug: item.slug, action: item.action, reason: item.reason })),
        noop: applied.noop.map((item) => ({ slug: item.slug, action: item.action, reason: item.reason }))
      }
    };
  }
  const scanned = preflightSkillsBeforeEmbedding({
    homeDir: input.homeDir,
    flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
    skills: normalizeScannedSkills({ ...input, now })
  });
  const snapshot = runtimeStore.snapshot();
  const preparedDedup = await prepareDedup({
    skills: scanned,
    dataset: snapshot,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    embeddingProvider: input.embeddingProvider
  });
  // The adoption comparison uses the rendering installed for this home.
  const canonical = canonicalLocalSkills(undefined, readSkillLayout(input.homeDir));
  const plan = planSkillSync({
    scanned,
    dataset: runtimeStore.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    now,
    dedupDecision: input.dedupDecision,
    preparedDedup,
    canonicalLocalSkills: canonical,
    adoptUnmanaged: input.adoptUnmanaged
  });

  if (!input.apply) {
    return {
      mode: "plan" as const,
      plan,
      note: "Preview only (dry run) — nothing was written. Re-run with --apply to apply allowlisted imports and queued ledger updates."
    };
  }

  const applied = applySkillSyncPlan(runtimeStore, plan, {
    actorId: input.actorId,
    now,
    dedupDecision: input.dedupDecision,
    acceptLocalContributions: input.acceptLocalContributions,
    markImportedSeatPrivate: input.markImportedSeatPrivate,
    preparedDedup,
    extractSecrets: input.extractSecrets,
    recordSanitizedContentSha: input.rewriteLocal
  });
  const fileWrites = [];
  const refreshHubSkills = new Map(snapshot.skills.map((skill) => [skill.id, skill]));
  for (const refresh of applied.refreshLocal) {
    const surface = onboardSurface(refresh.surface);
    if (!surface) continue;
    // SKR-12: the refresh-local write site — a surface root converging onto the hub body.
    const planned = plan.items.find((item) =>
      item.action === "refresh-local" &&
      item.slug === refresh.slug &&
      item.surface === refresh.surface &&
      item.sourcePath === refresh.sourcePath
    );
    const body = stampSurfaceSkillBody({
      body: refresh.body,
      slug: refresh.slug,
      hubSkill: planned?.hubSkillId ? refreshHubSkills.get(planned.hubSkillId) : undefined,
      hubRevision: planned?.hubRevision,
      now
    });
    const steps = planSkillCopy(dirname(refresh.sourcePath), [{ relPath: "SKILL.md", content: body }], true);
    fileWrites.push(applyOnboardPlan({ surface, homeDir: input.homeDir, steps, snippets: [], nextSteps: [], bugWatch: [] }));
  }
  const secretRewrites = [];
  if (input.rewriteLocal === true) {
    for (const extraction of applied.secretExtractions) {
      writeFileSync(extraction.sourcePath, extraction.sanitizedBody, "utf8");
      secretRewrites.push({
        slug: extraction.slug,
        sourcePath: extraction.sourcePath,
        placeholders: extraction.extracted.map((item) => item.placeholder)
      });
    }
  }
  await flushRuntimeStore();

  return {
    mode: "apply" as const,
    writtenPaths: [
      ...fileWrites.flatMap((result) => result.written),
      ...secretRewrites.map((rewrite) => rewrite.sourcePath)
    ],
    plan,
    note: "Apply mode — eligible changes were written; conflicts and queued items remain non-applied as reported.",
    applied: {
      ledger: applied.ledger.length,
      adoptions: applied.adoptions.map((item) => ({ slug: item.slug, skillId: item.hubSkillId, mode: item.mode })),
      imports: applied.imports,
      acceptedContributions: applied.acceptedContributions,
      receipts: applied.receipts,
      queued: applied.queued.map((item) => ({ slug: item.slug, action: item.action, reason: item.reason })),
      refreshLocal: fileWrites,
      secretExtractions: applied.secretExtractions.map((item) => ({
        slug: item.slug,
        sourcePath: item.sourcePath,
        extracted: item.extracted
      })),
      secretRewrites
    }
  };
}

type FullSyncSkillsResult = Awaited<ReturnType<typeof runSyncSkillsCommand>>;
type FullSyncSkillsPlan = SkillSyncPlan | SkillPullPlan;
type FullSyncSkillsPlanItem = SkillSyncPlanItem | SkillPullPlanItem;

function compactPlanItem(
  plan: FullSyncSkillsPlan,
  item: FullSyncSkillsPlanItem,
  direction: "push" | "pull"
) {
  const findings = "findings" in item ? item.findings : [];
  const prefix = direction === "pull" ? "pull" : "sync";
  // The runtime-store row id is a persistence detail: Supabase hydrates a UUID whereas a fresh
  // in-memory plan carries the semantic sync_/pull_ id. Always project the semantic tuple so the
  // same logical item keeps one public id before and after persistence.
  const id = `${prefix}_${sha256(
    `${plan.workspaceId}:${plan.projectId ?? "global"}:${item.surface}:${item.rootPath}:${item.slug}`
  ).slice(0, 24)}`;
  return {
    id,
    slug: item.slug,
    name: item.name,
    surface: item.surface,
    action: item.action,
    reason: item.reason ?? null,
    findings: findings.slice(0, SYNC_SKILLS_COMPACT_FINDING_LIMIT),
    findingsOmitted: Math.max(0, findings.length - SYNC_SKILLS_COMPACT_FINDING_LIMIT),
    ...(direction === "push" && "status" in item
      ? { status: item.status, autoApply: item.autoApply }
      : {})
  };
}

function compactPlan(plan: FullSyncSkillsPlan, direction: "push" | "pull") {
  const compactItems = plan.items
    .slice(0, SYNC_SKILLS_COMPACT_ITEM_LIMIT)
    .map((item) => compactPlanItem(plan, item, direction));
  return {
    workspaceId: plan.workspaceId,
    projectId: plan.projectId,
    now: plan.now,
    summary: plan.summary,
    items: compactItems,
    itemsReturned: compactItems.length,
    itemsOmitted: Math.max(0, plan.items.length - compactItems.length),
    itemLimit: SYNC_SKILLS_COMPACT_ITEM_LIMIT
  };
}

interface CompactCollectionStats {
  total: number;
  returned: number;
  omitted: number;
}

interface CompactResponseBudget {
  remaining: number;
  collectionsRemaining: number;
  returned: number;
  omitted: number;
}

function compactCollection<T>(items: T[], budget: CompactResponseBudget): { items: T[]; stats: CompactCollectionStats } {
  const fairShare = budget.collectionsRemaining > 0
    ? Math.ceil(budget.remaining / budget.collectionsRemaining)
    : 0;
  const returned = Math.min(items.length, fairShare);
  const compactItems = items.slice(0, returned);
  const omitted = items.length - returned;
  budget.remaining -= returned;
  budget.collectionsRemaining = Math.max(0, budget.collectionsRemaining - 1);
  budget.returned += returned;
  budget.omitted += omitted;
  return {
    items: compactItems,
    stats: { total: items.length, returned, omitted }
  };
}

function compactReducedPullItems(
  plan: SkillPullPlan,
  items: Array<{ slug: string; action: SkillPullPlanItem["action"]; reason?: string }>
) {
  const usedPlanIndexes = new Set<number>();
  return items.map((item) => {
    const planIndex = plan.items.findIndex((candidate, index) =>
      !usedPlanIndexes.has(index) && candidate.slug === item.slug && candidate.action === item.action
    );
    if (planIndex >= 0) {
      usedPlanIndexes.add(planIndex);
      return compactPlanItem(plan, plan.items[planIndex]!, "pull");
    }
    return {
      id: `pull_${sha256(`${plan.workspaceId}:${plan.projectId ?? "global"}:result:${item.action}:${item.slug}`).slice(0, 24)}`,
      slug: item.slug,
      action: item.action,
      reason: item.reason ?? null,
      findings: [],
      findingsOmitted: 0
    };
  });
}

function compactRefreshLocalItem(item: {
  surface: string;
  written: string[];
  skipped: string[];
  errors: Array<{ path: string; message: string }>;
}) {
  const budget: CompactResponseBudget = {
    remaining: SYNC_SKILLS_COMPACT_FINDING_LIMIT,
    collectionsRemaining: 3,
    returned: 0,
    omitted: 0
  };
  const written = compactCollection(item.written, budget);
  const skipped = compactCollection(item.skipped, budget);
  const errors = compactCollection(item.errors.map((error) => ({
    path: error.path,
    message: error.message.slice(0, 500),
    messageCharsOmitted: Math.max(0, error.message.length - 500)
  })), budget);
  return {
    surface: item.surface,
    entriesReturned: budget.returned,
    entriesOmitted: budget.omitted,
    written: written.items,
    skipped: skipped.items,
    errors: errors.items,
    collectionCounts: {
      written: written.stats,
      skipped: skipped.stats,
      errors: errors.stats
    }
  };
}

/**
 * Public CLI projection. The full plan remains in memory for apply/pull semantics;
 * only the default response drops bodies, candidates, and receipt envelopes.
 */
function compactSyncSkillsResult(result: FullSyncSkillsResult) {
  if ("direction" in result && result.direction === "pull") {
    const plan = compactPlan(result.plan, "pull");
    if (result.mode === "plan") return { mode: result.mode, direction: result.direction, plan, note: result.note };
    const budget: CompactResponseBudget = {
      remaining: SYNC_SKILLS_COMPACT_ITEM_LIMIT,
      collectionsRemaining: 4,
      returned: 0,
      omitted: 0
    };
    const writes = compactCollection(result.applied.writes, budget);
    const conflicts = compactCollection(
      compactReducedPullItems(result.plan, result.applied.conflicts),
      budget
    );
    const noop = compactCollection(
      compactReducedPullItems(result.plan, result.applied.noop),
      budget
    );
    const receiptIds = compactCollection(result.applied.receipts.map((receipt) => receipt.id), budget);
    return {
      mode: result.mode,
      direction: result.direction,
      plan,
      note: result.note,
      applied: {
        itemLimit: SYNC_SKILLS_COMPACT_ITEM_LIMIT,
        itemsReturned: budget.returned,
        itemsOmitted: budget.omitted,
        ledger: result.applied.ledger,
        writes: writes.items,
        conflicts: conflicts.items,
        noop: noop.items,
        receiptIds: receiptIds.items,
        collectionCounts: {
          writes: writes.stats,
          conflicts: conflicts.stats,
          noop: noop.stats,
          receiptIds: receiptIds.stats
        },
        summary: {
          ledger: result.applied.ledger,
          writes: result.applied.writes.length,
          conflicts: result.applied.conflicts.length,
          noop: result.applied.noop.length,
          receipts: result.applied.receipts.length
        }
      }
    };
  }

  const plan = compactPlan(result.plan, "push");
  if (result.mode === "plan") return { mode: result.mode, plan, note: result.note };
  const budget: CompactResponseBudget = {
    remaining: SYNC_SKILLS_COMPACT_ITEM_LIMIT,
    collectionsRemaining: 8,
    returned: 0,
    omitted: 0
  };
  const adoptions = compactCollection(result.applied.adoptions, budget);
  const imports = compactCollection(result.applied.imports.map((item) => ({
    slug: item.slug,
    decision: item.decision,
    reason: item.reason,
    candidateId: item.candidate?.id
  })), budget);
  const acceptedContributions = compactCollection(result.applied.acceptedContributions.map((item) => ({
    slug: item.slug,
    hubSkillId: item.hubSkillId,
    hubRevision: item.hubRevision
  })), budget);
  const queued = compactCollection(result.applied.queued, budget);
  const refreshLocal = compactCollection(result.applied.refreshLocal.map(compactRefreshLocalItem), budget);
  const secretExtractions = compactCollection(result.applied.secretExtractions.map((item) => ({
    slug: item.slug,
    sourcePath: item.sourcePath,
    extractedCount: item.extracted.length,
    placeholders: item.extracted
      .slice(0, SYNC_SKILLS_COMPACT_FINDING_LIMIT)
      .map((extracted) => extracted.placeholder),
    placeholdersOmitted: Math.max(0, item.extracted.length - SYNC_SKILLS_COMPACT_FINDING_LIMIT)
  })), budget);
  const secretRewrites = compactCollection(result.applied.secretRewrites.map((item) => ({
    slug: item.slug,
    sourcePath: item.sourcePath,
    placeholders: item.placeholders.slice(0, SYNC_SKILLS_COMPACT_FINDING_LIMIT),
    placeholdersOmitted: Math.max(0, item.placeholders.length - SYNC_SKILLS_COMPACT_FINDING_LIMIT)
  })), budget);
  const receiptIds = compactCollection(result.applied.receipts.map((receipt) => receipt.id), budget);
  return {
    mode: result.mode,
    plan,
    note: result.note,
    applied: {
      itemLimit: SYNC_SKILLS_COMPACT_ITEM_LIMIT,
      itemsReturned: budget.returned,
      itemsOmitted: budget.omitted,
      ledger: result.applied.ledger,
      adoptions: adoptions.items,
      imports: imports.items,
      acceptedContributions: acceptedContributions.items,
      receiptIds: receiptIds.items,
      queued: queued.items,
      refreshLocal: refreshLocal.items,
      secretExtractions: secretExtractions.items,
      secretRewrites: secretRewrites.items,
      collectionCounts: {
        adoptions: adoptions.stats,
        imports: imports.stats,
        acceptedContributions: acceptedContributions.stats,
        queued: queued.stats,
        refreshLocal: refreshLocal.stats,
        secretExtractions: secretExtractions.stats,
        secretRewrites: secretRewrites.stats,
        receiptIds: receiptIds.stats
      },
      summary: {
        ledger: result.applied.ledger,
        adoptions: result.applied.adoptions.length,
        imports: result.applied.imports.length,
        acceptedContributions: result.applied.acceptedContributions.length,
        receipts: result.applied.receipts.length,
        queued: result.applied.queued.length,
        refreshLocal: result.applied.refreshLocal.length,
        secretExtractions: result.applied.secretExtractions.length,
        secretRewrites: result.applied.secretRewrites.length
      }
    }
  };
}

type CompactSyncSkillsResult = ReturnType<typeof compactSyncSkillsResult>;

export function formatSyncSkillsResult(result: FullSyncSkillsResult): CompactSyncSkillsResult;
export function formatSyncSkillsResult(result: FullSyncSkillsResult, verbose: false): CompactSyncSkillsResult;
export function formatSyncSkillsResult(result: FullSyncSkillsResult, verbose: true): FullSyncSkillsResult;
export function formatSyncSkillsResult(result: FullSyncSkillsResult, verbose: boolean): CompactSyncSkillsResult | FullSyncSkillsResult;
export function formatSyncSkillsResult(result: FullSyncSkillsResult, verbose = false): CompactSyncSkillsResult | FullSyncSkillsResult {
  return verbose ? result : compactSyncSkillsResult(result);
}

/**
 * autoskill-0912 (L3 §5): name the fix for THIS drift, not a generic verb.
 *
 * `sync-skills` carries six orthogonal booleans (`--pull --apply --acceptLocal --adoptUnmanaged
 * --extractSecrets --rewriteLocal`) and the old copy named one of them without saying what it
 * converges, so the model could not tell which flag answered the line it was being shown. Local
 * edits converge one way only — `--apply` pushes them to the hub — and nothing else does it.
 */
export function renderSkillSyncDriftNudge(changes: number): string {
  const noun = changes === 1 ? "local change" : "local changes";
  return `skill drift detected: ${changes} ${noun} — \`hub sync-skills\` previews what would move; \`hub sync-skills --apply\` converges your local edits into the hub, and nothing else does`;
}

// ---------------------------------------------------------------------------
// SKR-12 — provenance drift: "is my copy current?", not "did my files change?"
// ---------------------------------------------------------------------------

/**
 * What an installed copy of a Serai-shipped skill is, relative to the canonical bundle.
 *
 * - `diverged`   — the body does NOT hash to the bundle's canonical digest, stamped or not. The
 *                  model is reading something the hub did not ship: either the install is behind
 *                  the bundle or someone edited the copy. Content wins over provenance here, so
 *                  the signal fires on an F-02 cross-surface fork of two UNSTAMPED copies — which
 *                  remains detectable on older installs that predate provenance stamps.
 * - `unstamped`  — the body matches the bundle, but carries no `x-serai:` block, so nothing in the
 *                  file proves where it came from. Content right, provenance unproven.
 * - `identical`  — the body matches the bundle AND carries a hub stamp. Fully accounted for.
 */
export type SkillProvenanceState = "identical" | "diverged" | "unstamped";

export interface SkillProvenanceDriftEntry {
  slug: string;
  surface: ImportSurface;
  sourcePath: string;
  state: SkillProvenanceState;
  /** Canonical digest of the installed body, stamp excluded. */
  installedSha: string;
  /** Canonical digest of the shipped bundle body for the same slug. */
  canonicalSha: string;
}

export interface SkillProvenanceDriftReport {
  entries: SkillProvenanceDriftEntry[];
  identical: SkillProvenanceDriftEntry[];
  diverged: SkillProvenanceDriftEntry[];
  unstamped: SkillProvenanceDriftEntry[];
}

/** Slugs listed by name in the nudge before it degrades to a count. */
const PROVENANCE_NUDGE_SLUG_LIMIT = 3;

/**
 * Compare every installed copy of a Serai-SHIPPED skill against the canonical bundle body.
 *
 * This is the fix for F-04 (`reports/skill-system-review-0905/lanes/L5-portability-and-sync.md`):
 * `computeSkillSyncDrift` diffs the skill roots against `~/.serai/skill-sync-manifest*.json`, i.e.
 * against a fingerprint of ITSELF, so a machine that is byte-stable but forked across surfaces —
 * which this machine demonstrably was — reports zero drift forever. This compares against the
 * shipped bundle instead, which is the only side that can say "your copy is not what we ship".
 *
 * Scope is deliberately narrow: only slugs present in the bundle are evaluated. A user's own local
 * skill has no canonical body to be measured against and is not the hub's to police.
 *
 * Read-only and fail-closed: an empty bundle map (CLI running outside a checkout) yields an empty
 * report rather than declaring every install diverged.
 */
export function computeSkillProvenanceDrift(input: {
  homeDir: string;
  surface?: ImportSurface;
  /** Test seam / explicit override; production callers leave it defaulted. */
  canonical?: Map<string, { contentSha: string; sourcePath: string }>;
} & FlowlyPathOptions): SkillProvenanceDriftReport {
  const empty: SkillProvenanceDriftReport = { entries: [], identical: [], diverged: [], unstamped: [] };
  const canonical = input.canonical ?? canonicalLocalSkills(undefined, readSkillLayout(input.homeDir));
  if (canonical.size === 0) return empty;
  let scanned: ReturnType<typeof scanImportableSkills>;
  try {
    scanned = scanImportableSkills(input.homeDir, input.surface, input);
  } catch {
    return empty;
  }
  const entries: SkillProvenanceDriftEntry[] = [];
  for (const skill of scanned) {
    const slug = slugifySkillName(skill.dirName);
    const bundle = canonical.get(slug);
    if (!bundle) continue;
    const installedSha = skillContentDigest(skill.rawBody);
    const stamp = readSkillProvenanceStamp(parseSkillMarkdown(skill.rawBody).frontmatter);
    // The stamp is never the authority: `installedSha` is recomputed from the body every time, so
    // a hand-edited `contentSha:` claiming the bundle digest still reports `diverged`. The content
    // comparison is also evaluated FIRST, so a missing stamp can never mask a real fork.
    const state: SkillProvenanceState = installedSha !== bundle.contentSha
      ? "diverged"
      : stamp ? "identical" : "unstamped";
    entries.push({
      slug,
      surface: skill.surface,
      sourcePath: skill.sourcePath,
      state,
      installedSha,
      canonicalSha: bundle.contentSha
    });
  }
  entries.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
  return {
    entries,
    identical: entries.filter((entry) => entry.state === "identical"),
    diverged: entries.filter((entry) => entry.state === "diverged"),
    unstamped: entries.filter((entry) => entry.state === "unstamped")
  };
}

/**
 * One SessionStart line naming what is wrong, or `undefined` when every shipped install is
 * `identical`. `diverged` is named first and with both shas — the F-02 machine had been forked for
 * a day while every session was told "0 changes", so the slug and the two digests are the whole
 * point of the signal.
 */
export function renderSkillProvenanceDriftNudge(report: SkillProvenanceDriftReport): string | undefined {
  if (report.diverged.length === 0 && report.unstamped.length === 0) return undefined;
  const parts: string[] = [];
  if (report.diverged.length > 0) {
    const named = report.diverged.slice(0, PROVENANCE_NUDGE_SLUG_LIMIT)
      .map((entry) => `${entry.slug} (installed ${entry.installedSha.slice(0, 12)} != bundle ${entry.canonicalSha.slice(0, 12)})`);
    const overflow = report.diverged.length - named.length;
    parts.push(`${report.diverged.length} diverged: ${named.join(", ")}${overflow > 0 ? `, +${overflow} more` : ""}`);
  }
  if (report.unstamped.length > 0) {
    const named = report.unstamped.slice(0, PROVENANCE_NUDGE_SLUG_LIMIT).map((entry) => entry.slug);
    const overflow = report.unstamped.length - named.length;
    parts.push(`${report.unstamped.length} unstamped (no hub provenance): ${named.join(", ")}${overflow > 0 ? `, +${overflow} more` : ""}`);
  }
  // Name the verb that will actually reconcile the reported copies. `hub update` heals Serai's
  // own stale copies and writes the absent stamp; a copy someone edited is protected and only
  // moves under the explicit adoption flag. Recommending the bare verb for an edited copy was the
  // nudge that provably no-opped every session (SKR-33/SKR-27).
  const remedy = report.diverged.length > 0
    ? "run `hub update` to re-install canonical copies; a copy you edited deliberately needs "
      + "`hub update --include-local-modified` (the replaced body is backed up first)"
    : "run `hub update` to write the missing hub provenance stamp";
  return `skill provenance drift: ${parts.join("; ")} — ${remedy}`;
}

function safeFingerprint(path: string): SkillFingerprintEntry | undefined {
  try {
    // Hash the actual file bytes. A touch/rebuild that preserves bytes yields the same
    // hash (no false drift), and a same-size/same-mtime content edit changes the hash
    // (no missed drift) — the two defects the v1 size:mtime fingerprint had.
    const bytes = readFileSync(path);
    return { path, hash: createHash("sha256").update(bytes).digest("hex") };
  } catch {
    return undefined;
  }
}

function enumerateImmediateSkillFingerprints(root: string): SkillFingerprintEntry[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => !entry.name.startsWith("."))
    .map((entry) => safeFingerprint(join(root, entry.name, "SKILL.md")))
    .filter((entry): entry is SkillFingerprintEntry => Boolean(entry));
}

function enumerateHermesFingerprints(root: string): SkillFingerprintEntry[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SkillFingerprintEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const depthOne = safeFingerprint(join(root, entry.name, "SKILL.md"));
    if (depthOne) {
      out.push(depthOne);
      continue;
    }
    let skills: Dirent[];
    try {
      skills = readdirSync(join(root, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const skill of skills) {
      if (skill.name.startsWith(".")) continue;
      const fingerprint = safeFingerprint(join(root, entry.name, skill.name, "SKILL.md"));
      if (fingerprint) out.push(fingerprint);
    }
  }
  return out;
}

function fingerprintManifest(homeDir: string, surface?: ImportSurface, options: FlowlyPathOptions = {}): SkillFingerprintEntry[] {
  const out: SkillFingerprintEntry[] = [];
  const claudeRoot = skillScanRootForSurface(homeDir, "claude-code");
  const codexRoot = skillScanRootForSurface(homeDir, "codex");
  const hermesRoot = skillScanRootForSurface(homeDir, "hermes");
  const flowlyRoot = skillScanRootForSurface(homeDir, "flowly", options);
  const openclawRoot = skillScanRootForSurface(homeDir, "openclaw");
  if ((!surface || surface === "claude-code") && claudeRoot) out.push(...enumerateImmediateSkillFingerprints(claudeRoot));
  if ((!surface || surface === "codex") && codexRoot) out.push(...enumerateImmediateSkillFingerprints(codexRoot));
  if ((!surface || surface === "hermes") && hermesRoot) out.push(...enumerateHermesFingerprints(hermesRoot));
  if ((!surface || surface === "flowly") && flowlyRoot) out.push(...enumerateImmediateSkillFingerprints(flowlyRoot));
  if ((!surface || surface === "openclaw") && openclawRoot) out.push(...enumerateImmediateSkillFingerprints(openclawRoot));
  return out.sort((left, right) => left.path.localeCompare(right.path));
}

function readPriorManifest(path: string): PriorManifestEntry[] {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed as PriorManifestEntry[] : [];
  } catch {
    return [];
  }
}

/**
 * Comparable fingerprint for a stored manifest record. v2 records return their content
 * hash; legacy (v1) size:mtime records return `undefined` — they carry no hash, so they
 * can never match a freshly computed sha256 and count as changed exactly once. On that
 * first post-upgrade probe commitSkillSyncManifest rewrites the manifest in v2 hash
 * format, so every subsequent probe compares hash-to-hash and reports drift correctly.
 * (This migration is invariant the code can't show directly: it only manifests across two
 * probes, which the sync-skills tests pin.)
 */
function priorFingerprint(entry: PriorManifestEntry): string | undefined {
  return typeof entry.hash === "string" ? entry.hash : undefined;
}

function manifestPath(homeDir: string, surface?: ImportSurface): string {
  const suffix = surface ? `.${surface}` : "";
  return join(homeDir, MANIFEST_DIR, `${MANIFEST_BASENAME}${suffix}.json`);
}

export interface SkillSyncDriftReport {
  drifted: boolean;
  changes: number;
  manifestPath: string;
  /** The v2 fingerprint set to persist via commitSkillSyncManifest. */
  next: SkillFingerprintEntry[];
}

/**
 * Pure, read-only drift core: computes current fingerprints, diffs them against the stored
 * manifest, and returns the result plus the next manifest to persist. Writes NOTHING — no
 * manifest rewrite, no side effects — so callers can probe drift without mutating state.
 * Use commitSkillSyncManifest to persist `next`.
 */
export function computeSkillSyncDrift(input: { homeDir: string; surface?: ImportSurface } & FlowlyPathOptions): SkillSyncDriftReport {
  const nextManifestPath = manifestPath(input.homeDir, input.surface);
  const next = fingerprintManifest(input.homeDir, input.surface, input);
  const prior = readPriorManifest(nextManifestPath);
  const priorMap = new Map(prior.map((entry) => [entry.path, priorFingerprint(entry)]));
  let changes = 0;
  for (const entry of next) {
    if (priorMap.get(entry.path) !== entry.hash) changes += 1;
  }
  for (const entry of prior) {
    if (!next.some((current) => current.path === entry.path)) changes += 1;
  }
  return { drifted: changes > 0, changes, manifestPath: nextManifestPath, next };
}

/** Persist a computed fingerprint set as the new stored manifest. The only write path. */
export function commitSkillSyncManifest(input: { manifestPath: string; entries: SkillFingerprintEntry[] }): void {
  mkdirSync(dirname(input.manifestPath), { recursive: true });
  writeFileSync(input.manifestPath, JSON.stringify(input.entries, null, 2), "utf8");
}

/**
 * Thin wrapper preserving the original probe contract for callers in index.ts and
 * harness-hook-core.ts: compute drift against the stored manifest, then commit the fresh
 * fingerprints. Committing after each probe is what gives "report each real change once"
 * semantics — the next probe sees the just-written manifest and reports clean.
 */
export function probeSkillSyncDrift(input: { homeDir: string; surface?: ImportSurface } & FlowlyPathOptions): { drifted: boolean; changes: number; manifestPath: string } {
  const report = computeSkillSyncDrift(input);
  commitSkillSyncManifest({ manifestPath: report.manifestPath, entries: report.next });
  return { drifted: report.drifted, changes: report.changes, manifestPath: report.manifestPath };
}

// ---------------------------------------------------------------------------
// D6 dual-locality: mirror-on-connect.
// ---------------------------------------------------------------------------

/**
 * Serai's OWN hub-provided skills (router + closeout + domain sub-skills) are installed to disk by
 * `hub connect` as a materialization cache, not authored by the user. The local-skill mirror must
 * skip them — they are hub-owned, so mirroring them as `imported` seat-private candidates would both
 * pollute the catalog and invert their custody. `ALL_SKILLS` are already slug-form directory names;
 * slugify defensively so a future non-slug entry still matches a scanned skill's slug.
 */
export const SERAI_MIRROR_EXCLUDED_SLUGS: readonly string[] = Array.from(
  new Set(ALL_SKILLS.map((name) => slugifySkillName(name)))
);

export interface ConnectSkillMirrorPlanEntry {
  surface: string;
  slug: string;
  sourcePath: string;
}

export interface ConnectSkillMirrorPlan {
  /** True when mirroring is opted out (`--no-skill-import`). */
  skipped: boolean;
  reason?: string;
  count: number;
  skills: ConnectSkillMirrorPlanEntry[];
  /** The explicit consent line surfaced in the connect output before anything is mirrored. */
  consent: string;
}

/**
 * The "what will be mirrored" consent view for `hub connect`. Filesystem-only (no hub scope needed),
 * so it works in the pre-enrollment dry-run branch: scan the user's local skill roots, drop Serai's
 * own hub-provided skills, and report the distinct local skills that the mirror pass would stage as
 * seat-private hub candidates. Idempotent and read-only.
 */
export function planConnectSkillMirror(input: { homeDir: string; disabled?: boolean } & FlowlyPathOptions): ConnectSkillMirrorPlan {
  if (input.disabled === true) {
    return {
      skipped: true,
      reason: "--no-skill-import",
      count: 0,
      skills: [],
      consent: "Local-skill mirror skipped (--no-skill-import): your on-disk skills stay local only."
    };
  }
  const excluded = new Set(SERAI_MIRROR_EXCLUDED_SLUGS);
  const seen = new Set<string>();
  const skills: ConnectSkillMirrorPlanEntry[] = [];
  for (const scanned of scanImportableSkills(input.homeDir, undefined, input)) {
    const slug = slugifySkillName(scanned.dirName);
    if (excluded.has(slug)) continue;
    const key = `${scanned.surface}:${slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    skills.push({ surface: scanned.surface, slug, sourcePath: scanned.sourcePath });
  }
  const consent = skills.length
    ? `Mirroring ${skills.length} local skill(s) into seat-private hub staging ` +
      `(origin imported, secrets extracted to vault refs, visible to your seat only): ` +
      `${skills.map((entry) => entry.slug).join(", ")}. Opt out with --no-skill-import.`
    : "No local user skills found to mirror.";
  return { skipped: false, count: skills.length, skills, consent };
}

/**
 * Apply the mirror-on-connect pass: reuse the existing sync-skills push machinery to stage the
 * user's local skills as seat-private hub candidates (origin imported, secrets extracted). Serai's
 * own hub-provided skills are excluded. Returns `{ skipped }` when opted out. Idempotent on
 * re-connect (the sync ledger + dedup suppress already-mirrored skills; re-marking seat-private is a
 * no-op update).
 */
export async function runConnectSkillMirror(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  homeDir: string;
  apply: boolean;
  disabled?: boolean;
  now?: string;
} & FlowlyPathOptions): Promise<{ skipped: true; reason: string } | (Awaited<ReturnType<typeof runSyncSkillsCommand>> & { skipped: false })> {
  if (input.disabled === true) {
    return { skipped: true, reason: "--no-skill-import" };
  }
  const result = await runSyncSkillsCommand({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    homeDir: input.homeDir,
    flowlyHome: input.flowlyHome, hermesHome: input.hermesHome,
    apply: input.apply,
    extractSecrets: true,
    markImportedSeatPrivate: true,
    excludeSlugs: SERAI_MIRROR_EXCLUDED_SLUGS,
    now: input.now
  });
  return { ...result, skipped: false };
}
