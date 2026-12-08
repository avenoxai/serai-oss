import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { resolveActorAccess } from "./access.js";
import {
  agentSkillProposalEmbeddingText,
  type SelfServiceResult
} from "./self-service.js";
import { createReceipt, sha256 } from "./receipt.js";
import { extractSecretsFromSkillBody, setWorkspaceSecretOnStore, type SecretMutableStore } from "./secrets.js";
import { findBestExistingSkill, skillForgeDedupThresholds, validateSkillPackage, type PreparedSkillForgeEmbedding, type PreparedSkillForgeEmbeddings } from "./skill-forge.js";
import { reservedSkillSlugRefusal } from "./skills-merge.js";
import { createSkillCandidate, renderSkillMarkdown, slugifySkillName } from "./skills.js";
import { skillDedupeKey, type ImportedSkillCandidate } from "./import-normalize.js";
import { isShippedSkillSlug, shippedSkillCandidateId } from "./skills-manifest.js";
import { skillContentDigest } from "./skill-sync/content-digest.js";
import { skillSyncLedgerId } from "./skill-sync/reconcile.js";
import { recordSkillBodyWrite, skillBodyVersionsFromDataset } from "./skill-body-versions.js";
import type { HubStore } from "./store.js";
import type { AgentSurface, HubDataset, SkillCandidate, SkillPackageValidationFinding, SkillSyncState, ToolCallReceipt, UUID } from "./types.js";

// SKR-16/SKR-12. The canonical digest and the `x-serai:` provenance stamp live in their own
// modules (no import cycle with import-normalize.ts, which must call the digest) and are
// re-exported here so every consumer reaches them through the one skill-sync surface.
export { skillCanonicalBody, skillContentDigest } from "./skill-sync/content-digest.js";
// autoskill-0912 W1. `skill-sync/reconcile.ts` is THE reconciler: six verdicts + import-proposal,
// the per-install ledger key, the trust gate on every hub write, no-op suppression and the
// escalation ceiling. It reaches consumers through this one surface (never `index.ts` directly),
// exactly like the digest and provenance helpers above.
export {
  MATERIALIZABLE_SKILL_STATUSES,
  RECONCILE_COALESCE_WINDOW_MS,
  RECONCILE_ESCALATION_CEILING,
  RECONCILE_MERGE_PROBE_MAX_LINES,
  applyReconcile,
  planReconcile,
  reconcileExpectedParentVersion,
  reconcileLedgerId,
  reconcileParentVersionNumber,
  reconcileRetiredLocalStatus,
  skillApprovedVersionId,
  skillSecretPreflightFinding,
  skillSyncLedgerId,
  wouldThreeWayMergeCleanly,
  type ReconcileAcceptLocal,
  type ReconcileEscalationState,
  type ReconcileIo,
  type ReconcileMaterializeScope,
  type ReconcilePlan,
  type ReconcilePlanItem,
  type ReconcileResult,
  type ReconcileVerdict,
  type ReconcileWrite
} from "./skill-sync/reconcile.js";
export {
  SKILL_PROVENANCE_FRONTMATTER_KEY,
  buildSkillProvenanceStamp,
  readSkillProvenanceStamp,
  skillProvenanceTrustForOrigin,
  stampSkillProvenance,
  stripSkillProvenanceStamp,
  type SkillProvenanceOrigin,
  type SkillProvenanceStamp,
  type SkillProvenanceTrust
} from "./skill-sync/provenance.js";

export type NormalizedSkill = ImportedSkillCandidate;

export type SkillSyncAction =
  | "adopt-local-canonical"
  | "import-proposal"
  | "contribution-proposal"
  | "refresh-local"
  | "conflict"
  | "noop";

export interface SimilarSkillSummary {
  skillId: UUID;
  name: string;
  similarity: number;
  thresholdBand: "duplicate" | "merge-candidate";
  status: SkillCandidate["status"];
}

export interface CanonicalLocalSkill {
  contentSha: string;
  sourcePath: string;
}

export interface SkillSyncPlanItem {
  action: SkillSyncAction;
  slug: string;
  name: string;
  surface: string;
  rootPath: string;
  sourcePath: string;
  contentSha: string;
  hubSkillId?: UUID;
  hubRevision?: number;
  ledger?: SkillSyncState;
  autoApply: boolean;
  reason?: string;
  status: SkillSyncState["status"];
  findings: SkillPackageValidationFinding[];
  similar?: SimilarSkillSummary[];
  canonicalLocal?: CanonicalLocalSkill & { mode: "shipped-bundle" | "explicit-local-modified" };
  localBody?: string;
  hubBody?: string;
  bothBodies?: { local: string; hub: string };
  candidate?: NormalizedSkill;
}

export interface SkillSyncPlan {
  workspaceId: UUID;
  projectId?: UUID;
  now: string;
  items: SkillSyncPlanItem[];
  summary: {
    total: number;
    importProposals: number;
    contributionProposals: number;
    refreshLocal: number;
    conflicts: number;
    autoApply: number;
    queued: number;
    noop: number;
  };
}

export interface SkillSyncApplyResult {
  ledger: SkillSyncState[];
  adoptions: Array<{
    slug: string;
    hubSkillId: UUID;
    hubRevision: number;
    mode: "shipped-bundle" | "explicit-local-modified";
    receipt: ToolCallReceipt;
  }>;
  imports: Array<{
    slug: string;
    decision: SelfServiceResult<SkillCandidate>["decision"];
    reason: string;
    candidate?: SkillCandidate;
    receipt: ToolCallReceipt;
  }>;
  acceptedContributions: Array<{
    slug: string;
    hubSkillId: UUID;
    hubRevision: number;
    receipt: ToolCallReceipt;
  }>;
  receipts: ToolCallReceipt[];
  refreshLocal: Array<{ slug: string; surface: string; sourcePath: string; body: string }>;
  queued: SkillSyncPlanItem[];
  secretExtractions: Array<{
    slug: string;
    sourcePath: string;
    sanitizedBody: string;
    extracted: Array<{ name: string; placeholder: string; contentHash: string }>;
  }>;
}

function hubRevision(skill: SkillCandidate | undefined): number | undefined {
  const version = skill?.draftManifest?.version;
  if (typeof version === "number" && Number.isFinite(version)) return version;
  const parsed = typeof version === "string" ? Number.parseInt(version, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : skill ? 0 : undefined;
}

function rootPathForSkill(skill: NormalizedSkill): string {
  return dirname(skill.sourcePath);
}

function inScope(skill: SkillCandidate, workspaceId: UUID, projectId?: UUID): boolean {
  return skill.workspaceId === workspaceId && (skill.scope === "global" || skill.projectId === projectId);
}

function isLiveHubSkill(skill: SkillCandidate): boolean {
  return skill.status !== "archived" && skill.status !== "deprecated";
}

function findHubSkill(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; slug: string; ledger?: SkillSyncState }): SkillCandidate | undefined {
  if (input.ledger?.hubSkillId) {
    const byId = dataset.skills.find((skill) =>
      skill.id === input.ledger?.hubSkillId &&
      inScope(skill, input.workspaceId, input.projectId) &&
      isLiveHubSkill(skill)
    );
    if (byId) return byId;
  }
  return dataset.skills.find((skill) => inScope(skill, input.workspaceId, input.projectId) && isLiveHubSkill(skill) && slugifySkillName(skill.name) === input.slug);
}

function isTrustAllowlisted(skill: NormalizedSkill): boolean {
  return skill.surface === "claude-code" || skill.surface === "hermes";
}

function trustLevel(skill: NormalizedSkill): "allowlisted" | "unknown" {
  return isTrustAllowlisted(skill) ? "allowlisted" : "unknown";
}

function validateNormalizedSkill(skill: NormalizedSkill): SkillPackageValidationFinding[] {
  const validation = validateSkillPackage({
    name: skill.name,
    description: skill.description,
    content: skill.rawBody,
    trustLevel: trustLevel(skill),
    findings: skill.findings
  });
  // Findings only — `errors`/`warnings` are dropped on the floor here. The body budget therefore
  // reaches the plan (and so the dry-run output, the queued reason, and the persisted evidence)
  // as a severity:"warn" `size-limit` finding, which `blockFindings` cannot gate on. Without it an
  // over-budget skill was invisible in `--dry-run` and landed unremarked on `--apply`.
  //
  // Deduped because the CLI preflight (`apps/cli/src/sync-skills.ts`) already merged its own copy
  // of these findings into `skill.findings`, which are passed back in above and spread through:
  // without this the plan item and the persisted evidence carry every finding twice.
  const seen = new Set<string>();
  return (validation.findings ?? []).filter((finding) => {
    const key = `${finding.kind}:${finding.severity}:${finding.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function blockFindings(findings: SkillPackageValidationFinding[]): SkillPackageValidationFinding[] {
  return findings.filter((finding) => finding.severity === "block");
}

function withSanitizedBody(candidate: NormalizedSkill, sanitizedBody: string, workspaceId: UUID): NormalizedSkill {
  // Same helper `normalizeImportedSkill` uses, so a sanitized body's sha stays comparable with a
  // freshly scanned one — including once the file on disk carries an `x-serai:` stamp.
  const bodySha = skillContentDigest(sanitizedBody);
  return {
    ...candidate,
    rawBody: sanitizedBody,
    bodySha,
    contentSha: bodySha,
    dedupeKey: skillDedupeKey(workspaceId, candidate.slug, bodySha),
    metadata: {
      ...candidate.metadata,
      bodySha,
      contentSha: bodySha,
      secretPlaceholders: true
    }
  };
}

function similarFromPrepared(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  skill: NormalizedSkill;
  preparedQueryEmbedding?: PreparedSkillForgeEmbedding;
  preparedSkillEmbeddings?: PreparedSkillForgeEmbeddings["skillEmbeddings"];
  preparedEmbeddingsLowConfidence?: boolean;
}): SimilarSkillSummary[] {
  const best = findBestExistingSkill({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId ?? "agent_sync",
    surface: "skill",
    task: input.skill.name,
    workflowSummary: input.skill.description,
    correction: input.skill.triggerReason,
    repoConvention: input.skill.rawBody,
    includeArchivedSkills: true,
    preparedQueryEmbedding: input.preparedQueryEmbedding,
    preparedSkillEmbeddings: input.preparedSkillEmbeddings,
    preparedEmbeddingsLowConfidence: input.preparedEmbeddingsLowConfidence
  });
  if (!best || best.similarity < skillForgeDedupThresholds.mergeCandidate) return [];
  return [{
    skillId: best.skill.id,
    name: best.skill.name,
    similarity: Number(best.similarity.toFixed(4)),
    thresholdBand: best.band === "duplicate" ? "duplicate" : "merge-candidate",
    status: best.skill.status
  }];
}

function summarize(plan: Omit<SkillSyncPlan, "summary">): SkillSyncPlan["summary"] {
  return {
    total: plan.items.length,
    importProposals: plan.items.filter((item) => item.action === "import-proposal").length,
    contributionProposals: plan.items.filter((item) => item.action === "contribution-proposal").length,
    refreshLocal: plan.items.filter((item) => item.action === "refresh-local").length,
    conflicts: plan.items.filter((item) => item.action === "conflict").length,
    autoApply: plan.items.filter((item) => item.autoApply).length,
    queued: plan.items.filter((item) => !item.autoApply && item.action !== "noop").length,
    noop: plan.items.filter((item) => item.action === "noop").length
  };
}

// Canonical-root arbiter for multi-root hub-owned skills. When one hub skill is
// materialized into several surface roots, letting EACH root contribute its local body
// back to the hub is last-write-wins oscillation: root A lands → root B is now stale and
// contributes → root A is stale again, forever. Exactly one root is canonical — the one
// the hub last synced from (its `evidence.sync`), else a deterministic name tiebreak so
// the choice is stable across runs — and only it may push a contribution; the siblings
// converge to the hub body instead. Returns undefined when no roots are given.
function canonicalSyncRoot(
  roots: Array<{ surface: string; rootPath: string }>,
  syncEvidence: unknown
): { surface: string; rootPath: string } | undefined {
  if (roots.length === 0) return undefined;
  if (syncEvidence && typeof syncEvidence === "object" && !Array.isArray(syncEvidence)) {
    const record = syncEvidence as Record<string, unknown>;
    const match = roots.find((root) => root.surface === record.surface && root.rootPath === record.rootPath);
    if (match) return match;
  }
  return [...roots]
    .sort((left, right) =>
      `${left.surface}${left.rootPath}`.localeCompare(`${right.surface}${right.rootPath}`)
    )[0];
}

/**
 * @deprecated autoskill-0912 W1 (N2). `skill-sync/reconcile.ts` `planReconcile` is THE planner.
 * This one stays exported and green for ONE release because ~4,900 lines of core + CLI tests pin
 * its JSON shapes (`compactSyncSkillsResult`, the MCP `hub_plan_skill_sync` contract, the
 * `adopt-local-canonical` / near-duplicate / multi-root-arbiter branches), and it is not a thin
 * adapter over `planReconcile` precisely because those shapes cannot be reproduced from the
 * reconciler's verdict set without editing the suites that pin them. What it will NEVER grow is
 * the trust gate, the per-install ledger key, the `resource_versions` append or the escalation
 * ceiling: those live only on the reconciler, so "governed sync" has exactly one path.
 */
export function planSkillSync(input: {
  scanned: NormalizedSkill[];
  dataset: HubDataset;
  workspaceId?: UUID;
  projectId?: UUID;
  actorId?: UUID;
  now: string;
  /** Bulk fork decision: near-duplicates plan as import-proposals instead of conflicts. */
  dedupDecision?: "create-new";
  acceptLocalContributions?: boolean | "self-originated";
  preparedDedup?: Map<string, {
    preparedQueryEmbedding?: PreparedSkillForgeEmbedding;
    preparedSkillEmbeddings?: PreparedSkillForgeEmbeddings["skillEmbeddings"];
    preparedEmbeddingsLowConfidence?: boolean;
  }>;
  canonicalLocalSkills?: Map<string, CanonicalLocalSkill>;
  adoptUnmanaged?: boolean;
}): SkillSyncPlan {
  const workspaceId = input.workspaceId ?? "ws_demo";
  const states = input.dataset.skillSyncStates.filter((state) =>
    state.workspaceId === workspaceId &&
    (state.scope === "global" || state.projectId === input.projectId)
  );
  const ledgerKey = (surface: string, rootPath: string, slug: string) =>
    JSON.stringify([surface, rootPath, slug]);
  const statesByLocation = new Map<string, SkillSyncState>();
  // How many distinct surface roots are known for each slug across this run AND the
  // scoped ledger. A per-surface scan may only see one local root, but a sibling root
  // previously proposed or synced the same hub slug; the canonical-root arbiter must
  // still suppress non-canonical contributions so single-surface syncs cannot re-open
  // last-write-wins oscillation.
  const rootsBySlug = new Map<string, Array<{ surface: string; rootPath: string }>>();
  const addRoot = (slug: string, root: { surface: string; rootPath: string }) => {
    const list = rootsBySlug.get(slug) ?? [];
    if (!list.some((existing) => existing.surface === root.surface && existing.rootPath === root.rootPath)) {
      list.push(root);
    }
    rootsBySlug.set(slug, list);
  };
  for (const state of states) {
    const key = ledgerKey(state.surface, state.rootPath, state.slug);
    // Preserve Array.find's first-match behavior if a damaged legacy ledger contains duplicates.
    if (!statesByLocation.has(key)) statesByLocation.set(key, state);
    addRoot(state.slug, { surface: state.surface, rootPath: state.rootPath });
  }
  for (const skill of input.scanned) {
    addRoot(skill.slug, { surface: skill.surface, rootPath: rootPathForSkill(skill) });
  }

  const items: SkillSyncPlanItem[] = [];
  for (const skill of input.scanned) {
    const rootPath = rootPathForSkill(skill);
    const ledger = statesByLocation.get(ledgerKey(skill.surface, rootPath, skill.slug));
    const hub = findHubSkill(input.dataset, { workspaceId, projectId: input.projectId, slug: skill.slug, ledger });
    const revision = hubRevision(hub);
    const findings = validateNormalizedSkill(skill);
    const blocks = blockFindings(findings);
    const prepared = input.preparedDedup?.get(skill.dedupeKey) ?? input.preparedDedup?.get(skill.slug);
    const similar = similarFromPrepared({
      dataset: input.dataset,
      workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      skill,
      preparedQueryEmbedding: prepared?.preparedQueryEmbedding,
      preparedSkillEmbeddings: prepared?.preparedSkillEmbeddings,
      preparedEmbeddingsLowConfidence: prepared?.preparedEmbeddingsLowConfidence
    });
    const nearDuplicate = similar.length > 0 && (!hub || similar[0]?.skillId !== hub.id);
    const localChanged = !ledger || ledger.contentSha !== skill.contentSha;
    const hubChanged = Boolean(hub && revision !== undefined && ledger?.hubRevision !== undefined && revision > ledger.hubRevision);
    const allowlisted = isTrustAllowlisted(skill);
    const canonicalLocal = input.canonicalLocalSkills?.get(skill.slug);
    const canonicalMatchesLocal = canonicalLocal?.contentSha === skill.contentSha;
    /**
     * W0-4. A closeout that rates a DIVERGED shipped skill now adopts the canonical bundle body
     * under the deterministic `shippedSkillCandidateId` — a pure function of
     * (workspace, project, slug), so only the shipped-adoption path can mint it. The closeout writes
     * no sync ledger row, so the next `hub sync-skills` sees `hub && !ledger` with differing bytes
     * and the slug-collision branch below would brand the hub's OWN canonical copy of this skill as
     * a foreign skill colliding on its slug — permanently, on exactly the installs this adoption
     * exists to serve. The id proves it is the same skill, so recognise it and state the true thing:
     * the LOCAL copy has diverged from the shipped bundle. Still a conflict (the divergence is real
     * and wants repairing) and still `autoApply: false`, so local bytes never reach the hub row.
     */
    const shippedBundleAdoptedHub = Boolean(
      hub &&
      isShippedSkillSlug(skill.slug) &&
      hub.id === shippedSkillCandidateId({
        workspaceId: hub.workspaceId,
        projectId: hub.projectId,
        slug: skill.slug
      })
    );

    // A ledger row whose skill no longer resolves in the hub (or never landed —
    // e.g. a prior apply stranded the import at must_read_similar or a trust
    // block) must not read as "already synced": nothing is in the hub to sync
    // against. Re-enter the import path so the skill gets another chance.
    if (!ledger || !hub) {
      if (!hub && canonicalLocal && (canonicalMatchesLocal || input.adoptUnmanaged === true)) {
        const mode = canonicalMatchesLocal ? "shipped-bundle" : "explicit-local-modified";
        items.push({
          action: "adopt-local-canonical",
          slug: skill.slug,
          name: skill.name,
          surface: skill.surface,
          rootPath,
          sourcePath: skill.sourcePath,
          contentSha: skill.contentSha,
          autoApply: blocks.length === 0,
          reason: blocks.length
            ? "canonical local skill blocked by trust findings"
            : mode === "shipped-bundle"
              ? "unmanaged local skill matches shipped bundle; adopting canonical provenance"
              : "unmanaged local skill differs from shipped bundle; explicit adopt requested",
          status: blocks.length ? "queued" : "local-new",
          findings,
          canonicalLocal: {
            ...canonicalLocal,
            mode
          },
          ledger,
          candidate: skill
        });
        continue;
      }
      if (nearDuplicate && input.dedupDecision !== "create-new") {
        items.push({
          action: "conflict",
          slug: skill.slug,
          name: skill.name,
          surface: skill.surface,
          rootPath,
          sourcePath: skill.sourcePath,
          contentSha: skill.contentSha,
          hubSkillId: hub?.id,
          hubRevision: revision,
          autoApply: false,
          reason: "near-duplicate",
          status: "conflict",
          findings,
          similar,
          localBody: skill.rawBody,
          hubBody: hub ? renderSkillMarkdown(hub) : undefined,
          ledger,
          candidate: skill
        });
        continue;
      }
      // D6 dual-locality: a local skill with NO sync ledger whose slug collides with an existing,
      // DISTINCT hub skill (findHubSkill matched it by slug) whose body differs is a slug/canonicalKey
      // collision between two distinct skills, not a re-sync. Surface it as a conflict (never a silent
      // second-skill fork) so it feeds the gardener near-duplicate improvement source — mirroring the
      // pull-side "local skill exists without sync ledger" conflict. The explicit create-new fork
      // override bypasses this exactly as it bypasses the near-duplicate conflict above. Byte-identical
      // bodies are the same skill missing a ledger (not a collision), so they fall through to the import
      // path where dedup adopts them.
      if (
        hub &&
        !ledger &&
        input.dedupDecision !== "create-new" &&
        skill.contentSha !== skillContentDigest(renderSkillMarkdown(hub))
      ) {
        items.push({
          action: "conflict",
          slug: skill.slug,
          name: skill.name,
          surface: skill.surface,
          rootPath,
          sourcePath: skill.sourcePath,
          contentSha: skill.contentSha,
          hubSkillId: hub.id,
          hubRevision: revision,
          autoApply: false,
          reason: shippedBundleAdoptedHub ? "local-diverged-from-bundle" : "slug-collision",
          status: "conflict",
          findings,
          similar: similar.length ? similar : undefined,
          localBody: skill.rawBody,
          hubBody: renderSkillMarkdown(hub),
          bothBodies: { local: skill.rawBody, hub: renderSkillMarkdown(hub) },
          ledger,
          candidate: skill
        });
        continue;
      }
      const reservedSlug = reservedSkillSlugRefusal(skill.name);
      items.push({
        action: "import-proposal",
        slug: skill.slug,
        name: skill.name,
        surface: skill.surface,
        rootPath,
        sourcePath: skill.sourcePath,
        contentSha: skill.contentSha,
        hubSkillId: hub?.id,
        hubRevision: revision,
        // A local skill named after a `hub skill` sub-verb is never imported: the apply step
        // refuses it, so the plan says so instead of promising an import.
        autoApply: allowlisted && blocks.length === 0 && !reservedSlug,
        reason: blocks.length
          ? "blocked by trust findings"
          : reservedSlug
            ? reservedSlug.reason
            : nearDuplicate
              ? "near-duplicate; create-new fork requested"
              : allowlisted
                ? "allowlisted local root"
                : "queued for non-allowlisted root",
        status: blocks.length || !allowlisted || reservedSlug ? "queued" : "local-new",
        findings,
        similar: nearDuplicate ? similar : undefined,
        ledger,
        candidate: skill
      });
      continue;
    }

    if (localChanged && hubChanged && hub) {
      items.push({
        action: "conflict",
        slug: skill.slug,
        name: skill.name,
        surface: skill.surface,
        rootPath,
        sourcePath: skill.sourcePath,
        contentSha: skill.contentSha,
        hubSkillId: hub.id,
        hubRevision: revision,
        ledger,
        autoApply: false,
        reason: "both local and hub changed",
        status: "conflict",
        findings,
        bothBodies: { local: skill.rawBody, hub: renderSkillMarkdown(hub) },
        candidate: skill
      });
      continue;
    }
    if (localChanged && hub) {
      // Multi-root arbiter: when this hub-owned slug is known under more than one root,
      // only the canonical root may contribute its body back; the rest converge to the
      // hub body (refresh-local) so the skill cannot oscillate between roots.
      const slugRoots = rootsBySlug.get(skill.slug) ?? [];
      if (slugRoots.length > 1) {
        const canonical = canonicalSyncRoot(slugRoots, hub.evidence?.sync);
        const isCanonical = canonical?.surface === skill.surface && canonical?.rootPath === rootPath;
        if (!isCanonical) {
          items.push({
            action: "refresh-local",
            slug: skill.slug,
            name: skill.name,
            surface: skill.surface,
            rootPath,
            sourcePath: skill.sourcePath,
            contentSha: skill.contentSha,
            hubSkillId: hub.id,
            hubRevision: revision,
            ledger,
            autoApply: allowlisted,
            reason: "non-canonical root; converging to canonical hub body (multi-root arbiter)",
            status: "hub-changed",
            findings,
            hubBody: renderSkillMarkdown(hub),
            candidate: skill
          });
          continue;
        }
      }
      items.push({
        action: "contribution-proposal",
        slug: skill.slug,
        name: skill.name,
        surface: skill.surface,
        rootPath,
        sourcePath: skill.sourcePath,
        contentSha: skill.contentSha,
        hubSkillId: hub.id,
        hubRevision: revision,
        ledger,
        autoApply: false,
        reason: "local content changed",
        status: "local-changed",
        findings,
        localBody: skill.rawBody,
        hubBody: renderSkillMarkdown(hub),
        candidate: skill
      });
      continue;
    }
    if (hubChanged && hub) {
      items.push({
        action: "refresh-local",
        slug: skill.slug,
        name: skill.name,
        surface: skill.surface,
        rootPath,
        sourcePath: skill.sourcePath,
        contentSha: skill.contentSha,
        hubSkillId: hub.id,
        hubRevision: revision,
        ledger,
        autoApply: allowlisted,
        reason: "hub revision advanced",
        status: "hub-changed",
        findings,
        hubBody: renderSkillMarkdown(hub),
        candidate: skill
      });
      continue;
    }
    items.push({
      action: "noop",
      slug: skill.slug,
      name: skill.name,
      surface: skill.surface,
      rootPath,
      sourcePath: skill.sourcePath,
      contentSha: skill.contentSha,
      hubSkillId: hub?.id ?? ledger.hubSkillId,
      hubRevision: revision ?? ledger.hubRevision,
      ledger,
      autoApply: false,
      reason: "already synced",
      status: "synced",
      findings,
      candidate: skill
    });
  }
  const base = { workspaceId, projectId: input.projectId, now: input.now, items };
  return { ...base, summary: summarize(base) };
}

/**
 * @deprecated autoskill-0912 W1 (N2). Paired with `planSkillSync`; see its note. `applyReconcile`
 * is the applier that carries the governed write path.
 */
export function applySkillSyncPlan(store: HubStore, plan: SkillSyncPlan, input: {
  actorId: UUID;
  now?: string;
  extractSecrets?: boolean;
  recordSanitizedContentSha?: boolean;
  /**
   * Bulk dedup decision for first-time estate onboarding: sibling skills (e.g. a
   * family of domain skills sharing hub vocabulary) trip must_read_similar against
   * each other, which would strand every import after the first. "create-new"
   * acknowledges the surfaced similar skill ids and intentionally forks, exactly
   * as the per-skill re-call contract requires — the fork still records the
   * acknowledged provenance. Only create-new is supported in bulk; update/abandon
   * stay per-skill decisions.
  */
  dedupDecision?: "create-new";
  acceptLocalContributions?: boolean | "self-originated";
  /**
   * D6 dual-locality custody: when true, every skill freshly imported by this apply is pinned to a
   * seat-private audience marking owned by the acting agent's seat, so an auto-mirrored local skill
   * is visible to its owner seat ONLY until it is explicitly promoted/shared. `maxAudience` is left
   * open so the governed seat-private → crew → workspace promotion ladder still works. Default false
   * keeps existing `hub sync-skills` byte-stable; the mirror-on-connect path opts in.
   */
  markImportedSeatPrivate?: boolean;
  preparedDedup?: Map<string, {
    preparedQueryEmbedding?: PreparedSkillForgeEmbedding;
    preparedSkillEmbeddings?: PreparedSkillForgeEmbeddings["skillEmbeddings"];
    preparedEmbeddingsLowConfidence?: boolean;
  }>;
}): SkillSyncApplyResult {
  const now = input.now ?? plan.now;
  const ledger: SkillSyncState[] = [];
  const adoptions: SkillSyncApplyResult["adoptions"] = [];
  const imports: SkillSyncApplyResult["imports"] = [];
  const acceptedContributions: SkillSyncApplyResult["acceptedContributions"] = [];
  const receipts: ToolCallReceipt[] = [];
  const refreshLocal: SkillSyncApplyResult["refreshLocal"] = [];
  const queued: SkillSyncPlanItem[] = [];
  const secretExtractions: SkillSyncApplyResult["secretExtractions"] = [];

  for (const item of plan.items) {
    let candidate = item.candidate;
    let contentSha = item.contentSha;
    let findings = item.findings;
    if (item.action === "import-proposal" && item.autoApply && candidate && input.extractSecrets === true) {
      const extraction = extractSecretsFromSkillBody({ slug: item.slug, body: candidate.rawBody });
      if (extraction.extracted.length > 0) {
        const sanitizedCandidate = withSanitizedBody(candidate, extraction.sanitizedBody, plan.workspaceId);
        const validation = validateSkillPackage({
          name: sanitizedCandidate.name,
          description: sanitizedCandidate.description,
          content: sanitizedCandidate.rawBody,
          trustLevel: trustLevel(sanitizedCandidate),
          findings: sanitizedCandidate.findings,
          // Asks "is this body SAFE to land", not "is it well-shaped". Letting the size rule
          // answer it meant an over-budget body failed here, the whole extraction block was
          // skipped, and the ORIGINAL secret-bearing body was imported inline instead of vaulted.
          allowOversizedBundle: true
        });
        if (validation.valid) {
          const stored = extraction.extracted.map((secret) => {
            const result = setWorkspaceSecretOnStore(store as HubStore & SecretMutableStore, {
              workspaceId: plan.workspaceId,
              projectId: plan.projectId,
              actorId: input.actorId,
              name: secret.name,
              value: secret.value
            });
            receipts.push(result.receipt);
            return { name: secret.name, placeholder: secret.placeholder, contentHash: result.contentHash };
          });
          secretExtractions.push({
            slug: item.slug,
            sourcePath: item.sourcePath,
            sanitizedBody: extraction.sanitizedBody,
            extracted: stored
          });
          candidate = sanitizedCandidate;
          findings = validation.findings ?? [];
          if (input.recordSanitizedContentSha === true) contentSha = sanitizedCandidate.contentSha;
        }
      }
    }
    if (item.action === "refresh-local" && item.autoApply && item.hubBody) {
      // The ledger records the CANONICAL digest of the hub body. The file the CLI writes carries a
      // provenance stamp on top of exactly these bytes, and `skillContentDigest` strips it, so the
      // next scan of that file reproduces this value instead of reporting a phantom local edit.
      contentSha = skillContentDigest(item.hubBody);
    }
    const state: SkillSyncState = {
      id: item.ledger?.id ?? skillSyncLedgerId({
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        surface: item.surface,
        rootPath: item.rootPath,
        slug: item.slug
      }),
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      scope: plan.projectId ? "project" : "global",
      surface: item.surface,
      rootPath: item.rootPath,
      slug: item.slug,
      contentSha,
      hubSkillId: item.hubSkillId,
      hubRevision: item.hubRevision,
      lastSyncedAt: now,
      status: item.status,
      createdAt: item.ledger?.createdAt ?? now,
      updatedAt: now
    };

    if (item.action === "adopt-local-canonical" && item.autoApply && candidate) {
      const nextRevision = 1;
      const adopted = store.appendSkillCandidate(createSkillCandidate({
        id: item.hubSkillId ?? `skill_${sha256(`${plan.workspaceId}:${plan.projectId ?? "global"}:${item.slug}:canonical-adoption`).slice(0, 24)}`,
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: input.actorId,
        name: candidate.name,
        description: candidate.description,
        triggerReason: candidate.triggerReason,
        status: "active",
        origin: "hub-provided",
        draftContent: candidate.rawBody,
        draftManifest: {
          version: nextRevision,
          provenance: {
            source: "local-canonical-adoption",
            mode: item.canonicalLocal?.mode,
            sourcePath: item.sourcePath,
            shippedSourcePath: item.canonicalLocal?.sourcePath,
            contentHash: item.contentSha,
            shippedContentHash: item.canonicalLocal?.contentSha,
            adoptedAt: now
          }
        },
        evidence: {
          adoptedBy: "hub sync-skills",
          adoption: {
            source: "local-canonical-adoption",
            mode: item.canonicalLocal?.mode,
            actorId: input.actorId,
            surface: item.surface,
            rootPath: item.rootPath,
            sourcePath: item.sourcePath,
            shippedSourcePath: item.canonicalLocal?.sourcePath,
            contentHash: item.contentSha,
            shippedContentHash: item.canonicalLocal?.contentSha,
            adoptedAt: now
          },
          sync: {
            surface: item.surface,
            rootPath: item.rootPath,
            sourcePath: item.sourcePath,
            contentSha: item.contentSha,
            findings: item.findings
          }
        }
      }));
      const receipt = store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: input.actorId,
        toolName: "hub_skill_adopt_local_canonical",
        riskLevel: "write",
        status: "executed",
        completedAt: now,
        input: {
          slug: item.slug,
          skillId: adopted.id,
          surface: item.surface,
          rootPath: item.rootPath,
          sourcePath: item.sourcePath,
          contentSha: item.contentSha,
          mode: item.canonicalLocal?.mode
        },
        outputHash: sha256({
          skillId: adopted.id,
          contentSha: item.contentSha,
          hubRevision: nextRevision,
          mode: item.canonicalLocal?.mode
        })
      }));
      receipts.push(receipt);
      adoptions.push({
        slug: item.slug,
        hubSkillId: adopted.id,
        hubRevision: nextRevision,
        mode: item.canonicalLocal?.mode ?? "shipped-bundle",
        receipt
      });
      ledger.push(store.upsertSkillSyncState({
        ...state,
        hubSkillId: adopted.id,
        hubRevision: nextRevision,
        status: "synced"
      }));
      continue;
    }

    if (item.action === "contribution-proposal") {
      if (input.acceptLocalContributions) {
        const hub = findHubSkill(store.snapshot(), {
          workspaceId: plan.workspaceId,
          projectId: plan.projectId,
          slug: item.slug,
          ledger: item.ledger
        });
        const localBody = item.localBody ?? candidate?.rawBody;
        const syncEvidence = hub?.evidence?.sync;
        const selfOriginated =
          Boolean(syncEvidence) &&
          typeof syncEvidence === "object" &&
          !Array.isArray(syncEvidence) &&
          (syncEvidence as Record<string, unknown>).surface === item.surface &&
          (syncEvidence as Record<string, unknown>).rootPath === item.rootPath;
        const acceptsContribution =
          input.acceptLocalContributions === true ||
          (input.acceptLocalContributions === "self-originated" && selfOriginated);
        if (hub && localBody && acceptsContribution) {
          // acceptLocal must NOT bypass the trust gate or secret handling that the import-proposal
          // path enforces. validateSkillPackage flags both block findings (destructive commands,
          // prompt injection) AND inlined secrets (.valid===false). If the contributed body is
          // already clean, land it. If it is unsafe only because of inlined secrets and
          // extractSecrets is on, pull them into the vault and land the sanitized body once it
          // validates. Otherwise refuse and fall through to the queued / human-review path below.
          const skillName = candidate?.name ?? hub.name;
          const skillDescription = candidate?.description ?? hub.description;
          const skillTrust = candidate ? trustLevel(candidate) : "unknown";
          const baseFindings = candidate?.findings ?? item.findings;
          const rawValidation = validateSkillPackage({
            name: skillName,
            description: skillDescription,
            content: localBody,
            trustLevel: skillTrust,
            findings: baseFindings,
            // Safety gate, not a shape gate: a contribution must not be silently downgraded to
            // "local content changed" merely for being long.
            allowOversizedBundle: true
          });

          let bodyToLand: string | undefined;
          if (rawValidation.valid) {
            bodyToLand = localBody;
          } else if (input.extractSecrets === true) {
            const extraction = extractSecretsFromSkillBody({ slug: item.slug, body: localBody });
            if (extraction.extracted.length > 0) {
              const sanitizedValidation = validateSkillPackage({
                name: skillName,
                description: skillDescription,
                content: extraction.sanitizedBody,
                trustLevel: skillTrust,
                findings: baseFindings,
                // Same branch, same reason: the sanitized body must be allowed to land once the
                // secrets are vaulted, however long it is.
                allowOversizedBundle: true
              });
              if (sanitizedValidation.valid) {
                const stored = extraction.extracted.map((secret) => {
                  const result = setWorkspaceSecretOnStore(store as HubStore & SecretMutableStore, {
                    workspaceId: plan.workspaceId,
                    projectId: plan.projectId,
                    actorId: input.actorId,
                    name: secret.name,
                    value: secret.value
                  });
                  receipts.push(result.receipt);
                  return { name: secret.name, placeholder: secret.placeholder, contentHash: result.contentHash };
                });
                secretExtractions.push({
                  slug: item.slug,
                  sourcePath: item.sourcePath,
                  sanitizedBody: extraction.sanitizedBody,
                  extracted: stored
                });
                bodyToLand = extraction.sanitizedBody;
              }
            }
          }

          if (bodyToLand !== undefined) {
            const previousHubRevision = hubRevision(hub) ?? item.hubRevision ?? 0;
            const nextRevision = previousHubRevision + 1;
            const draftManifest =
              hub.draftManifest && typeof hub.draftManifest === "object" && !Array.isArray(hub.draftManifest)
                ? hub.draftManifest
                : {};
            const updated = store.appendSkillCandidate({
              ...hub,
              draftContent: bodyToLand,
              draftManifest: { ...draftManifest, version: nextRevision },
              evidence: {
                ...hub.evidence,
                latestAcceptedLocalContribution: {
                  acceptedAt: now,
                  actorId: input.actorId,
                  surface: item.surface,
                  rootPath: item.rootPath,
                  sourcePath: item.sourcePath,
                  contentSha: item.contentSha
                }
              },
              updatedAt: now
            });
            const receipt = store.appendReceipt(createReceipt({
              id: randomUUID(),
              workspaceId: plan.workspaceId,
              projectId: plan.projectId,
              actorId: input.actorId,
              toolName: "hub_skill_accept_local",
              riskLevel: "write",
              status: "executed",
              completedAt: now,
              input: {
                slug: item.slug,
                skillId: updated.id,
                surface: item.surface,
                rootPath: item.rootPath,
                sourcePath: item.sourcePath,
                previousContentSha: item.ledger?.contentSha,
                acceptedContentSha: item.contentSha,
                previousHubRevision,
                hubRevision: nextRevision
              },
              outputHash: sha256({
                skillId: updated.id,
                contentSha: item.contentSha,
                hubRevision: nextRevision
              })
            }));
            receipts.push(receipt);
            // adr-skill-body-ledger-v0. This branch is the LIVE `hub sync-skills` push (the
            // reconciler's `converge-hub` is not wired to a surface yet), so it records the accepted
            // body through the same recorder as `hub skill save`: a baseline of the hub row it
            // overwrote when the ledger does not already hold it, then the accepted state, both citing
            // this receipt. Synchronous applier, so the history is the in-process one; on a store
            // that did not hydrate the version facet that only costs a redundant baseline row.
            recordSkillBodyWrite(store, {
              workspaceId: plan.workspaceId,
              projectId: plan.projectId,
              actorId: input.actorId,
              prior: hub,
              written: updated,
              history: skillBodyVersionsFromDataset(store.snapshot(), {
                workspaceId: plan.workspaceId,
                projectId: plan.projectId,
                skillId: hub.id
              }),
              writer: "sync-accept-local",
              changeSummary: `sync-skills accept-local: ${item.slug} from ${item.surface} ${item.rootPath}`,
              sourceReceiptIds: [receipt.id],
              extras: {
                sync: { surface: item.surface, rootPath: item.rootPath, sourcePath: item.sourcePath }
              }
            });
            acceptedContributions.push({
              slug: item.slug,
              hubSkillId: updated.id,
              hubRevision: nextRevision,
              receipt
            });
            ledger.push(store.upsertSkillSyncState({
              ...state,
              hubSkillId: updated.id,
              hubRevision: nextRevision,
              status: "synced"
            }));
            continue;
          }
        }
      }
      ledger.push(store.upsertSkillSyncState({
        ...state,
        contentSha: item.ledger?.contentSha ?? state.contentSha,
        hubSkillId: item.ledger?.hubSkillId ?? state.hubSkillId,
        hubRevision: item.ledger?.hubRevision ?? state.hubRevision,
        lastSyncedAt: item.ledger?.lastSyncedAt ?? state.lastSyncedAt,
        status: "local-changed"
      }));
      queued.push(item);
      continue;
    }
    ledger.push(store.upsertSkillSyncState(state));

    if (item.action === "refresh-local" && item.autoApply && item.hubBody) {
      refreshLocal.push({ slug: item.slug, surface: item.surface, sourcePath: item.sourcePath, body: item.hubBody });
      continue;
    }
    if (item.action !== "import-proposal" || !item.autoApply || !candidate) {
      if (item.action !== "noop") queued.push(item);
      continue;
    }
    // The reserved-slug rung every other skill-row door runs. The plan already withholds
    // `autoApply` for such a name; a plan is caller input, so the apply refuses on its own. Same
    // condition as the other doors: a seat without `write` is answered by `addAgentSkill` itself.
    const reservedSlug = resolveActorAccess(store.snapshot(), plan.workspaceId, input.actorId).permissions.includes("write")
      ? reservedSkillSlugRefusal(candidate.name)
      : undefined;
    if (reservedSlug) {
      // The blocked receipt the other add doors write for this refusal (`appendAddSkillRefusalReceipt`):
      // name, slug, refusal code and finding kinds only, never the body.
      const receipt = store.appendReceipt(createReceipt({
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: input.actorId,
        toolName: "hub_add_skill",
        riskLevel: "write",
        status: "blocked",
        input: { name: candidate.name, slug: reservedSlug.slug },
        metadata: { refusal: reservedSlug.code, kinds: reservedSlug.kinds }
      }));
      imports.push({ slug: item.slug, decision: "block", reason: reservedSlug.reason, receipt });
      receipts.push(receipt);
      continue;
    }
    const prepared = input.preparedDedup?.get(candidate.dedupeKey) ?? input.preparedDedup?.get(item.slug);
    const importArgs = {
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      actorId: input.actorId,
      surface: item.surface as AgentSurface,
      name: candidate.name,
      description: candidate.description,
      triggerReason: candidate.triggerReason,
      draftContent: candidate.rawBody,
      origin: "imported" as const,
      // Passive boundary: this file already exists on disk. The body budget is reported on the
      // plan as a `size-limit` warn finding rather than refusing the import, so `--dry-run` and
      // `--apply` agree and the shipped bundle skills keep importing.
      allowOversizedBundle: true,
      preparedQueryEmbedding: prepared?.preparedQueryEmbedding,
      preparedSkillEmbeddings: prepared?.preparedSkillEmbeddings,
      preparedEmbeddingsLowConfidence: prepared?.preparedEmbeddingsLowConfidence,
      evidence: {
        importedBy: "hub sync-skills",
        ...candidate.metadata,
        sync: {
          surface: item.surface,
          rootPath: item.rootPath,
          sourcePath: item.sourcePath,
          contentSha,
          findings,
          trust: candidate.trustDecision
            ? {
                catalogVersion: candidate.trustDecision.catalogVersion,
                sourceTier: candidate.trustDecision.sourceTier,
                mutationSite: candidate.trustDecision.mutationSite,
                scanVerdict: candidate.trustDecision.scanVerdict,
                action: candidate.trustDecision.action,
                findings: candidate.trustDecision.findings
              }
            : undefined
        }
      }
    };
    let result = store.addAgentSkill({ dataset: store.snapshot(), ...importArgs });
    if (result.decision === "must_read_similar" && input.dedupDecision === "create-new" && result.similar?.length) {
      receipts.push(result.receipt);
      result = store.addAgentSkill({
        dataset: store.snapshot(),
        ...importArgs,
        acknowledgedSimilarSkillIds: result.similar.map((similar) => similar.skillId),
        dedupDecision: "create-new"
      });
    }
    imports.push({
      slug: item.slug,
      decision: result.decision,
      reason: result.reason,
      candidate: result.resource,
      receipt: result.receipt
    });
    receipts.push(result.receipt);
    // Stamp the ledger with the import outcome so a re-run plans truthfully:
    // a created skill links its hubSkillId and reads "synced"; a stranded or
    // blocked import keeps a ledger without hubSkillId, which the planner now
    // treats as not-imported instead of "already synced".
    if (result.resource) {
      ledger[ledger.length - 1] = store.upsertSkillSyncState({
        ...state,
        hubSkillId: result.resource.id,
        status: "synced",
        updatedAt: now
      });
      // D6 seat-private mirror custody: pin the freshly-imported candidate to a seat-private marking
      // owned by the acting agent's seat, so an auto-mirrored local skill is never visible beyond its
      // owner until it is explicitly promoted/shared. Resolve the owner from the acting agent; skip
      // silently when no owner resolves (a seat-private marking requires a seat owner). maxAudience is
      // deliberately left open so the governed promotion ladder can later raise the audience.
      // Idempotent: markResourceAudience updates an existing marking in place on re-mirror.
      if (input.markImportedSeatPrivate === true) {
        const ownerId = resolveActorAccess(store.snapshot(), plan.workspaceId, input.actorId).userId;
        if (ownerId) {
          store.markResourceAudience({
            workspaceId: plan.workspaceId,
            projectId: plan.projectId,
            resourceKind: "skill",
            resourceId: result.resource.id,
            audience: "seat-private",
            seatOwnerId: ownerId,
            createdBy: ownerId,
            now
          });
        }
      }
    }
  }

  if (adoptions.length || imports.length || acceptedContributions.length || refreshLocal.length || queued.length) {
    receipts.push(store.appendReceipt(createReceipt({
      id: randomUUID(),
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      actorId: input.actorId,
      toolName: "hub_sync_skills",
      riskLevel: "write",
      status: "planned",
      input: {
        summary: plan.summary,
        adoptions: adoptions.length,
        appliedImports: imports.length,
        acceptedContributions: acceptedContributions.length,
        refreshLocal: refreshLocal.length,
        queued: queued.length
      }
    })));
  }

  return { ledger, adoptions, imports, acceptedContributions, receipts, refreshLocal, queued, secretExtractions };
}

export function skillSyncEmbeddingText(skill: NormalizedSkill): string {
  return agentSkillProposalEmbeddingText({
    name: skill.name,
    description: skill.description,
    triggerReason: skill.triggerReason,
    draftContent: skill.rawBody,
    evidence: skill.metadata
  });
}
