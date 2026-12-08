// skills.continuous-learning.v1 — D2 store-side ANN retrieval + candidate sourcing.
//
// Two pure primitives that let the skill loop scale past a fully-hydrated in-memory
// catalog WITHOUT resurrecting the removed TypeScript SQL string builder (commit
// 28769cad "remove stale hybrid retrieval SQL builder"): store-side SQL execution lives
// in a Supabase RPC; TypeScript only *calls* it. These helpers are the non-Supabase side:
//
//   1. searchSkillCandidatesByEmbedding — the cosine scan the in-memory / JSONL stores run
//      as their `searchSkillsByEmbedding` implementation (small catalogs, byte-stable). It
//      enforces the SAME space guard as guardedCosineSimilarity: a query vector only ranks
//      skills whose embedding lives in its exact provider/model/inputVersion/dims space, so
//      cross-space vectors are never compared (they surface as `comparable:false`). Identity is
//      canonicalized on read (`canonicalSkillEmbeddingMetadata`), so this scan and the Supabase
//      RPC agree on which rows are in-space even for non-canonical stored model echoes.
//   2. narrowSkillCandidatePool — turns a candidate pool into union(lexical prefilter top-K,
//      ANN top-K, loaded skills), capped at `skillForge.annCandidateLimit`, feeding the
//      EXISTING hint/dedup scorers unchanged. A pool already within the cap (and no ANN
//      augmentation) is returned as-is, so small-catalog scoring stays byte-identical.
import { canonicalSkillEmbeddingMetadata, guardedCosineSimilarity } from "./embeddings.js";
import { inScope } from "./internal.js";
import { slugifySkillName } from "../skills.js";
import { knobNumber } from "../tuning/accessors.js";
import type { SearchSkillsByEmbeddingInput } from "../contracts/repositories.js";
import type { SkillCandidate, SkillEmbeddingMetadata, UUID } from "../types.js";
import type { HubTuning } from "../tuning/types.js";

/** Resolve the ANN top-K, clamped to the tuning cap so a caller can never drive an unbounded scan. */
export function resolveSkillEmbeddingSearchLimit(limit: number | undefined, tuning?: HubTuning): number {
  const cap = Math.max(1, Math.floor(knobNumber("skillForge.annCandidateLimit", tuning)));
  if (limit === undefined) return cap;
  const requested = Math.floor(limit);
  if (!Number.isFinite(requested) || requested < 1) return 1;
  return Math.min(requested, cap);
}

function withinSearchStatus(skill: SkillCandidate, includeArchived: boolean | undefined): boolean {
  if (includeArchived) return true;
  return skill.status !== "archived" && skill.status !== "deprecated";
}

// Strict embedding-space equality — the exact filter the Supabase RPC enforces in SQL. Unlike
// guardedCosineSimilarity (which is permissive when EITHER side's metadata is absent so legacy
// vectors can still be compared on shape), the ANN search must PROVE a row is in the query's space:
// a row with no metadata, or any differing provider/model/inputVersion/dims, is excluded so a
// remote-space query never ranks a legacy or metadata-less vector.
//
// Backend parity (G23, 2026-08-15): both sides of this comparison are canonicalized ON READ by
// the caller (`searchSkillCandidatesByEmbedding`), matching the Supabase path — which canonicalizes
// the query model through `canonicalEmbeddingModelForSpace` before handing it to the RPC, over rows
// canonicalized on write. Comparing canonical-to-canonical is what makes the two backends select
// the SAME rows: a hand-written or legacy JSONL row carrying a non-canonical model echo (e.g.
// `openai/text-embedding-3-small` where the stored form is bare `text-embedding-3-small`) is now
// found by this scan exactly as its canonical twin is, instead of being invisible locally while the
// same row post-persist matched on Supabase.
function inQueryEmbeddingSpace(
  meta: SkillEmbeddingMetadata | undefined,
  query: SkillEmbeddingMetadata
): boolean {
  return Boolean(
    meta
    && meta.provider === query.provider
    && meta.model === query.model
    && meta.inputVersion === query.inputVersion
    && meta.dims === query.dims
  );
}

/**
 * In-memory / JSONL implementation of `searchSkillsByEmbedding`: rank the local catalog by
 * cosine similarity to the query embedding, ascending distance (highest similarity first).
 *
 * Filters, applied before ranking, mirror the Supabase RPC exactly:
 *  - scope: workspace match + global-or-matching-project (`inScope`);
 *  - status: excludes `archived`/`deprecated` unless `includeArchived`;
 *  - never returns duplicate-tombstoned rows (`duplicateOf`);
 *  - SPACE: `guardedCosineSimilarity` declines any skill whose embedding metadata does not
 *    match the query's (provider/model/inputVersion/dims) — cross-space rows are dropped, not
 *    scored as 0. Missing-vector rows are dropped the same way. Both sides of that match are
 *    canonicalized on read, so a stored non-canonical model echo ranks exactly like its canonical
 *    twin — the parity that keeps this scan and the Supabase RPC selecting the same rows.
 */
export function searchSkillCandidatesByEmbedding(
  skills: readonly SkillCandidate[],
  input: SearchSkillsByEmbeddingInput,
  tuning?: HubTuning
): SkillCandidate[] {
  if (!input.queryEmbedding?.length) return [];
  const limit = resolveSkillEmbeddingSearchLimit(input.limit, tuning);
  // Canonicalize the query space ONCE, and each row's space as it is loaded, so the space guard and
  // the cosine guard both compare canonical-to-canonical — the same identity the Supabase seam uses
  // on write and at the RPC query. Canonicalization is idempotent, so an already-canonical row is
  // returned by reference and this stays a no-op for every producer-built metadata.
  const queryMetadata = canonicalSkillEmbeddingMetadata(input.queryEmbeddingMetadata);
  return skills
    .filter((skill) => inScope(skill, input.workspaceId, input.projectId))
    .filter((skill) => withinSearchStatus(skill, input.includeArchived))
    .filter((skill) => !skill.duplicateOf)
    .map((skill) => ({
      skill,
      metadata: skill.embeddingMetadata ? canonicalSkillEmbeddingMetadata(skill.embeddingMetadata) : undefined
    }))
    .filter((entry) => inQueryEmbeddingSpace(entry.metadata, queryMetadata))
    .map(({ skill, metadata }) => ({
      skill,
      guarded: guardedCosineSimilarity({
        left: input.queryEmbedding,
        right: skill.embedding,
        leftMetadata: queryMetadata,
        rightMetadata: metadata
      })
    }))
    .filter((entry) => entry.guarded.comparable)
    .sort((left, right) => right.guarded.similarity - left.guarded.similarity || left.skill.id.localeCompare(right.skill.id))
    .slice(0, limit)
    .map((entry) => entry.skill);
}

export interface NarrowSkillCandidatePoolOptions {
  /** Overall candidate-set cap (typically knobNumber("skillForge.annCandidateLimit")). */
  cap: number;
  /**
   * ANN top-K from `searchSkillsByEmbedding`. May include skills the local `pool` never
   * hydrated (at thousands-scale) — those are merged in so the scorer can see them. Always
   * retained past the cap.
   */
  annCandidates?: readonly SkillCandidate[];
  /** Loaded skill names (any alias form): always retained past the cap, matched by slug. */
  keepSlugs?: readonly string[];
  /** Lexical relevance for the prefilter arm; higher scores fill the remaining budget first. */
  lexicalScore?: (skill: SkillCandidate) => number;
}

/**
 * Candidate sourcing for the hint/dedup pipelines (D2): union(lexical prefilter top-K, ANN
 * top-K, loaded skills), capped, feeding the EXISTING scorers unchanged.
 *
 * Byte-stable small-catalog contract: when there is no ANN augmentation and the pool already
 * fits under the cap, the input array is returned by reference (same order, same elements), so
 * a downstream `.map`/scorer produces byte-identical output to the pre-scaling path. Narrowing
 * only engages once the merged set exceeds the cap; the result preserves merged (pool-first)
 * order so the scorer's index-based tie-break stays deterministic.
 */
export function narrowSkillCandidatePool(
  pool: SkillCandidate[],
  options: NarrowSkillCandidatePoolOptions
): SkillCandidate[] {
  const cap = Math.max(0, Math.floor(options.cap));
  const ann = options.annCandidates ?? [];

  // Identity fast-path: nothing to add and the pool already fits → same array, byte-stable.
  if (ann.length === 0 && (cap <= 0 || pool.length <= cap)) return pool;

  // Merge ANN rows the pool does not already carry (pool order first, then new ANN rows).
  const byId = new Map<UUID, SkillCandidate>();
  for (const skill of pool) if (!byId.has(skill.id)) byId.set(skill.id, skill);
  for (const skill of ann) if (!byId.has(skill.id)) byId.set(skill.id, skill);
  const merged = byId.size === pool.length ? pool : [...byId.values()];
  if (cap <= 0 || merged.length <= cap) return merged;

  // Narrowing: always keep the ANN hits + loaded skills, then fill the remaining budget with
  // the top lexical matches. Project the kept ids back onto merged order for a deterministic set.
  const keep = new Set<UUID>();
  for (const skill of ann) if (byId.has(skill.id)) keep.add(skill.id);
  if (options.keepSlugs?.length) {
    const keepSlugs = new Set(options.keepSlugs.map((name) => slugifySkillName(name)));
    for (const skill of merged) if (keepSlugs.has(slugifySkillName(skill.name))) keep.add(skill.id);
  }

  const lexicalScore = options.lexicalScore ?? (() => 0);
  const remaining = merged
    .map((skill, index) => ({ skill, index, score: lexicalScore(skill) }))
    .filter((entry) => !keep.has(entry.skill.id))
    .sort((left, right) => right.score - left.score || left.index - right.index);
  for (const entry of remaining) {
    if (keep.size >= cap) break;
    keep.add(entry.skill.id);
  }

  return merged.filter((skill) => keep.has(skill.id));
}
