import { join } from "node:path";
import {
  createShippedSkillCandidate,
  createSkillCandidate,
  evaluateHookEvent,
  isShippedSkillSlug,
  normalizeImportedSkill,
  skillCanonicalBody,
  skillContentDigest,
  slugifySkillName,
  type BenchTraceCollector,
  type HookEvaluation,
  type HookEvaluationOptions,
  type HubDataset,
  type ImportedSkillCandidate,
  type ScannedSkill,
  type SkillCandidate,
  type SkillLayout,
  type UUID
} from "@serai/core";
import { scanImportableSkills, scanRepoLocalSkills } from "./import-scan.js";
import { defaultRepoRoot, loadAllSkillPackages, readSkillLayout } from "./onboard.js";

const LOCAL_OUTCOME_SKILL_ID_PREFIX = "local_outcome_";

/**
 * Provenance marker stamped on the materialized candidate's evidence so a closeout verdict
 * for a locally-present skill is auditable back to where the body was scanned from:
 *  - `local-file-outcome-overlay`: a homeDir surface root (~/.claude/skills, ~/.agents/skills, …).
 *  - `repo-local`: `<boundRepo>/.agents/skills/<slug>/SKILL.md` — committed repo procedural memory
 *    that a fleet-lane / detached-worktree session would otherwise fail to resolve.
 */
type LocalOutcomeSkillSource = "local-file-outcome-overlay" | "repo-local";

/**
 * The narrow write seam the overlay needs to make a shipped bundle skill durable. `HubStore`
 * satisfies it structurally; the parameter stays optional so a caller with only a snapshot
 * (tests, read-only probes) keeps the previous strip-everything behaviour rather than emitting
 * usage/outcome rows that reference a skill id nothing in the catalog resolves.
 */
export interface ShippedSkillAdoptionStore {
  appendSkillCandidate(skill: SkillCandidate): SkillCandidate;
}

/** Why a rated shipped slug was NOT adopted. Surfaced on the evaluation for audit. */
export type ShippedSkillAdoptionSkipReason =
  | "bundle-digest-unavailable"
  | "bundle-bytes-mismatch"
  | "trust-blocked"
  | "no-durable-store"
  | "store-refused";

/**
 * A shipped skill whose INSTALLED bytes differ from the bundle. Recorded on the adopted row's
 * evidence so a later reader can tell a byte-identical adoption from a divergent one without
 * re-reading either file.
 */
export interface ShippedSkillLocalDivergence {
  localSha: string;
  bundleSha: string;
  path: string;
}

export interface ShippedSkillAdoptionAudit {
  adopted: Array<{
    slug: string;
    skillId: string;
    contentSha: string;
    localDivergence?: ShippedSkillLocalDivergence;
  }>;
  skipped: Array<{ slug: string; reason: ShippedSkillAdoptionSkipReason; detail?: string }>;
}

/**
 * SKR-6. Materialized skills come in three flavours and only one of them may reach persistence:
 *  - `shipped`: one of Serai's OWN bundle skills whose trust decision is block-free and whose
 *    CONTENT comes from the bundle — either because the on-disk bytes already hash to the bundle
 *    digest, or (W0-4) because the bytes diverged and the canonical bundle body was substituted.
 *    These get a STABLE hub id (`shippedSkillCandidateId`) and, when a durable store is supplied,
 *    an idempotent hub row — after which their outcome/usage/attribution rows persist normally.
 *  - `local`: an arbitrary user/repo skill the hub does not own. Synthetic per-content-hash
 *    `local_outcome_` id, still stripped before persistence.
 *  - a shipped SLUG carrying UNTRUSTED bytes: treated exactly like `local`.
 *    The slug allowlist is not a trust proof — the bundle hash is (`skill-sync.ts` adopts only on
 *    `canonicalMatchesLocal`). Without this, any writable `<cwd>/.agents/skills/serai-memory/SKILL.md`
 *    would become an `origin: "hub-provided"`, `status: "active"` workspace row hydrated into every
 *    later session — the custody inversion `SERAI_MIRROR_EXCLUDED_SLUGS` exists to prevent. W0-4
 *    keeps that custody rule intact by never letting the LOCAL bytes become the row's content: a
 *    divergent installation adopts the bundle body, and only after a stricter trust gate.
 */
interface MaterializedLocalOutcomeSkills {
  shipped: SkillCandidate[];
  local: SkillCandidate[];
  skipped: ShippedSkillAdoptionAudit["skipped"];
}

export interface ShippedBundleDigest {
  contentSha: string;
  sourcePath: string;
  /**
   * The bundle's own `SKILL.md` bytes. Carried alongside the digest (the package loader already
   * read them, so this costs no extra I/O) because W0-4 adopts a DIVERGENT installation under the
   * canonical body: the digest alone can say "these bytes are wrong" but not "here are the right
   * ones". Optional so a caller constructing a digest map by hand — `canonicalLocalSkills`'s
   * narrower return type, tests — stays valid.
   */
  body?: string;
}

/**
 * The canonical content digest of each shipped `SKILL.md` as it ships in the CLI's OWN
 * installation — the single map behind BOTH the lazy closeout adoption path here and
 * `canonicalLocalSkills()` in `sync-skills.ts`, which now delegates to it (SKR-16). Two copies of
 * this map is exactly how the two digests drifted apart in the first place.
 *
 * `repoRoot` defaults to `defaultRepoRoot()` and production callers MUST leave it defaulted —
 * never the session's `repoRoot`/`payload.cwd`, which is attacker-influenced: sourcing the
 * "canonical" digest from the same tree that supplies the candidate body would compare a file
 * against itself and prove nothing. The parameter exists so a test can point at a fixture bundle.
 *
 * Fail-closed: a CLI running outside a checkout yields an empty map and therefore adopts nothing.
 */
export function shippedBundleDigests(repoRoot?: string, layout: SkillLayout = "flat"): Map<string, ShippedBundleDigest> {
  const digests = new Map<string, ShippedBundleDigest>();
  try {
    const root = repoRoot ?? defaultRepoRoot();
    for (const skill of loadAllSkillPackages(root, layout)) {
      const skillMd = skill.files.find((file) => file.relPath === "SKILL.md");
      if (!skillMd) continue;
      digests.set(slugifySkillName(skill.slug), {
        // MUST be the shared `skillContentDigest`, which hashes `stableJson(strippedBody)` — for a
        // string that is `JSON.stringify(s)`, NOT the raw bytes. `normalizeImportedSkill` derives
        // `contentSha` through the same helper, so the two sides are equal by construction. The
        // previous `createHash("sha256").update(content)` in `canonicalLocalSkills()` hashed raw
        // bytes and could therefore NEVER equal a scanned candidate's sha.
        contentSha: skillContentDigest(skillMd.content),
        sourcePath: join(root, ".agents", "skills", skill.slug, "SKILL.md"),
        body: skillMd.content
      });
    }
  } catch {
    return new Map();
  }
  return digests;
}

/** What to do with a rated shipped slug: adopt it as-is, adopt it under the bundle body, or refuse. */
export type ShippedAdoptionVerdict =
  | { kind: "adopt" }
  | ({ kind: "adopt-bundle-body" } & ShippedSkillLocalDivergence)
  | { kind: "refuse"; reason: ShippedSkillAdoptionSkipReason; detail?: string };

/**
 * The adoption gate for a rated shipped slug.
 *
 * Until W0-4 a byte mismatch was a flat refusal, and on a real machine that made the closeout
 * rating gate a no-op write: `serai-agent-bootstrap` and `serai-codex-fleet` both diverge from the
 * bundle on the operator's install, so the Stop hook demanded verdicts for exactly those two slugs
 * and then stripped the rows it had just demanded (see `stripLocalOutcomePersistence`). The
 * divergence is real information, but it is information about the INSTALLED FILE — it says nothing
 * about whether the agent's helped/misled verdict on that skill is worth keeping.
 *
 * So a mismatch now adopts under the CANONICAL BUNDLE BODY (same deterministic
 * `shippedSkillCandidateId`, so `hub sync-skills --apply` still converges on one row) and records
 * the divergence on the row's evidence. Custody is unchanged: the local bytes never become the
 * row's content.
 *
 * Three ordered conditions, none redundant:
 *  1. No bundle digest → refuse. Without the canonical side there is neither a proof nor a body to
 *     substitute, and a CLI outside a checkout must adopt nothing.
 *  2. Trust blocked (`allowed === false`, or a block-severity finding) → refuse, as before.
 *  3. Bytes match → adopt as-is. Bytes differ → adopt the bundle body, but ONLY if the local scan
 *     is verdict-`clean`. That is deliberately STRICTER than the block-free gate above: with no
 *     byte proof, "merely allowed" is not enough. A hostile body under a shipped slug scans
 *     `dangerous` while still being `allowed` (the trust catalog records rather than blocks
 *     allowlisted sources), so this clause — not the byte match — is what refuses it now.
 */
export function shippedAdoptionVerdict(
  candidate: ImportedSkillCandidate,
  digest: { contentSha: string } | undefined
): ShippedAdoptionVerdict {
  if (!digest) return { kind: "refuse", reason: "bundle-digest-unavailable" };
  const trust = candidate.trustDecision;
  const blocked = candidate.findings.filter((finding) => finding.severity === "block");
  // Finding KINDS only — a finding message can quote the offending body, and this string lands in
  // durable hook-event metadata.
  const trustDetail = (): string =>
    [trust?.scanVerdict, ...blocked.map((finding) => finding.kind)].filter(Boolean).join(",") || "blocked";
  if (trust?.allowed === false || blocked.length > 0) {
    return { kind: "refuse", reason: "trust-blocked", detail: trustDetail() };
  }
  if (digest.contentSha === candidate.contentSha) return { kind: "adopt" };
  if (trust?.scanVerdict !== "clean") {
    return { kind: "refuse", reason: "trust-blocked", detail: trustDetail() };
  }
  return {
    kind: "adopt-bundle-body",
    localSha: candidate.contentSha,
    bundleSha: digest.contentSha,
    path: candidate.sourcePath
  };
}

/**
 * Re-derive a shipped skill's candidate from the BUNDLE's own bytes, for the divergence path.
 *
 * The row must describe the content it carries, so name/description/trigger/contentSha all come
 * from re-normalizing the bundle body rather than from the divergent local file — otherwise a
 * later `renderSkillMarkdown` would not round-trip to the stored `contentSha`.
 *
 * Fail-closed at every step: no captured body, an unparseable body, a slug that no longer matches,
 * or a bundle body that fails the gate on its OWN terms all return undefined, and the caller then
 * treats the slug exactly as it did before W0-4 (overlay-only, rows stripped).
 */
function canonicalBundleCandidate(input: {
  slug: string;
  surface: ScannedSkill["surface"];
  digest: ShippedBundleDigest | undefined;
  workspaceId: UUID;
  now?: string;
}): ImportedSkillCandidate | undefined {
  const digest = input.digest;
  if (!digest?.body) return undefined;
  const result = normalizeImportedSkill({
    scanned: {
      surface: input.surface,
      dirName: input.slug,
      sourcePath: digest.sourcePath,
      realpath: digest.sourcePath,
      rawBody: digest.body
    },
    workspaceId: input.workspaceId,
    now: input.now
  });
  if (!result.ok) return undefined;
  if (result.candidate.slug !== input.slug) return undefined;
  if (shippedAdoptionVerdict(result.candidate, digest).kind !== "adopt") return undefined;
  return result.candidate;
}

function materializedLocalOutcomeSkills(input: {
  homeDir: string;
  repoRoot?: string;
  workspaceId: UUID;
  projectId?: UUID;
  existingSlugs: Set<string>;
  now?: string;
}): MaterializedLocalOutcomeSkills {
  // homeDir surfaces first so an already-resolvable skill keeps its homeDir provenance; the
  // bound repo's `.agents/skills` fills the gap for slugs present ONLY in the checkout.
  const taggedScans: Array<{ scanned: ScannedSkill; source: LocalOutcomeSkillSource }> = [
    ...scanImportableSkills(input.homeDir).map((scanned) => ({ scanned, source: "local-file-outcome-overlay" as const })),
    ...(input.repoRoot ? scanRepoLocalSkills(input.repoRoot).map((scanned) => ({ scanned, source: "repo-local" as const })) : [])
  ];
  // Dedupe by slug across both origins AND against hub-registered skills (existingSlugs), so a
  // repo skill that is also symlinked into homeDir is materialized once, not twice. A shipped
  // slug that already has a hub row is claimed here too, so adoption never runs twice.
  const claimedSlugs = new Set(input.existingSlugs);
  const materialized: MaterializedLocalOutcomeSkills = { shipped: [], local: [], skipped: [] };
  const digestsByLayout = new Map<SkillLayout, Map<string, ShippedBundleDigest>>();
  for (const { scanned, source } of taggedScans) {
    const result = normalizeImportedSkill({ scanned, workspaceId: input.workspaceId, now: input.now });
    if (!result.ok) continue;
    if (claimedSlugs.has(result.candidate.slug)) continue;
    claimedSlugs.add(result.candidate.slug);
    if (isShippedSkillSlug(result.candidate.slug)) {
      // Lazily loaded: only a closeout that actually rates a shipped slug pays the bundle read,
      // and it is re-read per closeout so an operator `hub update` is picked up without a restart.
      const layout = source === "repo-local" ? "flat" : readSkillLayout(input.homeDir);
      let digests = digestsByLayout.get(layout);
      if (!digests) { digests = shippedBundleDigests(undefined, layout); digestsByLayout.set(layout, digests); }
      const digest = digests.get(result.candidate.slug);
      const verdict = shippedAdoptionVerdict(result.candidate, digest);
      // A divergent installation is adopted under the bundle's OWN body, re-normalized through the
      // same importer so the row's name/description/trigger and contentSha all describe the bytes
      // it actually carries. If the bundle body cannot be re-derived (no body captured, or it fails
      // its own gate) the adoption is abandoned rather than guessed at.
      const canonical = verdict.kind === "adopt-bundle-body"
        ? canonicalBundleCandidate({
            slug: result.candidate.slug,
            surface: scanned.surface,
            digest,
            workspaceId: input.workspaceId,
            now: input.now
          })
        : undefined;
      const adoptable = verdict.kind === "adopt" ? result.candidate : canonical;
      if (adoptable) {
        const adopted = createShippedSkillCandidate({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          slug: result.candidate.slug,
          name: adoptable.name,
          description: adoptable.description,
          triggerReason: adoptable.triggerReason,
          // The digest verifies this body only; the editable local stamp carries no authority.
          body: skillCanonicalBody(adoptable.rawBody),
          contentSha: adoptable.contentSha,
          sourcePath: adoptable.sourcePath,
          surface: scanned.surface,
          adoptedBy: `hub closeout (${source})`,
          adoptedAt: input.now ?? new Date().toISOString()
        });
        materialized.shipped.push(verdict.kind === "adopt-bundle-body"
          ? {
              ...adopted,
              evidence: {
                ...adopted.evidence,
                localDivergence: {
                  localSha: verdict.localSha,
                  bundleSha: verdict.bundleSha,
                  path: verdict.path
                } satisfies ShippedSkillLocalDivergence
              }
            }
          : adopted);
        continue;
      }
      materialized.skipped.push(verdict.kind === "refuse"
        ? { slug: result.candidate.slug, reason: verdict.reason, ...(verdict.detail ? { detail: verdict.detail } : {}) }
        : { slug: result.candidate.slug, reason: "bundle-bytes-mismatch", detail: "bundle body unavailable for substitution" });
      // Fall through: the verdict still RESOLVES (so the closeout gate is unchanged), it just
      // rides the synthetic id and is stripped before persistence, exactly as before SKR-6.
    }
    materialized.local.push(createSkillCandidate({
      id: `${LOCAL_OUTCOME_SKILL_ID_PREFIX}${slugifySkillName(result.candidate.slug)}_${result.candidate.contentSha.slice(0, 12)}`,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      name: result.candidate.name,
      description: result.candidate.description,
      triggerReason: result.candidate.triggerReason,
      status: "active",
      origin: "hub-provided",
      draftContent: result.candidate.rawBody,
      evidence: {
        source,
        sourcePath: result.candidate.sourcePath,
        contentHash: result.candidate.contentSha
      }
    }));
  }
  return materialized;
}

/**
 * Adopt the shipped bundle skills this closeout needs as durable hub rows. Idempotent: the id is
 * deterministic per (workspace, project, slug) and `appendSkillCandidate` upserts by id, so a
 * second closeout — or a later `hub sync-skills --apply`, which mints the SAME id — updates the
 * one row instead of forking a second candidate.
 *
 * Fail-open per skill: a store that refuses one adoption (canonical-key collision with a live
 * candidate the hydrated snapshot did not show) must not fail the closeout. The unadopted skill
 * simply stays overlay-only and its rows are stripped, exactly as before.
 */
export function adoptShippedBundleSkills(input: {
  store: ShippedSkillAdoptionStore;
  candidates: readonly SkillCandidate[];
  skipped?: ShippedSkillAdoptionAudit["skipped"];
}): Set<string> {
  const adoptedIds = new Set<string>();
  for (const candidate of input.candidates) {
    try {
      input.store.appendSkillCandidate(candidate);
      adoptedIds.add(candidate.id);
    } catch (error) {
      // Leave this skill overlay-only; its rating still counts toward the closeout gate.
      input.skipped?.push({
        slug: slugifySkillName(candidate.name),
        reason: "store-refused",
        detail: error instanceof Error ? error.message.slice(0, 200) : "unknown"
      });
    }
  }
  return adoptedIds;
}

/**
 * Drop the durable rows of every MATERIALIZED skill that did not become a hub row.
 *
 * Narrowed for SKR-6: it used to strip by the `local_outcome_` id prefix, which caught every
 * Serai-shipped skill (they were the only slugs guaranteed to have no hub row) and threw away the
 * outcome evidence for the skills every session loads. Now it strips exactly the overlay-minted
 * ids that were NOT adopted — arbitrary local skills always, shipped skills whenever the bundle
 * byte-match, the trust gate, or the durable store was missing. Real hub rows are never touched,
 * and `applied` / `ignored` stay untouched so the closeout enforcement gate sees the same inputs
 * it always did.
 */
function stripLocalOutcomePersistence(
  evaluation: HookEvaluation,
  materializedIds: ReadonlySet<string>,
  adoptedIds: ReadonlySet<string>
): HookEvaluation {
  const unpersistable = (skillId: string): boolean => materializedIds.has(skillId) && !adoptedIds.has(skillId);
  // DEC0924-C-NEW-2: the observed closeout's own evidence rows name loaded skills too, so a
  // materialized-but-unadopted skill must not reach the hub through them either.
  if (evaluation.observedSkillEvidence) {
    const kept = evaluation.observedSkillEvidence.filter((event) => !unpersistable(event.skillId));
    evaluation.observedSkillEvidence = kept.length > 0 ? kept : undefined;
  }
  if (!evaluation.skillOutcomeSummary) return evaluation;
  evaluation.skillOutcomeSummary = {
    ...evaluation.skillOutcomeSummary,
    records: evaluation.skillOutcomeSummary.records.filter((record) => !unpersistable(record.skillId)),
    events: evaluation.skillOutcomeSummary.events.filter((event) => !unpersistable(event.skillId)),
    attributionEvents: evaluation.skillOutcomeSummary.attributionEvents.filter((event) => !unpersistable(event.skillId))
  };
  return evaluation;
}

/**
 * Stamp what was adopted and what was refused onto the hook event, so a durable write made from
 * a closeout is auditable after the fact. Only written when there is something to say.
 */
function stampAdoptionAudit(evaluation: HookEvaluation, audit: ShippedSkillAdoptionAudit): HookEvaluation {
  if (audit.adopted.length === 0 && audit.skipped.length === 0) return evaluation;
  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    shippedSkillAdoption: audit
  };
  return evaluation;
}

export function evaluateHookWithLocalSkillOutcomeOverlay(input: {
  dataset: HubDataset;
  hookInput: Parameters<typeof evaluateHookEvent>[1];
  homeDir: string;
  /** Bound-repo checkout root; when set, `<repoRoot>/.agents/skills` is scanned too. */
  repoRoot?: string;
  /**
   * Runtime store. Supplied by the live closeout verbs so a rated shipped bundle skill can be
   * adopted as a hub row and its evidence persisted. Omitted → no adoption, and every
   * materialized skill's durable rows are stripped (the pre-SKR-6 behaviour).
   */
  store?: ShippedSkillAdoptionStore;
  benchTrace?: BenchTraceCollector;
  /**
   * Evaluation options the caller resolved for this closeout. LOAD-REGRESSION-0925 F2: carries the
   * lagging-store session overlay, so a rated closeout's observed-evidence read is the same union
   * the unrated path gets (and fails closed the same way).
   */
  hookOptions?: Pick<HookEvaluationOptions, "sessionCloseoutOverlay">;
}): HookEvaluation | undefined {
  if (!input.hookInput.skillOutcomes || (input.hookInput.eventName !== "Stop" && input.hookInput.eventName !== "PreCompact")) {
    return undefined;
  }
  const existingSlugs = new Set(input.dataset.skills.map((skill) => slugifySkillName(skill.name)));
  const { shipped, local, skipped } = materializedLocalOutcomeSkills({
    homeDir: input.homeDir,
    repoRoot: input.repoRoot,
    workspaceId: input.hookInput.workspaceId,
    projectId: input.hookInput.projectId,
    existingSlugs
  });
  const overlaySkills = [...shipped, ...local];
  if (overlaySkills.length === 0) return undefined;
  if (!input.store) {
    for (const candidate of shipped) {
      skipped.push({ slug: slugifySkillName(candidate.name), reason: "no-durable-store" });
    }
  }
  const adoptedIds = input.store && shipped.length > 0
    ? adoptShippedBundleSkills({ store: input.store, candidates: shipped, skipped })
    : new Set<string>();
  const materializedIds = new Set(overlaySkills.map((skill) => skill.id));
  const audit: ShippedSkillAdoptionAudit = {
    adopted: shipped
      .filter((candidate) => adoptedIds.has(candidate.id))
      .map((candidate) => {
        const localDivergence = candidate.evidence?.localDivergence as ShippedSkillLocalDivergence | undefined;
        return {
          slug: slugifySkillName(candidate.name),
          skillId: candidate.id,
          contentSha: String((candidate.evidence?.adoption as { contentHash?: string } | undefined)?.contentHash ?? ""),
          // A durable adoption made from a DIVERGENT installation is auditable as such: the audit
          // says which bytes were on disk and which bytes were stored.
          ...(localDivergence ? { localDivergence } : {})
        };
      }),
    skipped
  };
  return stampAdoptionAudit(
    stripLocalOutcomePersistence(
      evaluateHookEvent({
        ...input.dataset,
        skills: [...input.dataset.skills, ...overlaySkills],
        skillUsage: [...input.dataset.skillUsage],
        skillOutcomeEvents: [...input.dataset.skillOutcomeEvents],
        skillAttributionEvents: [...input.dataset.skillAttributionEvents]
      }, input.hookInput, {
        ...(input.hookOptions ?? {}),
        ...(input.benchTrace ? { benchTrace: input.benchTrace } : {})
      }),
      materializedIds,
      adoptedIds
    ),
    audit
  );
}
