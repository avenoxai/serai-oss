import { rankByRetrievalScore } from "../context/internal.js";
import { normalizeSkillHintTokens } from "../context/skill-hints.js";
import {
  canonicalToolSearchPhrase as canonicalPhrase,
  inventoryActionVerbs,
  inventoryNounUses,
  stripHostToolQualifier,
  toolNearMissProfiler,
  toolQueryIntent,
  toolRelevanceProfiler,
  toolRiskRank,
  type ToolRelevanceProfile
} from "./tool-search-relevance.js";

export type ToolSearchCandidate = {
  name: string;
  kind: "hub" | "catalog";
  description?: string;
  domain?: string;
  namespace?: string;
  provider?: string;
  riskLevel?: string;
  requiresApproval?: boolean;
  effect?: "read" | "mutate";
};

export type ToolSearchHit = ToolSearchCandidate & {
  score: number;
  basis: string[];
};

/**
 * Score given to a relevance-filtered candidate that the gate admitted on WORD evidence but the
 * lexical scorer scored 0. The scorer has no stemming and no synonyms, so a bare plural
 * (`receipts` against `hub_find_receipt`) or a verb read through its group scored nothing, and the
 * `score > 0` filter then reported "nothing is close" for a tool the gate had just matched. Small
 * on purpose: it never outranks a candidate the scorer could see. A typo-only admission gets no
 * floor, so a lone misspelt token still needs surviving token evidence.
 */
const WORD_EVIDENCE_FLOOR = 0.1;

const DEFAULT_TOOL_SEARCH_LIMIT = 10;
const MAX_TOOL_SEARCH_LIMIT = 50;

function containmentRatio(queryTokens: readonly string[], value: string | undefined): number {
  if (queryTokens.length === 0 || !value) return 0;
  const normalized = normalizeSkillHintTokens(value);
  const haystack = `${canonicalPhrase(value)} ${normalized.join(" ")}`;
  return queryTokens.filter((token) => haystack.includes(token)).length / queryTokens.length;
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_TOOL_SEARCH_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(MAX_TOOL_SEARCH_LIMIT, Math.floor(limit));
}

type ToolSearchScoring = {
  canonicalQuery: string;
  hasCanonicalQuery: boolean;
  queryTokens: string[];
};

function toolSearchScoring(trimmedQuery: string): ToolSearchScoring {
  const canonicalQuery = canonicalPhrase(trimmedQuery);
  // A query that normalizes to the empty string carries no phrase to match on — punctuation-only
  // (`"!!! ???"`), and since the tokenizers went Unicode-aware also a run of bare combining marks
  // (U+0301 U+0302). Without this guard BOTH phrase legs fire vacuously: `name.startsWith("")` is
  // true for every candidate, so the whole catalog collected +0.9 `name_prefix_or_segment` — the
  // largest non-exact weight in the ranker — and `name === ""` additionally handed `exact_name`
  // (+1.0) to any candidate whose own name canonicalizes away, such as one literally named
  // `"***"`. The "ranking" was then the candidate-name tiebreak wearing a score. An empty
  // canonical query contributes no phrase bonus at all; the token-derived bases below already
  // return 0 for it, so ranking falls back to the no-usable-query ordering.
  return {
    canonicalQuery,
    hasCanonicalQuery: canonicalQuery.length > 0,
    queryTokens: normalizeSkillHintTokens(trimmedQuery)
  };
}

/**
 * Deterministic lexical score for one candidate. Scoring weights are additive:
 * exact name 1.0; name prefix/underscore-segment match 0.9; every query token
 * contained in the name 0.8; token-containment ratio across name/domain/namespace
 * x0.6; description containment ratio x0.4; exact domain token +0.15.
 */
function scoreToolCandidate(candidate: ToolSearchCandidate, scoring: ToolSearchScoring): { score: number; basis: string[] } {
  const { canonicalQuery, hasCanonicalQuery, queryTokens } = scoring;
  const name = canonicalPhrase(candidate.name);
  const nameSegments = name.split("_").filter(Boolean);
  const metadata = [candidate.name, candidate.domain, candidate.namespace]
    .filter((value): value is string => Boolean(value))
    .join(" ");
  const basis: string[] = [];
  let score = 0;

  if (hasCanonicalQuery && name === canonicalQuery) {
    score += 1;
    basis.push("exact_name");
  }
  if (
    hasCanonicalQuery && (
      name.startsWith(canonicalQuery) ||
      name.includes(`_${canonicalQuery}`) ||
      nameSegments.some((segment) => segment.startsWith(canonicalQuery))
    )
  ) {
    score += 0.9;
    basis.push("name_prefix_or_segment");
  }
  if (queryTokens.length > 0 && queryTokens.every((token) => name.includes(token))) {
    score += 0.8;
    basis.push("all_query_tokens_in_name");
  }

  const metadataRatio = containmentRatio(queryTokens, metadata);
  if (metadataRatio > 0) {
    score += metadataRatio * 0.6;
    basis.push("metadata_token_ratio");
  }
  const descriptionRatio = containmentRatio(queryTokens, candidate.description);
  if (descriptionRatio > 0) {
    score += descriptionRatio * 0.4;
    basis.push("description_token_ratio");
  }
  if (candidate.domain && queryTokens.includes(canonicalPhrase(candidate.domain))) {
    score += 0.15;
    basis.push("domain_token");
  }
  return { score, basis };
}

/**
 * Deterministic lexical tool discovery: every candidate scored by {@link scoreToolCandidate},
 * ordered by score with a candidate-name tiebreak.
 */
export function rankToolCandidates(
  candidates: readonly ToolSearchCandidate[],
  query: string,
  options: { limit?: number; relevantOnly?: boolean } = {}
): ToolSearchHit[] {
  // Discovery matches a client-displayed `mcp__<server>__<tool>` on the tool part; the analytical
  // default ranks the query exactly as given.
  const trimmedQuery = options.relevantOnly ? stripHostToolQualifier(query) : query.trim();
  const limit = resolveLimit(options.limit);
  if (!trimmedQuery || limit === 0) return [];

  const scoring = toolSearchScoring(trimmedQuery);
  // Hoisted out of the per-candidate call: the profiler canonicalizes, splits and stop-filters the
  // query once instead of once per candidate.
  const actionVerbs = options.relevantOnly ? inventoryActionVerbs(candidates) : new Set<string>();
  const profileOf = options.relevantOnly ? toolRelevanceProfiler(trimmedQuery, actionVerbs) : undefined;
  // Twins that canonicalize to one name (hub_get_memory_provider / hub.get_memory_provider) are
  // one capability. A hub tool keeps its own audited `effect` (apps/mcp-server/src/tool-effects.ts):
  // hub_plan_recipe_run is declared read even though its demo-catalog twin says `write`, and the
  // twin's label once buried it at #9 for `view recipe plan` (round-3 audit R3-1). A candidate
  // WITHOUT its own `effect` — a catalog entry — takes the more cautious risk of the pair, for
  // relevance and for ordering, so the catalog twin's `read` cannot pass a read verb or float a
  // tool the hub declares `mutate`.
  const twinRisk = new Map<string, number>();
  if (profileOf) {
    for (const candidate of candidates) {
      const key = canonicalPhrase(candidate.name);
      twinRisk.set(key, Math.max(twinRisk.get(key) ?? 0, toolRiskRank(candidate)));
    }
  }
  const riskOf = (candidate: ToolSearchCandidate) => candidate.effect !== undefined
    ? toolRiskRank(candidate)
    : twinRisk.get(canonicalPhrase(candidate.name)) ?? toolRiskRank(candidate);
  const profiles = new Map<ToolSearchCandidate, ToolRelevanceProfile>();
  const hitProfiles = new Map<ToolSearchHit, ToolRelevanceProfile>();
  const scored = candidates
    .filter((candidate) => {
      if (!profileOf) return true;
      const profile = profileOf(riskOf(candidate) > toolRiskRank(candidate)
        ? { ...candidate, effect: "mutate" as const, riskLevel: undefined }
        : candidate);
      profiles.set(candidate, profile);
      return profile.relevant;
    })
    .map((candidate): ToolSearchHit => {
      const lexical = scoreToolCandidate(candidate, scoring);
      const basis = lexical.basis;
      let score = lexical.score;
      const profile = profiles.get(candidate);
      if (profile?.wordEvidence && score === 0) {
        score = WORD_EVIDENCE_FLOOR;
        basis.push("word_evidence");
      }
      const hit: ToolSearchHit = {
        ...candidate,
        score: Number(score.toFixed(6)),
        basis
      };
      if (profile) hitProfiles.set(hit, profile);
      return hit;
    })
    .sort((left, right) => left.name.localeCompare(right.name));

  const ranked = rankByRetrievalScore(scored, (hit) => hit.score);
  if (!options.relevantOnly) return ranked.slice(0, limit);
  // Keep the raw scorer backward compatible for analytical consumers. Discovery opts
  // into positive, relevant hits, with literal identifiers ahead of normalized siblings
  // (for example hub.get_context versus hub_get_context).
  const relevant = ranked.filter((hit) => hit.score > 0);
  // Presentation tiers ahead of the score order, none of them a new scorer weight:
  //  0. the literal identifier;
  //  1. a name that is the query with a bounded typo in it — the scorer is blind to a typo
  //     (`hub_append_wroklog` gives `hub_append_worklog` and `hub_append_run_event` the same score);
  //  2. for an ACTION ask only, a name that carries EVERY query word (a verb through its capability
  //     group) — the scorer has no synonyms, so without this `save memory` ranked description-only
  //     matches first. A read ask or a bare noun gets no such tier: there it floated the one
  //     mutation whose name held every word over the read (`war room events` led with
  //     hub_emit_war_room_event, round-3 audit R3-3), and the read-first ordering below already
  //     prefers the closest name among equally safe tools;
  //  3. everything else, ordered below.
  const readFirst = toolQueryIntent(trimmedQuery, actionVerbs) !== "act";
  const tierOf = (hit: ToolSearchHit): number => {
    if (hit.name === trimmedQuery) return 0;
    const profile = hitProfiles.get(hit);
    if (profile?.nameTypo) return 1;
    if (profile?.nameComplete && !readFirst) return 2;
    return 3;
  };
  // Inside a tier, order by what the query asks for (round-3 re-review R2-2). A name that the
  // query covers exactly — nothing unexplained either way — leads: `get skill` is hub_skill_get
  // even though that tool is declared mutate. Otherwise a read ask or a bare noun puts read-only
  // tools first: floor-scored ties used to sort alphabetically, so `checkpoints` led with
  // hub_apply_checkpoint_rollback and `extensions` with an activation. Then the name closest to the
  // query (coverageGap), then the lexical score. An action ask keeps coverage and score ahead of
  // risk — `add scratchpad note` wants hub_scratchpad_write — and still breaks remaining ties
  // toward the lower-risk tool.
  const gap = (hit: ToolSearchHit) => hitProfiles.get(hit)?.coverageGap ?? 0;
  const byRelevance = (left: ToolSearchHit, right: ToolSearchHit): number => {
    const exact = Number(gap(left) > 0) - Number(gap(right) > 0);
    const risk = riskOf(left) - riskOf(right);
    const unmatched = (hitProfiles.get(left)?.unmatchedWords ?? 0) - (hitProfiles.get(right)?.unmatchedWords ?? 0);
    const cover = gap(left) - gap(right);
    const score = right.score - left.score;
    for (const key of readFirst ? [exact, risk, unmatched, cover, score] : [unmatched, cover, score, risk]) if (key !== 0) return key;
    return left.name.localeCompare(right.name);
  };
  return [0, 1, 2, 3]
    .flatMap((tier) => relevant.filter((hit) => tierOf(hit) === tier).sort(byRelevance))
    .slice(0, limit);
}

/**
 * Names for the empty-page disclosure of relevance-filtered discovery: candidates that share at
 * least one query word in their NAME (or the name prefix), ranked by how many query words the name
 * carries, then by how many the candidate carries anywhere, then (unless the query is an action
 * ask) read-only before mutating, then by the raw lexical score, then by name. Only when NO candidate's name carries a query noun does it fall back to candidates whose
 * description, domain or namespace carries one as a whole word (`vault` ->
 * hub_register_context_source), so an absent disclosure means nothing mentions the noun at all.
 *
 * Deliberately weaker than the `relevantOnly` gate — these did not clear it, which is why callers
 * return them as bare names, never as hits or invocation routes. Taken straight from the raw
 * scorer, `image_gen` disclosed `hub_agent_heartbeat` ("gen" inside "agent"), and
 * description-heavy prose outranked the tool whose name matched; the whole-word bar and the
 * name-first rule keep both out.
 */
export function nearMissToolNames(
  candidates: readonly ToolSearchCandidate[],
  query: string,
  options: { limit?: number } = {}
): string[] {
  const trimmedQuery = stripHostToolQualifier(query);
  const limit = resolveLimit(options.limit ?? 3);
  if (!trimmedQuery || limit === 0) return [];
  const evidenceOf = toolNearMissProfiler(trimmedQuery);
  const scoring = toolSearchScoring(trimmedQuery);
  // A retry hint for anything but an action ask never prefers a mutation over an equally close
  // read. A verb the inventory also names things with (`run`) counts as the noun here.
  const readFirst = toolQueryIntent(trimmedQuery, inventoryActionVerbs(candidates), inventoryNounUses(candidates)) !== "act";
  const misses = candidates.flatMap((candidate) => {
    const evidence = evidenceOf(candidate);
    return evidence
      ? [{ name: candidate.name, evidence, risk: toolRiskRank(candidate), score: scoreToolCandidate(candidate, scoring).score }]
      : [];
  });
  // Description-anchored names only when no NAME carries a query noun: they answer "is anything
  // close?" without outranking a tool the query actually names.
  const anchor = misses.some((miss) => miss.evidence.anchor === "name") ? "name" : "description";
  return misses
    .filter((miss) => miss.evidence.anchor === anchor)
    .sort((left, right) =>
      right.evidence.nameWords - left.evidence.nameWords ||
      right.evidence.words - left.evidence.words ||
      (readFirst ? left.risk - right.risk : 0) ||
      right.score - left.score ||
      left.name.localeCompare(right.name)
    )
    .slice(0, limit)
    .map((entry) => entry.name);
}
