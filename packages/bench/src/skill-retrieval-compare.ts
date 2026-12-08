import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const PAIRED_SKILL_RETRIEVAL_SCHEMA_VERSION = "serai.skill-retrieval-paired.v1" as const;
export const DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_QUERIES = 50;
export const DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_TEST_QUERIES = 10;
export const DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_TEST_FRACTION = 0.2;
export const DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_STRATA = 4;

export type SkillRetrievalArmName = "lexical" | "ann";
export type SkillRetrievalRunStatus = "ok" | "abstained" | "timeout" | "error";
export type SkillRetrievalQuerySourceKind = "human" | "redacted-production" | "friction" | "synthetic";
export type SkillRetrievalSplit = "train" | "dev" | "test";
export type SkillRetrievalGrade = 0 | 1 | 2 | 3;
export type SkillRetrievalRationaleCode =
  | "direct-match"
  | "supports-task"
  | "partial-match"
  | "lexical-decoy"
  | "semantic-decoy"
  | "wrong-scope"
  | "stale"
  | "unrelated"
  | "harmful"
  | "abstention";

export interface SkillRetrievalCandidateSnapshot {
  snapshotId: string;
  catalogHash: string;
  lexicalIndexHash: string;
  embeddingIndexHash: string;
  capturedAt: string;
  codeVersion: string;
  tuningVersion: string;
  embedding: {
    provider: string;
    model: string;
    version: string;
    dimensions: number;
  };
}

export interface SkillRetrievalAnnotationEvidence {
  schemaVersion: "serai.skill-retrieval-annotations.v1";
  annotators: Array<{ annotatorId: string }>;
  adjudicator: { annotatorId: string };
  rows: Array<{
    queryId: string;
    queryHash: string;
    annotatorId: string;
    completedAt: string;
    sourceRef: string;
    judgments: SkillRetrievalJudgment[];
  }>;
  adjudications: Array<{
    queryId: string;
    queryHash: string;
    adjudicatorId: string;
    completedAt: string;
    sourceRef: string;
    judgments: SkillRetrievalJudgment[];
  }>;
}

export interface SkillRetrievalAnnotationManifest extends SkillRetrievalAnnotationEvidence {
  agreement: {
    metric: "weighted-kappa";
    value: number;
    minimum: number;
    evidenceHash: string;
  };
}

export interface SkillRetrievalJudgment {
  skillSlug: string;
  grade: SkillRetrievalGrade;
  rationaleCode: SkillRetrievalRationaleCode;
}

export interface SkillRetrievalCandidate {
  skillSlug: string;
  score: number;
  exactMatch: boolean;
}

export interface SkillRetrievalArmObservation {
  status: SkillRetrievalRunStatus;
  complete: boolean;
  degraded: boolean;
  elapsedMs: number;
  candidates: SkillRetrievalCandidate[];
}

export interface PairedSkillRetrievalQuery {
  queryId: string;
  queryHash: string;
  split: SkillRetrievalSplit;
  stratum: string;
  source: {
    kind: SkillRetrievalQuerySourceKind;
    ref: string;
    redactionVersion: string;
    piiReviewed: true;
  };
  judgments: SkillRetrievalJudgment[];
  arms: Record<SkillRetrievalArmName, SkillRetrievalArmObservation>;
}

export interface PairedSkillRetrievalFixture {
  schemaVersion: typeof PAIRED_SKILL_RETRIEVAL_SCHEMA_VERSION;
  corpusId: string;
  corpusVersion: string;
  k: number;
  candidateSnapshot: SkillRetrievalCandidateSnapshot;
  annotations: SkillRetrievalAnnotationManifest;
  queries: PairedSkillRetrievalQuery[];
}

export interface SkillRetrievalRankMetrics {
  recallAtK: number | null;
  ndcgAtK: number | null;
  mrrAtK: number | null;
  harmfulHitRateAtK: number;
}

export interface SkillRetrievalArmAggregate {
  pairedScoredQueryCount: number;
  meanRecallAtK: number | null;
  meanNdcgAtK: number | null;
  meanMrrAtK: number | null;
  meanHarmfulHitRateAtK: number | null;
  execution: {
    total: number;
    ok: number;
    abstained: number;
    timeout: number;
    error: number;
    degraded: number;
    scoreable: number;
    timeoutRate: number;
    errorRate: number;
    degradedRate: number;
    abstentionRate: number;
    latencyMs: {
      samples: number;
      p50: number | null;
      p95: number | null;
    };
  };
}

export interface PairedSkillRetrievalResult {
  schemaVersion: "serai.skill-retrieval-comparison.v1";
  fixtureHash: string;
  corpusId: string;
  corpusVersion: string;
  candidateSnapshotId: string;
  k: number;
  minimumQueryCount: number;
  minimumTestQueryCount: number;
  minimumStratumCount: number;
  evidenceStatus: "sufficient-for-paired-measurement" | "insufficient-data";
  insufficiencyReasons: string[];
  coverage: {
    totalQueries: number;
    pairedScoredQueries: number;
    pairedCoverage: number;
    positiveQueries: number;
    negativeQueries: number;
    sourceBackedQueries: number;
    syntheticQueries: number;
    sourceQueries: Record<SkillRetrievalQuerySourceKind, number>;
    stratumQueries: Record<string, number>;
    splitQueries: Record<SkillRetrievalSplit, number>;
    pairedSplitQueries: Record<SkillRetrievalSplit, number>;
  };
  arms: Record<SkillRetrievalArmName, SkillRetrievalArmAggregate>;
  pair: {
    meanOverlapAtK: number | null;
    meanAnnMinusLexicalRecallAtK: number | null;
    meanAnnMinusLexicalNdcgAtK: number | null;
    meanAnnMinusLexicalMrrAtK: number | null;
    meanAnnMinusLexicalHarmfulHitRateAtK: number | null;
  };
  queries: Array<{
    queryId: string;
    split: SkillRetrievalSplit;
    paired: boolean;
    unscoredReasons: string[];
    lexical: SkillRetrievalRankMetrics | null;
    ann: SkillRetrievalRankMetrics | null;
    overlapAtK: number | null;
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${path} must be an object.`);
  return value;
}

function requireExactKeys(record: Record<string, unknown>, path: string, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new Error(`${path}.${key} is not allowed by ${PAIRED_SKILL_RETRIEVAL_SCHEMA_VERSION}.`);
  }
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${path} must be a non-empty string.`);
  }
  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${path} must be a boolean.`);
  return value;
}

function requireFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${path} must be a finite number.`);
  }
  return value;
}

function requireInteger(value: unknown, path: string, minimum: number): number {
  const number = requireFiniteNumber(value, path);
  if (!Number.isInteger(number) || number < minimum) {
    throw new Error(`${path} must be an integer >= ${minimum}.`);
  }
  return number;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array.`);
  return value;
}

function requireEnum<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`${path} must be one of ${allowed.join(", ")}.`);
  }
  return value as T;
}

function requireSha256(value: unknown, path: string): string {
  const hash = requireString(value, path);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`${path} must be a lowercase SHA-256 hex digest.`);
  return hash;
}

function requireIsoTimestamp(value: unknown, path: string): string {
  const timestamp = requireString(value, path);
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error(`${path} must be an ISO timestamp.`);
  return timestamp;
}

function requireSkillSlug(value: unknown, path: string): string {
  const slug = requireString(value, path);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error(`${path} must be a normalized kebab-case skill slug.`);
  }
  return slug;
}

function requireOpaqueLabel(value: unknown, path: string): string {
  const label = requireString(value, path);
  if (label.length > 128 || !/^[a-z0-9][a-z0-9._-]*$/.test(label)) {
    throw new Error(`${path} must be an opaque lowercase label (letters, digits, dot, underscore, dash; max 128).`);
  }
  return label;
}

function requireOpaqueSourceRef(value: unknown, path: string): string {
  const ref = requireString(value, path);
  if (ref.length > 512 || !/^[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._~:/%-]+$/.test(ref)) {
    throw new Error(`${path} must be an opaque URI-style reference without whitespace, query parameters, or fragments.`);
  }
  return ref;
}

function rejectQueryText(query: Record<string, unknown>, path: string): void {
  const forbidden = ["query", "queryText", "rawQuery", "rawText", "redactedText", "text", "task"];
  for (const key of forbidden) {
    if (query[key] !== undefined) {
      throw new Error(`${path}.${key} is forbidden; scored fixtures carry queryHash and source.ref only.`);
    }
  }
}

function validateSnapshot(value: unknown): void {
  const snapshot = requireRecord(value, "candidateSnapshot");
  requireExactKeys(snapshot, "candidateSnapshot", [
    "snapshotId",
    "catalogHash",
    "lexicalIndexHash",
    "embeddingIndexHash",
    "capturedAt",
    "codeVersion",
    "tuningVersion",
    "embedding"
  ]);
  const snapshotId = requireSha256(snapshot.snapshotId, "candidateSnapshot.snapshotId");
  const catalogHash = requireSha256(snapshot.catalogHash, "candidateSnapshot.catalogHash");
  const lexicalIndexHash = requireSha256(snapshot.lexicalIndexHash, "candidateSnapshot.lexicalIndexHash");
  const embeddingIndexHash = requireSha256(snapshot.embeddingIndexHash, "candidateSnapshot.embeddingIndexHash");
  const capturedAt = requireIsoTimestamp(snapshot.capturedAt, "candidateSnapshot.capturedAt");
  const codeVersion = requireString(snapshot.codeVersion, "candidateSnapshot.codeVersion");
  const tuningVersion = requireString(snapshot.tuningVersion, "candidateSnapshot.tuningVersion");
  const embedding = requireRecord(snapshot.embedding, "candidateSnapshot.embedding");
  requireExactKeys(embedding, "candidateSnapshot.embedding", ["provider", "model", "version", "dimensions"]);
  const provider = requireString(embedding.provider, "candidateSnapshot.embedding.provider");
  const model = requireString(embedding.model, "candidateSnapshot.embedding.model");
  const version = requireString(embedding.version, "candidateSnapshot.embedding.version");
  const dimensions = requireInteger(embedding.dimensions, "candidateSnapshot.embedding.dimensions", 1);
  const expectedSnapshotId = canonicalSkillRetrievalSnapshotId({
    catalogHash,
    lexicalIndexHash,
    embeddingIndexHash,
    capturedAt,
    codeVersion,
    tuningVersion,
    embedding: { provider, model, version, dimensions }
  });
  if (snapshotId !== expectedSnapshotId) {
    throw new Error(`candidateSnapshot.snapshotId does not match its canonical catalog/index/provider metadata hash ${expectedSnapshotId}.`);
  }
}

function validateJudgments(value: unknown, path: string): SkillRetrievalJudgment[] {
  const judgments = requireArray(value, path);
  if (judgments.length === 0) throw new Error(`${path} must be non-empty.`);
  const judgedSlugs = new Set<string>();
  judgments.forEach((judgmentValue, judgmentIndex) => {
    const judgmentPath = `${path}[${judgmentIndex}]`;
    const judgment = requireRecord(judgmentValue, judgmentPath);
    requireExactKeys(judgment, judgmentPath, ["skillSlug", "grade", "rationaleCode"]);
    const skillSlug = requireSkillSlug(judgment.skillSlug, `${judgmentPath}.skillSlug`);
    if (judgedSlugs.has(skillSlug)) throw new Error(`${path} has duplicate judgment ${skillSlug}.`);
    judgedSlugs.add(skillSlug);
    const grade = requireInteger(judgment.grade, `${judgmentPath}.grade`, 0);
    if (grade > 3) throw new Error(`${judgmentPath}.grade must be <= 3.`);
    requireEnum(judgment.rationaleCode, `${judgmentPath}.rationaleCode`, [
      "direct-match",
      "supports-task",
      "partial-match",
      "lexical-decoy",
      "semantic-decoy",
      "wrong-scope",
      "stale",
      "unrelated",
      "harmful",
      "abstention"
    ] as const);
  });
  return judgments as SkillRetrievalJudgment[];
}

function canonicalJudgments(judgments: readonly SkillRetrievalJudgment[]): SkillRetrievalJudgment[] {
  return [...judgments]
    .map((judgment) => ({ ...judgment }))
    .sort((left, right) => left.skillSlug.localeCompare(right.skillSlug));
}

function sameJudgmentSet(left: readonly SkillRetrievalJudgment[], right: readonly SkillRetrievalJudgment[]): boolean {
  return canonicalSerialize(canonicalJudgments(left), "judgments.left") ===
    canonicalSerialize(canonicalJudgments(right), "judgments.right");
}

function sameJudgedSkillUniverse(left: readonly SkillRetrievalJudgment[], right: readonly SkillRetrievalJudgment[]): boolean {
  const leftSlugs = [...left].map((judgment) => judgment.skillSlug).sort();
  const rightSlugs = [...right].map((judgment) => judgment.skillSlug).sort();
  return canonicalSerialize(leftSlugs, "judgments.leftSlugs") ===
    canonicalSerialize(rightSlugs, "judgments.rightSlugs");
}

function validateAnnotationContributor(value: unknown, path: string): string {
  const contributor = requireRecord(value, path);
  requireExactKeys(contributor, path, ["annotatorId"]);
  return requireOpaqueLabel(contributor.annotatorId, `${path}.annotatorId`);
}

function validateAnnotations(value: unknown, queries: readonly PairedSkillRetrievalQuery[]): void {
  const annotations = requireRecord(value, "annotations");
  requireExactKeys(annotations, "annotations", [
    "schemaVersion",
    "annotators",
    "adjudicator",
    "rows",
    "adjudications",
    "agreement"
  ]);
  if (annotations.schemaVersion !== "serai.skill-retrieval-annotations.v1") {
    throw new Error("annotations.schemaVersion must equal serai.skill-retrieval-annotations.v1.");
  }

  const annotators = requireArray(annotations.annotators, "annotations.annotators");
  if (annotators.length !== 2) throw new Error("annotations.annotators must contain exactly two independent annotators.");
  const annotatorIds = annotators.map((annotator, index) =>
    validateAnnotationContributor(annotator, `annotations.annotators[${index}]`)
  );
  if (new Set(annotatorIds).size !== 2) throw new Error("annotations.annotators must have distinct annotatorId values.");
  const adjudicatorId = validateAnnotationContributor(annotations.adjudicator, "annotations.adjudicator");
  if (annotatorIds.includes(adjudicatorId)) {
    throw new Error("annotations.adjudicator must be independent from both annotators.");
  }

  const queriesById = new Map(queries.map((query) => [query.queryId, query]));
  const rows = requireArray(annotations.rows, "annotations.rows");
  if (rows.length !== queries.length * 2) {
    throw new Error(`annotations.rows must contain exactly two rows per query (${queries.length * 2} total).`);
  }
  const rowsByQuery = new Map<string, Array<{ annotatorId: string; judgments: SkillRetrievalJudgment[] }>>();
  const rowKeys = new Set<string>();
  rows.forEach((rowValue, rowIndex) => {
    const path = `annotations.rows[${rowIndex}]`;
    const row = requireRecord(rowValue, path);
    requireExactKeys(row, path, ["queryId", "queryHash", "annotatorId", "completedAt", "sourceRef", "judgments"]);
    const queryId = requireOpaqueLabel(row.queryId, `${path}.queryId`);
    const query = queriesById.get(queryId);
    if (!query) throw new Error(`${path}.queryId does not reference a fixture query.`);
    const queryHash = requireSha256(row.queryHash, `${path}.queryHash`);
    if (queryHash !== query.queryHash) throw new Error(`${path}.queryHash does not match fixture query ${queryId}.`);
    const annotatorId = requireOpaqueLabel(row.annotatorId, `${path}.annotatorId`);
    if (!annotatorIds.includes(annotatorId)) throw new Error(`${path}.annotatorId is not declared in annotations.annotators.`);
    const rowKey = `${queryId}:${annotatorId}`;
    if (rowKeys.has(rowKey)) throw new Error(`annotations.rows has duplicate row ${rowKey}.`);
    rowKeys.add(rowKey);
    requireIsoTimestamp(row.completedAt, `${path}.completedAt`);
    requireOpaqueSourceRef(row.sourceRef, `${path}.sourceRef`);
    const judgments = validateJudgments(row.judgments, `${path}.judgments`);
    const queryRows = rowsByQuery.get(queryId) ?? [];
    queryRows.push({ annotatorId, judgments });
    rowsByQuery.set(queryId, queryRows);
  });

  for (const query of queries) {
    const queryRows = rowsByQuery.get(query.queryId) ?? [];
    if (queryRows.length !== 2 || new Set(queryRows.map((row) => row.annotatorId)).size !== 2) {
      throw new Error(`annotations.rows must contain both independent annotators for query ${query.queryId}.`);
    }
    if (!sameJudgedSkillUniverse(queryRows[0]!.judgments, queryRows[1]!.judgments)) {
      throw new Error(`annotations.rows for query ${query.queryId} must judge the same skill universe.`);
    }
  }

  const adjudications = requireArray(annotations.adjudications, "annotations.adjudications");
  if (adjudications.length !== queries.length) {
    throw new Error(`annotations.adjudications must contain exactly one final record per query (${queries.length} total).`);
  }
  const adjudicatedQueries = new Set<string>();
  adjudications.forEach((adjudicationValue, adjudicationIndex) => {
    const path = `annotations.adjudications[${adjudicationIndex}]`;
    const adjudication = requireRecord(adjudicationValue, path);
    requireExactKeys(adjudication, path, ["queryId", "queryHash", "adjudicatorId", "completedAt", "sourceRef", "judgments"]);
    const queryId = requireOpaqueLabel(adjudication.queryId, `${path}.queryId`);
    const query = queriesById.get(queryId);
    if (!query) throw new Error(`${path}.queryId does not reference a fixture query.`);
    if (adjudicatedQueries.has(queryId)) throw new Error(`annotations.adjudications has duplicate query ${queryId}.`);
    adjudicatedQueries.add(queryId);
    const queryHash = requireSha256(adjudication.queryHash, `${path}.queryHash`);
    if (queryHash !== query.queryHash) throw new Error(`${path}.queryHash does not match fixture query ${queryId}.`);
    const rowAdjudicatorId = requireOpaqueLabel(adjudication.adjudicatorId, `${path}.adjudicatorId`);
    if (rowAdjudicatorId !== adjudicatorId) throw new Error(`${path}.adjudicatorId does not match annotations.adjudicator.`);
    requireIsoTimestamp(adjudication.completedAt, `${path}.completedAt`);
    requireOpaqueSourceRef(adjudication.sourceRef, `${path}.sourceRef`);
    const judgments = validateJudgments(adjudication.judgments, `${path}.judgments`);
    const queryRows = rowsByQuery.get(queryId)!;
    if (!sameJudgedSkillUniverse(queryRows[0]!.judgments, judgments)) {
      throw new Error(`${path}.judgments must cover the same skill universe as both annotation rows.`);
    }
    if (!sameJudgmentSet(query.judgments, judgments)) {
      throw new Error(`${path}.judgments do not match the fixture's final judgments for query ${queryId}.`);
    }
  });

  const agreement = requireRecord(annotations.agreement, "annotations.agreement");
  requireExactKeys(agreement, "annotations.agreement", ["metric", "value", "minimum", "evidenceHash"]);
  requireEnum(agreement.metric, "annotations.agreement.metric", ["weighted-kappa"] as const);
  const agreementValue = requireFiniteNumber(agreement.value, "annotations.agreement.value");
  if (agreementValue < -1 || agreementValue > 1) {
    throw new Error("annotations.agreement.value must be between -1 and 1.");
  }
  const minimum = requireFiniteNumber(agreement.minimum, "annotations.agreement.minimum");
  if (minimum < 0 || minimum > 1) throw new Error("annotations.agreement.minimum must be between 0 and 1.");
  const evidenceHash = requireSha256(agreement.evidenceHash, "annotations.agreement.evidenceHash");
  const annotationEvidence = annotations as unknown as SkillRetrievalAnnotationEvidence;
  const expectedEvidenceHash = canonicalSkillRetrievalAnnotationEvidenceHash(annotationEvidence);
  if (evidenceHash !== expectedEvidenceHash) {
    throw new Error(`annotations.agreement.evidenceHash does not match canonical annotation evidence ${expectedEvidenceHash}.`);
  }
  const expectedAgreement = computeSkillRetrievalWeightedKappa(annotationEvidence);
  if (Math.abs(agreementValue - expectedAgreement) > 1e-12) {
    throw new Error(`annotations.agreement.value ${agreementValue} does not match recomputed weighted-kappa ${expectedAgreement}.`);
  }
}

function validateArm(value: unknown, path: string): void {
  const arm = requireRecord(value, path);
  requireExactKeys(arm, path, ["status", "complete", "degraded", "elapsedMs", "candidates"]);
  const status = requireEnum(arm.status, `${path}.status`, ["ok", "abstained", "timeout", "error"] as const);
  const complete = requireBoolean(arm.complete, `${path}.complete`);
  requireBoolean(arm.degraded, `${path}.degraded`);
  const elapsedMs = requireFiniteNumber(arm.elapsedMs, `${path}.elapsedMs`);
  if (elapsedMs < 0) throw new Error(`${path}.elapsedMs must be >= 0.`);
  const candidates = requireArray(arm.candidates, `${path}.candidates`);

  if (status === "ok" && !complete) throw new Error(`${path} status ok requires complete=true.`);
  if (status === "ok" && candidates.length === 0) throw new Error(`${path} empty successful output must use status abstained.`);
  if (status === "abstained" && (!complete || candidates.length > 0)) {
    throw new Error(`${path} status abstained requires complete=true and zero candidates.`);
  }
  if ((status === "timeout" || status === "error") && (complete || candidates.length > 0)) {
    throw new Error(`${path} status ${status} requires complete=false and zero candidates.`);
  }

  const candidateSlugs = new Set<string>();
  candidates.forEach((item, index) => {
    const candidate = requireRecord(item, `${path}.candidates[${index}]`);
    requireExactKeys(candidate, `${path}.candidates[${index}]`, ["skillSlug", "score", "exactMatch"]);
    const skillSlug = requireSkillSlug(candidate.skillSlug, `${path}.candidates[${index}].skillSlug`);
    if (candidateSlugs.has(skillSlug)) throw new Error(`${path} has duplicate candidate ${skillSlug}.`);
    candidateSlugs.add(skillSlug);
    requireFiniteNumber(candidate.score, `${path}.candidates[${index}].score`);
    requireBoolean(candidate.exactMatch, `${path}.candidates[${index}].exactMatch`);
  });
}

/**
 * Parse the scored artifact, not the restricted query corpus. Raw or redacted query text is
 * deliberately forbidden here: production traces contain hashes, and the comparison does not need
 * text after both arms have been captured against one frozen candidate snapshot.
 */
export function parsePairedSkillRetrievalFixture(value: unknown): PairedSkillRetrievalFixture {
  const fixture = requireRecord(value, "fixture");
  requireExactKeys(fixture, "fixture", [
    "schemaVersion",
    "corpusId",
    "corpusVersion",
    "k",
    "candidateSnapshot",
    "annotations",
    "queries"
  ]);
  if (fixture.schemaVersion !== PAIRED_SKILL_RETRIEVAL_SCHEMA_VERSION) {
    throw new Error(`fixture.schemaVersion must equal ${PAIRED_SKILL_RETRIEVAL_SCHEMA_VERSION}.`);
  }
  requireOpaqueLabel(fixture.corpusId, "fixture.corpusId");
  requireOpaqueLabel(fixture.corpusVersion, "fixture.corpusVersion");
  requireInteger(fixture.k, "fixture.k", 1);
  validateSnapshot(fixture.candidateSnapshot);

  const queries = requireArray(fixture.queries, "fixture.queries");
  if (queries.length === 0) throw new Error("fixture.queries must be non-empty.");
  const queryIds = new Set<string>();
  const queryHashes = new Set<string>();

  queries.forEach((item, queryIndex) => {
    const path = `fixture.queries[${queryIndex}]`;
    const query = requireRecord(item, path);
    rejectQueryText(query, path);
    requireExactKeys(query, path, ["queryId", "queryHash", "split", "stratum", "source", "judgments", "arms"]);
    const queryId = requireOpaqueLabel(query.queryId, `${path}.queryId`);
    if (queryIds.has(queryId)) throw new Error(`fixture has duplicate queryId ${queryId}.`);
    queryIds.add(queryId);
    const queryHash = requireSha256(query.queryHash, `${path}.queryHash`);
    if (queryHashes.has(queryHash)) throw new Error(`fixture has duplicate queryHash ${queryHash}.`);
    queryHashes.add(queryHash);
    requireEnum(query.split, `${path}.split`, ["train", "dev", "test"] as const);
    requireOpaqueLabel(query.stratum, `${path}.stratum`);

    const source = requireRecord(query.source, `${path}.source`);
    requireExactKeys(source, `${path}.source`, ["kind", "ref", "redactionVersion", "piiReviewed"]);
    requireEnum(source.kind, `${path}.source.kind`, ["human", "redacted-production", "friction", "synthetic"] as const);
    requireOpaqueSourceRef(source.ref, `${path}.source.ref`);
    requireOpaqueLabel(source.redactionVersion, `${path}.source.redactionVersion`);
    if (source.piiReviewed !== true) throw new Error(`${path}.source.piiReviewed must equal true.`);

    validateJudgments(query.judgments, `${path}.judgments`);

    const arms = requireRecord(query.arms, `${path}.arms`);
    requireExactKeys(arms, `${path}.arms`, ["lexical", "ann"]);
    validateArm(arms.lexical, `${path}.arms.lexical`);
    validateArm(arms.ann, `${path}.arms.ann`);
  });

  validateAnnotations(fixture.annotations, queries as unknown as PairedSkillRetrievalQuery[]);

  return JSON.parse(JSON.stringify(value)) as PairedSkillRetrievalFixture;
}

export function readPairedSkillRetrievalFixture(path: string | URL): PairedSkillRetrievalFixture {
  return parsePairedSkillRetrievalFixture(JSON.parse(readFileSync(path, "utf8")));
}

function canonicalSerialize(value: unknown, path: string): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`Non-finite number at ${path}.`);
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item, index) => canonicalSerialize(item, `${path}[${index}]`)).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) =>
        `${JSON.stringify(key)}:${canonicalSerialize(record[key], `${path}.${key}`)}`
      ).join(",")}}`;
    }
    default:
      throw new TypeError(`Unsupported ${typeof value} at ${path}.`);
  }
}

function fixtureHash(fixture: PairedSkillRetrievalFixture): string {
  return createHash("sha256").update(canonicalSerialize(fixture, "$"), "utf8").digest("hex");
}

function canonicalAnnotationEvidence(evidence: SkillRetrievalAnnotationEvidence): SkillRetrievalAnnotationEvidence {
  return {
    schemaVersion: evidence.schemaVersion,
    annotators: [...evidence.annotators]
      .map((annotator) => ({ ...annotator }))
      .sort((left, right) => left.annotatorId.localeCompare(right.annotatorId)),
    adjudicator: { ...evidence.adjudicator },
    rows: [...evidence.rows]
      .map((row) => ({ ...row, judgments: canonicalJudgments(row.judgments) }))
      .sort((left, right) =>
        left.queryId.localeCompare(right.queryId) || left.annotatorId.localeCompare(right.annotatorId)
      ),
    adjudications: [...evidence.adjudications]
      .map((adjudication) => ({ ...adjudication, judgments: canonicalJudgments(adjudication.judgments) }))
      .sort((left, right) => left.queryId.localeCompare(right.queryId))
  };
}

/** Hash-only proof binding the exact row-level annotation and adjudication evidence. */
export function canonicalSkillRetrievalAnnotationEvidenceHash(
  evidence: SkillRetrievalAnnotationEvidence
): string {
  return createHash("sha256")
    .update(canonicalSerialize(canonicalAnnotationEvidence(evidence), "annotations"), "utf8")
    .digest("hex");
}

/**
 * Quadratic weighted Cohen's kappa over every query-skill grade pair. Both annotators must grade
 * the same skill universe per query; the strict fixture parser enforces that invariant before use.
 */
export function computeSkillRetrievalWeightedKappa(evidence: SkillRetrievalAnnotationEvidence): number {
  if (evidence.annotators.length !== 2) {
    throw new Error("weighted-kappa requires exactly two annotators.");
  }
  const [leftAnnotator, rightAnnotator] = evidence.annotators;
  if (!leftAnnotator || !rightAnnotator || leftAnnotator.annotatorId === rightAnnotator.annotatorId) {
    throw new Error("weighted-kappa requires two distinct annotators.");
  }
  const rows = canonicalAnnotationEvidence(evidence).rows;
  const rowsByQuery = new Map<string, Map<string, SkillRetrievalJudgment[]>>();
  for (const row of rows) {
    const queryRows = rowsByQuery.get(row.queryId) ?? new Map<string, SkillRetrievalJudgment[]>();
    queryRows.set(row.annotatorId, row.judgments);
    rowsByQuery.set(row.queryId, queryRows);
  }

  const pairs: Array<[SkillRetrievalGrade, SkillRetrievalGrade]> = [];
  for (const [queryId, queryRows] of [...rowsByQuery].sort(([left], [right]) => left.localeCompare(right))) {
    const left = queryRows.get(leftAnnotator.annotatorId);
    const right = queryRows.get(rightAnnotator.annotatorId);
    if (!left || !right) throw new Error(`weighted-kappa is missing an annotator row for query ${queryId}.`);
    const rightGrades = new Map(right.map((judgment) => [judgment.skillSlug, judgment.grade]));
    if (!sameJudgedSkillUniverse(left, right)) {
      throw new Error(`weighted-kappa query ${queryId} has mismatched skill universes.`);
    }
    for (const judgment of canonicalJudgments(left)) {
      pairs.push([judgment.grade, rightGrades.get(judgment.skillSlug)!]);
    }
  }
  if (pairs.length === 0) throw new Error("weighted-kappa requires at least one paired grade.");

  const leftCounts = [0, 0, 0, 0];
  const rightCounts = [0, 0, 0, 0];
  let observedDisagreement = 0;
  for (const [left, right] of pairs) {
    leftCounts[left] = (leftCounts[left] ?? 0) + 1;
    rightCounts[right] = (rightCounts[right] ?? 0) + 1;
    observedDisagreement += ((left - right) ** 2) / 9;
  }
  observedDisagreement /= pairs.length;
  let expectedDisagreement = 0;
  for (let left = 0; left <= 3; left += 1) {
    for (let right = 0; right <= 3; right += 1) {
      expectedDisagreement +=
        ((left - right) ** 2 / 9) *
        (leftCounts[left]! / pairs.length) *
        (rightCounts[right]! / pairs.length);
    }
  }
  const value = expectedDisagreement === 0
    ? observedDisagreement === 0 ? 1 : 0
    : 1 - observedDisagreement / expectedDisagreement;
  return Math.round(value * 1e12) / 1e12;
}

export function canonicalSkillRetrievalSnapshotId(
  snapshot: Omit<SkillRetrievalCandidateSnapshot, "snapshotId">
): string {
  return createHash("sha256")
    .update(canonicalSerialize(snapshot, "candidateSnapshot"), "utf8")
    .digest("hex");
}

function sameTie(left: SkillRetrievalCandidate, right: SkillRetrievalCandidate): boolean {
  return left.exactMatch === right.exactMatch && left.score === right.score;
}

function rankCandidates(candidates: SkillRetrievalCandidate[]): SkillRetrievalCandidate[] {
  return [...candidates].sort((left, right) =>
    Number(right.exactMatch) - Number(left.exactMatch) ||
    right.score - left.score ||
    left.skillSlug.localeCompare(right.skillSlug)
  );
}

function topKCandidates(
  queryId: string,
  armName: SkillRetrievalArmName,
  arm: SkillRetrievalArmObservation,
  k: number
): SkillRetrievalCandidate[] {
  if (arm.status === "abstained") return [];
  const ranked = rankCandidates(arm.candidates);
  if (ranked.length > k && sameTie(ranked[k - 1]!, ranked[k]!)) {
    throw new Error(`query ${queryId} arm ${armName} has a tie group crossing k=${k}; provide a complete tie or a secondary score.`);
  }
  return ranked.slice(0, k);
}

function gain(grade: number): number {
  return 2 ** grade - 1;
}

function discount(rankIndex: number): number {
  return Math.log2(rankIndex + 2);
}

function dcg(grades: number[]): number {
  return grades.reduce((sum, grade, index) => sum + gain(grade) / discount(index), 0);
}

function tieAwareDcg(candidates: SkillRetrievalCandidate[], grades: Map<string, number>): number {
  let total = 0;
  let start = 0;
  while (start < candidates.length) {
    let end = start + 1;
    while (end < candidates.length && sameTie(candidates[start]!, candidates[end]!)) end += 1;
    const averageGain = candidates
      .slice(start, end)
      .reduce((sum, candidate) => sum + gain(grades.get(candidate.skillSlug) ?? 0), 0) / (end - start);
    for (let rankIndex = start; rankIndex < end; rankIndex += 1) {
      total += averageGain / discount(rankIndex);
    }
    start = end;
  }
  return total;
}

function tieAwareMrr(candidates: SkillRetrievalCandidate[], grades: Map<string, number>): number | null {
  let start = 0;
  while (start < candidates.length) {
    let end = start + 1;
    while (end < candidates.length && sameTie(candidates[start]!, candidates[end]!)) end += 1;
    if (candidates.slice(start, end).some((candidate) => (grades.get(candidate.skillSlug) ?? 0) >= 2)) {
      const midRank = ((start + 1) + end) / 2;
      return 1 / midRank;
    }
    start = end;
  }
  return 0;
}

function scoreRankedArm(
  query: PairedSkillRetrievalQuery,
  armName: SkillRetrievalArmName,
  topK: SkillRetrievalCandidate[],
  k: number
): SkillRetrievalRankMetrics {
  const grades = new Map(query.judgments.map((judgment) => [judgment.skillSlug, judgment.grade]));
  for (const candidate of topK) {
    if (!grades.has(candidate.skillSlug)) {
      throw new Error(`query ${query.queryId} arm ${armName} top-k candidate ${candidate.skillSlug} has no judgment.`);
    }
  }

  const relevant = query.judgments.filter((judgment) => judgment.grade >= 2);
  const foundRelevant = new Set(topK.filter((candidate) => (grades.get(candidate.skillSlug) ?? 0) >= 2).map((candidate) => candidate.skillSlug));
  const idealGrades = query.judgments.map((judgment) => judgment.grade).sort((left, right) => right - left).slice(0, k);
  const idealDcg = dcg(idealGrades);

  return {
    recallAtK: relevant.length === 0 ? null : foundRelevant.size / relevant.length,
    ndcgAtK: idealDcg === 0 ? null : tieAwareDcg(topK, grades) / idealDcg,
    mrrAtK: relevant.length === 0 ? null : tieAwareMrr(topK, grades),
    harmfulHitRateAtK: topK.length === 0
      ? 0
      : topK.filter((candidate) => grades.get(candidate.skillSlug) === 0).length / topK.length
  };
}

function isScoreable(arm: SkillRetrievalArmObservation): boolean {
  return (arm.status === "ok" || arm.status === "abstained") && arm.complete && !arm.degraded;
}

function mean(values: Array<number | null>): number | null {
  const finite = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return finite.length === 0 ? null : finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

function quantile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? null;
}

function executionAggregate(queries: PairedSkillRetrievalQuery[], armName: SkillRetrievalArmName): SkillRetrievalArmAggregate["execution"] {
  const arms = queries.map((query) => query.arms[armName]);
  const total = arms.length;
  const count = (predicate: (arm: SkillRetrievalArmObservation) => boolean): number => arms.filter(predicate).length;
  const ok = count((arm) => arm.status === "ok");
  const abstained = count((arm) => arm.status === "abstained");
  const timeout = count((arm) => arm.status === "timeout");
  const error = count((arm) => arm.status === "error");
  const degraded = count((arm) => arm.degraded);
  const scoreable = count(isScoreable);
  const latencies = arms.map((arm) => arm.elapsedMs);
  return {
    total,
    ok,
    abstained,
    timeout,
    error,
    degraded,
    scoreable,
    timeoutRate: total === 0 ? 0 : timeout / total,
    errorRate: total === 0 ? 0 : error / total,
    degradedRate: total === 0 ? 0 : degraded / total,
    abstentionRate: total === 0 ? 0 : abstained / total,
    latencyMs: {
      samples: latencies.length,
      p50: quantile(latencies, 0.5),
      p95: quantile(latencies, 0.95)
    }
  };
}

function emptySplitCounts(): Record<SkillRetrievalSplit, number> {
  return { train: 0, dev: 0, test: 0 };
}

export function evaluatePairedSkillRetrieval(
  value: unknown,
  options: {
    minimumQueryCount?: number;
    minimumTestQueryCount?: number;
    minimumTestFraction?: number;
    minimumStratumCount?: number;
  } = {}
): PairedSkillRetrievalResult {
  const fixture = parsePairedSkillRetrievalFixture(value);
  const minimumQueryCount = options.minimumQueryCount ?? DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_QUERIES;
  if (!Number.isInteger(minimumQueryCount) || minimumQueryCount < 1) {
    throw new Error("minimumQueryCount must be an integer >= 1.");
  }
  const minimumTestQueryCount = options.minimumTestQueryCount ?? DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_TEST_QUERIES;
  if (!Number.isInteger(minimumTestQueryCount) || minimumTestQueryCount < 1) {
    throw new Error("minimumTestQueryCount must be an integer >= 1.");
  }
  const minimumTestFraction = options.minimumTestFraction ?? DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_TEST_FRACTION;
  if (!Number.isFinite(minimumTestFraction) || minimumTestFraction <= 0 || minimumTestFraction > 1) {
    throw new Error("minimumTestFraction must be > 0 and <= 1.");
  }
  const minimumStratumCount = options.minimumStratumCount ?? DEFAULT_PAIRED_SKILL_RETRIEVAL_MIN_STRATA;
  if (!Number.isInteger(minimumStratumCount) || minimumStratumCount < 1) {
    throw new Error("minimumStratumCount must be an integer >= 1.");
  }

  const lexicalMetrics: SkillRetrievalRankMetrics[] = [];
  const annMetrics: SkillRetrievalRankMetrics[] = [];
  const overlaps: Array<number | null> = [];
  const queryResults: PairedSkillRetrievalResult["queries"] = [];
  const splitQueries = emptySplitCounts();
  const pairedSplitQueries = emptySplitCounts();

  for (const query of fixture.queries) {
    splitQueries[query.split] += 1;
    const lexicalScoreable = isScoreable(query.arms.lexical);
    const annScoreable = isScoreable(query.arms.ann);
    const lexicalTop = lexicalScoreable ? topKCandidates(query.queryId, "lexical", query.arms.lexical, fixture.k) : [];
    const annTop = annScoreable ? topKCandidates(query.queryId, "ann", query.arms.ann, fixture.k) : [];

    // Validate judged coverage on every individually scoreable arm, even when its pair failed. This
    // prevents timeout survivorship from hiding an unjudged lexical or ANN result.
    if (lexicalScoreable) scoreRankedArm(query, "lexical", lexicalTop, fixture.k);
    if (annScoreable) scoreRankedArm(query, "ann", annTop, fixture.k);

    const unscoredReasons: string[] = [];
    if (!lexicalScoreable) unscoredReasons.push(`lexical:${query.arms.lexical.degraded ? "degraded" : query.arms.lexical.status}`);
    if (!annScoreable) unscoredReasons.push(`ann:${query.arms.ann.degraded ? "degraded" : query.arms.ann.status}`);
    const paired = lexicalScoreable && annScoreable;

    if (!paired) {
      queryResults.push({
        queryId: query.queryId,
        split: query.split,
        paired: false,
        unscoredReasons,
        lexical: null,
        ann: null,
        overlapAtK: null
      });
      continue;
    }

    pairedSplitQueries[query.split] += 1;
    const lexical = scoreRankedArm(query, "lexical", lexicalTop, fixture.k);
    const ann = scoreRankedArm(query, "ann", annTop, fixture.k);
    lexicalMetrics.push(lexical);
    annMetrics.push(ann);
    const lexicalSet = new Set(lexicalTop.map((candidate) => candidate.skillSlug));
    const annSet = new Set(annTop.map((candidate) => candidate.skillSlug));
    const union = new Set([...lexicalSet, ...annSet]);
    const intersection = [...lexicalSet].filter((slug) => annSet.has(slug)).length;
    const overlapAtK = union.size === 0 ? null : intersection / union.size;
    overlaps.push(overlapAtK);
    queryResults.push({
      queryId: query.queryId,
      split: query.split,
      paired: true,
      unscoredReasons: [],
      lexical,
      ann,
      overlapAtK
    });
  }

  const pairedScoredQueries = queryResults.filter((query) => query.paired).length;
  const positiveQueries = fixture.queries.filter((query) => query.judgments.some((judgment) => judgment.grade >= 2)).length;
  const negativeQueries = fixture.queries.length - positiveQueries;
  const sourceQueries: Record<SkillRetrievalQuerySourceKind, number> = {
    human: 0,
    "redacted-production": 0,
    friction: 0,
    synthetic: 0
  };
  const stratumQueries: Record<string, number> = {};
  for (const query of fixture.queries) {
    sourceQueries[query.source.kind] += 1;
    stratumQueries[query.stratum] = (stratumQueries[query.stratum] ?? 0) + 1;
  }
  const syntheticQueries = sourceQueries.synthetic;
  const sourceBackedQueries = sourceQueries.human + sourceQueries["redacted-production"];
  const insufficiencyReasons: string[] = [];

  if (fixture.queries.length < minimumQueryCount) {
    insufficiencyReasons.push(`total queries ${fixture.queries.length} < minimum ${minimumQueryCount}`);
  }
  if (pairedScoredQueries < minimumQueryCount) {
    insufficiencyReasons.push(`paired scored queries ${pairedScoredQueries} < minimum ${minimumQueryCount}`);
  }
  if (pairedScoredQueries !== fixture.queries.length) {
    insufficiencyReasons.push(`paired coverage ${pairedScoredQueries}/${fixture.queries.length}; every query needs two complete non-degraded arms`);
  }
  if (fixture.annotations.agreement.value < fixture.annotations.agreement.minimum) {
    insufficiencyReasons.push(
      `${fixture.annotations.agreement.metric} ${fixture.annotations.agreement.value} < minimum ${fixture.annotations.agreement.minimum}`
    );
  }
  if (sourceBackedQueries / fixture.queries.length < 0.5) insufficiencyReasons.push("source-backed query share is below 50%");
  if (syntheticQueries / fixture.queries.length > 0.25) insufficiencyReasons.push("synthetic query share exceeds 25%");
  if (positiveQueries === 0) insufficiencyReasons.push("no positive queries with grade >= 2 judgments");
  if (negativeQueries === 0) insufficiencyReasons.push("no negative or abstention queries");
  const requiredTestQueries = Math.max(minimumTestQueryCount, Math.ceil(fixture.queries.length * minimumTestFraction));
  if (splitQueries.test < requiredTestQueries) {
    insufficiencyReasons.push(`held-out test queries ${splitQueries.test} < required ${requiredTestQueries}`);
  }
  if (pairedSplitQueries.test !== splitQueries.test) insufficiencyReasons.push("held-out test split has incomplete paired coverage");
  if (Object.keys(stratumQueries).length < minimumStratumCount) {
    insufficiencyReasons.push(`distinct strata ${Object.keys(stratumQueries).length} < minimum ${minimumStratumCount}`);
  }

  const armAggregate = (
    metrics: SkillRetrievalRankMetrics[],
    armName: SkillRetrievalArmName
  ): SkillRetrievalArmAggregate => ({
    pairedScoredQueryCount: metrics.length,
    meanRecallAtK: mean(metrics.map((metric) => metric.recallAtK)),
    meanNdcgAtK: mean(metrics.map((metric) => metric.ndcgAtK)),
    meanMrrAtK: mean(metrics.map((metric) => metric.mrrAtK)),
    meanHarmfulHitRateAtK: mean(metrics.map((metric) => metric.harmfulHitRateAtK)),
    execution: executionAggregate(fixture.queries, armName)
  });

  const pairedDeltas = (
    field: keyof SkillRetrievalRankMetrics
  ): Array<number | null> => lexicalMetrics.map((lexical, index) => {
    const ann = annMetrics[index];
    if (!ann || lexical[field] === null || ann[field] === null) return null;
    return ann[field] - lexical[field];
  });

  return {
    schemaVersion: "serai.skill-retrieval-comparison.v1",
    fixtureHash: fixtureHash(fixture),
    corpusId: fixture.corpusId,
    corpusVersion: fixture.corpusVersion,
    candidateSnapshotId: fixture.candidateSnapshot.snapshotId,
    k: fixture.k,
    minimumQueryCount,
    minimumTestQueryCount: Math.max(minimumTestQueryCount, Math.ceil(fixture.queries.length * minimumTestFraction)),
    minimumStratumCount,
    evidenceStatus: insufficiencyReasons.length === 0 ? "sufficient-for-paired-measurement" : "insufficient-data",
    insufficiencyReasons,
    coverage: {
      totalQueries: fixture.queries.length,
      pairedScoredQueries,
      pairedCoverage: pairedScoredQueries / fixture.queries.length,
      positiveQueries,
      negativeQueries,
      sourceBackedQueries,
      syntheticQueries,
      sourceQueries,
      stratumQueries,
      splitQueries,
      pairedSplitQueries
    },
    arms: {
      lexical: armAggregate(lexicalMetrics, "lexical"),
      ann: armAggregate(annMetrics, "ann")
    },
    pair: {
      meanOverlapAtK: mean(overlaps),
      meanAnnMinusLexicalRecallAtK: mean(pairedDeltas("recallAtK")),
      meanAnnMinusLexicalNdcgAtK: mean(pairedDeltas("ndcgAtK")),
      meanAnnMinusLexicalMrrAtK: mean(pairedDeltas("mrrAtK")),
      meanAnnMinusLexicalHarmfulHitRateAtK: mean(pairedDeltas("harmfulHitRateAtK"))
    },
    queries: queryResults
  };
}
