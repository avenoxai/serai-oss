// Candidate admission and dedupe for the retrieval engine: the positive-evidence predicate, the
// explicit-supersession identities, the two default-dark admission gates, and post-score
// near-duplicate memory suppression. Pure functions and constants only — no module state, and
// knobs are read per call. Budget application (applyBudget, the live-memory reservation and
// content truncation) stays in engine.ts. NOT re-exported through the barrel.
import { cosineSimilarity, defaultSkillForgeEmbeddingProvider } from "../skill-forge/embeddings.js";
import { knobNumber } from "../tuning/accessors.js";
import { compact } from "./internal.js";
import type { SearchableRecord } from "./records.js";
// type-only back-edge (erased at runtime): the ranked row shape is owned by the engine.
import type { RankedRecord } from "./engine.js";
import type { HubTuning } from "../tuning/types.js";

export function isRelevantRankedRecord(item: RankedRecord): boolean {
  return item.exactMatch || item.lexicalScore > 0 || item.semanticScore > 0;
}

export interface AdmissionGateOutcome {
  ranked: RankedRecord[];
  requirePositiveEvidence: boolean;
  explicitSupersessionDrop: boolean;
  /** Union of both gates' rejections — the set actually withheld from the floor/autocut/budget walk. */
  rejectedIds: Set<string>;
  zeroEvidenceRejectedIds: Set<string>;
  supersededRejectedIds: Set<string>;
}

/** Every id another candidate can name this record by (record id, source id, shared resource id). */
function supersessionIdentities(record: SearchableRecord): string[] {
  const identities = [record.id, record.sourceId];
  if (record.resourceId) identities.push(record.resourceId);
  return identities;
}

function isSameSupersessionSubject(left: SearchableRecord, right: SearchableRecord): boolean {
  if (left.id === right.id) return true;
  // Document chunks share a resourceId: a resource can never supersede itself, so sibling
  // chunks must not retire each other when one of them names the parent document id.
  return left.resourceId !== undefined && left.resourceId === right.resourceId;
}

/**
 * Candidates a LIVE, present candidate explicitly retires. Both durable directions are honored:
 * the forward `metadata.supersedes` edge (facts/memories carry it — records.ts:275,304) and the
 * reverse `metadata.supersededBy` edge (the annotation path already treats it as authoritative —
 * context/internal.ts:40). Authority records have survived scoped, temporal and audience record
 * assembly. A provider result window is only a ranking proposal: omitting a readable superseder
 * from that window must not resurrect the record it retires. Without a separate authority set,
 * the supplied ranked records remain the authority set for existing standalone callers.
 * Nothing here consults model judgment and nothing durable is mutated.
 *
 * Mutual supersession (A retires B while B retires A) drops BOTH: an explicit two-way conflict has
 * no current side, so the frame withholds rather than picking one arbitrarily.
 */
function explicitlySupersededRecordIds(
  ranked: RankedRecord[],
  authorityRecords: readonly SearchableRecord[]
): Set<string> {
  const byIdentity = new Map<string, SearchableRecord[]>();
  for (const record of authorityRecords) {
    for (const identity of supersessionIdentities(record)) {
      const bucket = byIdentity.get(identity);
      if (bucket) bucket.push(record);
      else byIdentity.set(identity, [record]);
    }
  }
  const rejected = new Set<string>();
  const retire = (superseder: SearchableRecord, identity: string) => {
    for (const target of byIdentity.get(identity) ?? []) {
      if (isSameSupersessionSubject(superseder, target)) continue;
      rejected.add(target.id);
    }
  };
  for (const record of authorityRecords) {
    const supersedes = record.metadata?.supersedes;
    if (Array.isArray(supersedes)) {
      for (const target of supersedes) {
        if (typeof target === "string" && target.length > 0) retire(record, target);
      }
    }
  }
  for (const item of ranked) {
    const supersededBy = item.record.metadata?.supersededBy;
    if (typeof supersededBy === "string" && supersededBy.length > 0) {
      for (const superseder of byIdentity.get(supersededBy) ?? []) {
        if (!isSameSupersessionSubject(superseder, item.record)) {
          rejected.add(item.record.id);
          break;
        }
      }
    }
  }
  // Only ranking proposals can be rejected; unreturned authority records cannot inflate drops.
  return new Set(ranked.filter((item) => rejected.has(item.record.id)).map((item) => item.record.id));
}

/**
 * Two default-dark admission gates. Both are evaluated INDEPENDENTLY over the same
 * authority-ranked candidate set (never chained), so a factorial A/B can attribute each arm on
 * its own; the union is withheld once.
 *
 * 1. `retrieval.requirePositiveEvidenceEnabled` — default RRF fuses RANK POSITIONS (`rrf()` +
 *    the fusion expression in `rankRecords`), and `semanticRankById` is built from every record,
 *    so a candidate that scored zero in BOTH arms still earns a strictly positive fused score and
 *    can enter the frame on rank position alone. `isRelevantRankedRecord` already encoded the
 *    evidence predicate but only ever fed telemetry counters — never admission. This gate makes
 *    that same predicate binding: exact anchor OR lexicalScore > 0 OR semanticScore > 0.
 * 2. `retrieval.explicitSupersessionDropEnabled` — hard-drop explicitly retired candidates.
 */
export function applyAdmissionGates(
  ranked: RankedRecord[],
  tuning?: HubTuning,
  authorityRecords?: readonly SearchableRecord[]
): AdmissionGateOutcome {
  const requirePositiveEvidence = knobNumber("retrieval.requirePositiveEvidenceEnabled", tuning) > 0;
  const explicitSupersessionDrop = knobNumber("retrieval.explicitSupersessionDropEnabled", tuning) > 0;
  if (!requirePositiveEvidence && !explicitSupersessionDrop) {
    return {
      ranked,
      requirePositiveEvidence,
      explicitSupersessionDrop,
      rejectedIds: new Set(),
      zeroEvidenceRejectedIds: new Set(),
      supersededRejectedIds: new Set()
    };
  }
  const zeroEvidenceRejectedIds = new Set(
    requirePositiveEvidence
      ? ranked.filter((item) => !isRelevantRankedRecord(item)).map((item) => item.record.id)
      : []
  );
  const supersededRejectedIds = explicitSupersessionDrop
    ? explicitlySupersededRecordIds(ranked, authorityRecords ?? ranked.map((item) => item.record))
    : new Set<string>();
  const rejectedIds = new Set([...zeroEvidenceRejectedIds, ...supersededRejectedIds]);
  return {
    ranked: rejectedIds.size > 0 ? ranked.filter((item) => !rejectedIds.has(item.record.id)) : ranked,
    requirePositiveEvidence,
    explicitSupersessionDrop,
    rejectedIds,
    zeroEvidenceRejectedIds,
    supersededRejectedIds
  };
}

export const RETRIEVAL_NEAR_DUPLICATE_SIMILARITY = 0.88;

export interface NearDuplicateSuppression {
  canonicalRecordId: string;
  canonicalSourceId: string;
  suppressedRecordId: string;
  suppressedSourceId: string;
  similarity: number;
}

function stableMemorySubject(record: SearchableRecord): string | undefined {
  if (record.sourceKind !== "memories") return undefined;
  const namespace = typeof record.metadata?.namespace === "string" ? compact(record.metadata.namespace) : "";
  const subject = typeof record.metadata?.subject === "string" ? compact(record.metadata.subject) : compact(record.semanticPath);
  if (!subject) return undefined;
  return `${namespace}:${subject}`;
}

interface CanonicalMemory {
  item: RankedRecord;
  // A subject seen only once cannot have a duplicate. Defer its 1,536-dimensional
  // deterministic embedding until a different body actually needs comparing.
  embedding?: number[];
}

type MemoryContentDecision =
  | { kind: "canonical"; canonical: CanonicalMemory }
  | { kind: "duplicate"; canonical: CanonicalMemory; similarity: number };

interface MemorySubjectCandidates {
  canonicals: CanonicalMemory[];
  decisionsByContent: Map<string, MemoryContentDecision>;
}

/** Post-score clustering: the first (therefore strongest) item for a stable memory subject is the
 * canonical representative. A deterministic token embedding supplies the pairwise cosine so this
 * works identically on in-memory, SQL, and local-vector result paths without a provider call.
 *
 * Decisions are memoized for this pass only. Exact-content twins stay independently selected;
 * only their redundant comparison representatives are shared. A canonical's identical twin
 * cannot match a later canonical: the later one already failed the same symmetric cosine test.
 * A suppressed body's first matching canonical also never changes as later canonicals append.
 * This preserves the original greedy (not transitive) clustering and every suppression identity.
 */
export function suppressNearDuplicateMemories(ranked: RankedRecord[]): {
  ranked: RankedRecord[];
  suppressions: NearDuplicateSuppression[];
} {
  const hubCandidatesBySubject = new Map<string, MemorySubjectCandidates>();
  const projectionCandidatesBySubject = new Map<string, MemorySubjectCandidates>();
  const selected: RankedRecord[] = [];
  const suppressions: NearDuplicateSuppression[] = [];
  const hubDecisions = new Map<RankedRecord, MemoryContentDecision>();
  const decide = (item: RankedRecord, candidates: MemorySubjectCandidates, comparisonCanonicals = candidates.canonicals): MemoryContentDecision => {
    let decision = candidates.decisionsByContent.get(item.redactedContent);
    if (!decision) {
      let embedding: number[] | undefined;
      for (const canonical of comparisonCanonicals) {
        embedding ??= defaultSkillForgeEmbeddingProvider.embedText(item.redactedContent);
        canonical.embedding ??= defaultSkillForgeEmbeddingProvider.embedText(canonical.item.redactedContent);
        const similarity = cosineSimilarity(canonical.embedding, embedding);
        if (similarity >= RETRIEVAL_NEAR_DUPLICATE_SIMILARITY) {
          decision = { kind: "duplicate", canonical, similarity };
          break;
        }
      }
      if (!decision) {
        const canonical = { item, embedding };
        candidates.canonicals.push(canonical);
        decision = { kind: "canonical", canonical };
      }
      candidates.decisionsByContent.set(item.redactedContent, decision);
    }
    return decision;
  };
  // Establish durable hub canonicals before considering provider-controlled projections, so a
  // higher-ranked external observation can never make an accepted native fact disappear.
  for (const item of ranked) {
    const subject = stableMemorySubject(item.record);
    if (!subject || item.record.metadata?.authority === "external-recall") continue;
    let candidates = hubCandidatesBySubject.get(subject);
    if (!candidates) {
      candidates = { canonicals: [], decisionsByContent: new Map() };
      hubCandidatesBySubject.set(subject, candidates);
    }
    hubDecisions.set(item, decide(item, candidates));
  }
  for (const item of ranked) {
    const subject = stableMemorySubject(item.record);
    if (!subject) {
      selected.push(item);
      continue;
    }
    let decision = hubDecisions.get(item);
    if (!decision) {
      let candidates = projectionCandidatesBySubject.get(subject);
      if (!candidates) {
        candidates = { canonicals: [], decisionsByContent: new Map() };
        projectionCandidatesBySubject.set(subject, candidates);
      }
      decision = decide(item, candidates, [...(hubCandidatesBySubject.get(subject)?.canonicals ?? []), ...candidates.canonicals]);
    }
    if (decision.kind === "duplicate") {
      suppressions.push({
        canonicalRecordId: decision.canonical.item.record.id,
        canonicalSourceId: decision.canonical.item.record.sourceId,
        suppressedRecordId: item.record.id,
        suppressedSourceId: item.record.sourceId,
        similarity: Number(decision.similarity.toFixed(6))
      });
      continue;
    }
    selected.push(item);
  }
  return { ranked: selected, suppressions };
}
