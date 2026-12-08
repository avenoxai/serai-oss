import { randomUUID } from "node:crypto";
import { redactSecretsForEmbedding } from "./encryption.js";
import { knobNumber } from "./tuning/index.js";
import type { EntityRef, FactRecord, HubDataset, InferredCorrelation, ResourceScope, UUID } from "./types.js";

// Typed input/evidence failures for the governed hub.record_fact write. Defined here (not in
// fact-evidence.ts) so createFactRecord can throw it without pulling fact-evidence onto the slim
// hook import graph; fact-evidence.ts re-exports it for the write-path checks.
export type FactEvidenceErrorCode =
  | "invalid_fact_input"
  | "fact_source_unavailable"
  | "fact_source_not_eligible"
  | "fact_source_audience_unknown"
  | "fact_source_not_readable"
  | "fact_source_audience_expansion";

export class FactEvidenceError extends Error {
  readonly code: FactEvidenceErrorCode;

  constructor(code: FactEvidenceErrorCode, message: string) {
    super(message);
    this.name = "FactEvidenceError";
    this.code = code;
  }
}

// RFC 3339 date-time: full date, full time, and a MANDATORY zone (Z or ±hh:mm). `valid_at` is a
// timestamptz; V8's lenient Date.parse admits "1", "2026", "Tuesday 5" and zone-less ISO (read in
// the HOST's local zone), none of which the database would read the same way.
const RFC3339_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function rfc3339Milliseconds(value: string): number {
  const match = RFC3339_DATE_TIME.exec(value);
  if (!match) return NaN;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return NaN;
  if (match[8] !== undefined && (Number(match[9]) > 23 || Number(match[10]) > 59)) return NaN;
  return Date.parse(value.toUpperCase());
}

/**
 * Backdating contract for a fact's validAt: an RFC 3339 date-time with an explicit zone, not in
 * the future. Returns the NORMALISED instant (toISOString) so the stored value is exactly the one
 * that was checked, never the caller's spelling.
 */
function assertFactValidAt(validAt: unknown, createdAt: string): string | undefined {
  if (validAt === undefined) return undefined;
  const validMs = typeof validAt === "string" ? rfc3339Milliseconds(validAt) : NaN;
  if (!Number.isFinite(validMs)) {
    throw new FactEvidenceError(
      "invalid_fact_input",
      "Fact validAt must be a valid timestamp: an RFC 3339 date-time with a timezone, e.g. 2026-09-22T12:00:00Z."
    );
  }
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) {
    throw new FactEvidenceError("invalid_fact_input", "Fact createdAt must be a valid timestamp.");
  }
  if (validMs > createdMs) {
    // Echo the NORMALISED instant, never the caller's raw string: it names the offending value
    // exactly (the facts.test.ts contract) without reflecting arbitrary caller text. createdAt is
    // the factory's own server-clock stamp, not caller input.
    throw new FactEvidenceError(
      "invalid_fact_input",
      `Fact validAt ${new Date(validMs).toISOString()} is in the future (after ${createdAt}); validAt backdates a fact, it cannot schedule one.`
    );
  }
  return new Date(validMs).toISOString();
}

/** Keep tuple boundaries: open entity fields may themselves contain any delimiter. */
function factConflictKey(
  fact: Pick<FactRecord, "workspaceId" | "projectId" | "scope" | "entityType" | "entityId" | "predicate">
): string {
  return JSON.stringify([
    fact.workspaceId, fact.projectId ?? "", fact.scope, fact.entityType, fact.entityId, fact.predicate
  ]);
}

// Reuse memory's length cap — triples are short, so a dedicated knob is not warranted yet. A
// builder MAY add knobNumber("facts.maxContentCharacters") later; this stays additive.
export const maxFactContentCharacters = knobNumber("memory.maxContentCharacters");

// INV3: an OPEN registry of labels — NOT a closed enum and NOT a DB constraint. Advisory only,
// for UX/validation. `createFactRecord` accepts any `entityType` string regardless of membership.
export const recognizedEntityKinds = ["person", "account", "deal", "campaign", "ticket"] as const;
export type RecognizedEntityKind = (typeof recognizedEntityKinds)[number];

export function isRecognizedEntityKind(kind: string): boolean {
  return (recognizedEntityKinds as readonly string[]).includes(kind);
}

export interface FactDraftInput {
  workspaceId: UUID;
  projectId?: UUID;
  entityType: string;
  entityId: string;
  predicate: string;
  value: string;
  source?: FactRecord["source"];
  confidence?: number;
  validAt?: string;
  // Tier-2 grounding: the tool-call receipt whose action established this fact. Pure passthrough —
  // existence/scope of the receipt is validated by the governed write path (hub.record_fact), not
  // by the mint, which stays a pure constructor.
  sourceReceiptId?: UUID;
}

/**
 * Secret + oversize guard ONLY. Deliberately does NOT reuse memory's transient/procedure
 * classifiers (looksLikeProcedure et al.) — those false-reject legitimate structured triples
 * (a `value` of "1. step\n2. step" is valid fact content, not a runbook).
 *
 * NOTE: redactSecretsForEmbedding catches CREDENTIALS (sk- keys, labeled high-entropy material),
 * NOT general PII (names/emails). PII custody is the crypto-shred seam (subjectKeyId), not this
 * guard. Throws with an exact, regex-matchable message on violation.
 */
export function assertSafeFactValue(value: string, predicate: string, label = "Fact value"): void {
  const joined = `${predicate}\n${value}`;
  if (joined.length > maxFactContentCharacters) {
    throw new Error(
      `${label} exceeds ${maxFactContentCharacters} characters; store a cited document or vault reference instead.`
    );
  }
  const redacted = redactSecretsForEmbedding(joined);
  if (redacted.redacted) {
    throw new Error(
      `${label} contains secret-looking material (${redacted.types.join(", ")}); store a vault reference instead.`
    );
  }
}

/**
 * INV1: the ONLY path that mints a FactRecord. Always stamps provenance:"confirmed" — the hub
 * never records an inferred guess as truth. Mirror of createMemoryRecord: scope is derived from
 * projectId (project when scoped, global otherwise).
 */
export function createFactRecord(input: FactDraftInput): FactRecord {
  assertSafeFactValue(input.value, input.predicate, "Fact payload");
  const scope: ResourceScope = input.projectId ? "project" : "global";
  const createdAt = new Date().toISOString();
  // INV2: v1 supersession is TRANSACTION-time (mirrors memory.ts) — a live prior is retired at the
  // new record's createdAt. A strictly-future validAt would therefore retire the still-current prior
  // before the new fact takes effect, opening a truth gap. validAt is a BACKDATING field (≤ now,
  // "true as of the past"); scheduling a future fact is deliberately not a v1 capability. Reject a
  // malformed or future validAt with an exact, regex-matchable message.
  const validAt = assertFactValidAt(input.validAt, createdAt);

  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    entityType: input.entityType,
    entityId: input.entityId,
    predicate: input.predicate,
    value: input.value,
    source: input.source ?? "agent",
    confidence: input.confidence ?? knobNumber("memory.defaultConfidence"),
    provenance: "confirmed",
    validAt,
    sourceReceiptId: input.sourceReceiptId,
    createdAt
  };
}

/**
 * INV1 write chokepoint: the store must NEVER persist an inferred FactRecord. An inferred
 * correlation has exactly one sanctioned representation — the structurally-distinct
 * {@link InferredCorrelation} (via {@link proposeInferredCorrelation}), which has no path into
 * `dataset.facts`. This guard closes the residual flag-on-FactRecord representation at the source,
 * so no downstream reader (retrieval federation, the context bundle, the promotion/share ladder,
 * goal-link surfaces) can ever surface a guess as recorded truth — the read-side gates become
 * defense-in-depth for legacy/hydrated rows. Throws with an exact, regex-matchable message.
 */
export function assertStorableFact(fact: FactRecord): void {
  if (fact.provenance === "inferred") {
    throw new Error(
      'Cannot store a fact with provenance "inferred": an inferred correlation must use proposeInferredCorrelation (InferredCorrelation), never appendFact.'
    );
  }
}

/**
 * The live (un-superseded) facts for a (entityType, entityId, predicate) within a scope. A fact is
 * "live" when it has no invalidAt stamp. Pure read over the dataset snapshot; mirror of
 * findLiveMemoriesByNamespaceSubject. Guards (dataset.facts ?? []) for parity with memory.ts.
 */
export function findLiveFactsByEntity(
  dataset: HubDataset,
  entityType: string,
  entityId: string,
  predicate: string,
  workspaceId: UUID,
  projectId?: UUID
): FactRecord[] {
  return (dataset.facts ?? []).filter(
    (fact) =>
      fact.workspaceId === workspaceId &&
      (fact.projectId ?? undefined) === (projectId ?? undefined) &&
      fact.entityType === entityType &&
      fact.entityId === entityId &&
      fact.predicate === predicate &&
      !fact.invalidAt
  );
}

/**
 * INV1 + INV2: PURE supersession for a fact about to be appended (mirror of
 * applyMemorySupersession). The timestamp rides the record and it self-excludes by id, so a
 * ledger replay re-derives identical state. APPEND-ONLY: a retired prior is stamped invalidAt,
 * never deleted.
 *
 * INV1 gate: an effective-inferred fact (provenance "inferred") retires NOTHING — a guess must
 * never overwrite confirmed truth. A confirmed fact retires every live prior of the same triple
 * regardless of the prior's provenance (confirmed wins; an inferred prior is also retired).
 * Coalesces an absent provenance to "confirmed" so legacy/demo priors are treated as truth.
 * Returns the ids it retired.
 */
export function applyFactSupersession(dataset: HubDataset, fact: FactRecord): UUID[] {
  if ((fact.provenance ?? "confirmed") === "inferred") return [];
  const priors = findLiveFactsByEntity(
    dataset,
    fact.entityType,
    fact.entityId,
    fact.predicate,
    fact.workspaceId,
    fact.projectId
  ).filter((prior) => prior.id !== fact.id);
  if (priors.length === 0) return [];

  for (const prior of priors) {
    prior.invalidAt = fact.createdAt;
  }
  const priorIds = priors.map((prior) => prior.id);
  fact.supersedes = priorIds;
  return priorIds;
}

export interface FactConflictCluster {
  workspaceId: UUID;
  projectId?: UUID;
  entityType: string;
  entityId: string;
  predicate: string;
  facts: FactRecord[];
}

/**
 * Residual-conflict detector: more than one LIVE fact for the same triple within a scope. The
 * write chokepoint (appendFact → applyFactSupersession) normally prevents this — the 2nd write
 * retires the 1st — so a conflict only arises from a direct dataset push, hydrated rows, or legacy
 * data. Pure read; coalesces provenance into the grouping key only implicitly (it is not part of
 * the truth identity, so confirmed/inferred for the same triple still cluster together).
 */
export function detectFactConflicts(dataset: HubDataset): FactConflictCluster[] {
  const live = (dataset.facts ?? []).filter((fact) => !fact.invalidAt);
  const groups = new Map<string, FactRecord[]>();
  for (const fact of live) {
    const key = factConflictKey(fact);
    const bucket = groups.get(key);
    if (bucket) bucket.push(fact);
    else groups.set(key, [fact]);
  }
  const clusters: FactConflictCluster[] = [];
  for (const facts of groups.values()) {
    if (facts.length > 1) {
      const [first] = facts;
      clusters.push({
        workspaceId: first!.workspaceId,
        projectId: first!.projectId,
        entityType: first!.entityType,
        entityId: first!.entityId,
        predicate: first!.predicate,
        facts
      });
    }
  }
  return clusters;
}

/**
 * INV1 structural-distinctness mint: the hub SUGGESTS a correlation but returns a distinct
 * non-FactRecord type ({@link InferredCorrelation}) that has NO path into appendFact/dataset.facts.
 * Pure; never authoritative. The shape difference (kind:"inferred-correlation") is what makes
 * non-masquerade STRUCTURAL rather than relying on a consumer reading a flag.
 */
export function proposeInferredCorrelation(
  input: Omit<InferredCorrelation, "kind" | "proposedAt">
): InferredCorrelation {
  return { kind: "inferred-correlation", proposedAt: new Date().toISOString(), ...input };
}

/** Max entity references stamped per receipt — bounds the receipt's metadata size. */
export const maxEntityRefsPerCall = 32;
const maxEntityRefFieldChars = 256;

/**
 * Normalize agent-supplied entity references for the Tier-2 grounding rail: accept only an array of
 * { entityType, entityId } whose fields are non-empty, length-bounded strings; trim; dedupe by
 * (entityType, entityId); cap at {@link maxEntityRefsPerCall}. PURE and tolerant — malformed input
 * yields [] instead of throwing, so a bad entityRefs payload never fails the governed call it rode
 * in on (the grounding rail is additive bookkeeping, never a gate). The hub records only the
 * references an agent confirms; it never infers them (mirror of INV1 for facts).
 */
export function normalizeEntityRefs(input: unknown): EntityRef[] {
  if (!Array.isArray(input)) return [];
  const out: EntityRef[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const entityType = typeof record.entityType === "string" ? record.entityType.trim() : "";
    const entityId = typeof record.entityId === "string" ? record.entityId.trim() : "";
    if (!entityType || !entityId) continue;
    if (entityType.length > maxEntityRefFieldChars || entityId.length > maxEntityRefFieldChars) continue;
    const key = JSON.stringify([entityType, entityId]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ entityType, entityId });
    if (out.length >= maxEntityRefsPerCall) break;
  }
  return out;
}
