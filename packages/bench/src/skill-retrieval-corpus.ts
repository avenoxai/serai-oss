import { createHash } from "node:crypto";
import { redactSecretsForEmbedding } from "@serai/core";
import type {
  SkillRetrievalQuerySourceKind,
  SkillRetrievalSplit
} from "./skill-retrieval-compare.js";

export const RESTRICTED_SKILL_RETRIEVAL_CORPUS_SCHEMA_VERSION =
  "serai.skill-retrieval-restricted-corpus.v1" as const;
export const SKILL_RETRIEVAL_CORPUS_SEED_SCHEMA_VERSION =
  "serai.skill-retrieval-corpus-seed.v1" as const;
export const SKILL_RETRIEVAL_LEAKAGE_PROOF_SCHEMA_VERSION =
  "serai.skill-retrieval-leakage-proof.v1" as const;
export const SKILL_RETRIEVAL_SPLIT_ALGORITHM = "exact-grouped-dp.v1" as const;
export const MAX_RESTRICTED_SKILL_RETRIEVAL_QUERIES = 250;

const SPLITS = ["train", "dev", "test"] as const satisfies readonly SkillRetrievalSplit[];
const SOURCE_KINDS = ["human", "redacted-production", "friction"] as const;
const MAX_WEIGHT = 1_000_000;
const MAX_QUERY_TEXT_LENGTH = 8_192;

type SourceBackedSkillRetrievalQueryKind = Exclude<SkillRetrievalQuerySourceKind, "synthetic">;
type SplitCounts = Record<SkillRetrievalSplit, number>;

export interface RestrictedSkillRetrievalCorpus {
  schemaVersion: typeof RESTRICTED_SKILL_RETRIEVAL_CORPUS_SCHEMA_VERSION;
  corpusId: string;
  corpusVersion: string;
  provenance: {
    authorId: string;
    reviewerId: string;
    reviewedAt: string;
    sourceRef: string;
  };
  splitPolicy: {
    algorithm: typeof SKILL_RETRIEVAL_SPLIT_ALGORITHM;
    seed: string;
    weights: SplitCounts;
    minimumQueries: SplitCounts;
    toleranceQueries: SplitCounts;
  };
  queries: RestrictedSkillRetrievalQuery[];
}

export interface RestrictedSkillRetrievalQuery {
  queryId: string;
  redactedText: string;
  stratum: string;
  source: {
    kind: SourceBackedSkillRetrievalQueryKind;
    ref: string;
    redactionVersion: string;
    piiReviewed: true;
  };
  leakageKeyHashes: string[];
}

export interface SkillRetrievalCorpusSeedQuery {
  queryId: string;
  queryHash: string;
  split: SkillRetrievalSplit;
  stratum: string;
  source: RestrictedSkillRetrievalQuery["source"];
  leakageGroupHash: string;
}

export interface SkillRetrievalLeakageProofGroup {
  groupHash: string;
  split: SkillRetrievalSplit;
  leakageKeyHashes: string[];
  queries: Array<{
    queryId: string;
    queryHash: string;
  }>;
}

export interface SkillRetrievalCorpusSeed {
  schemaVersion: typeof SKILL_RETRIEVAL_CORPUS_SEED_SCHEMA_VERSION;
  corpusId: string;
  corpusVersion: string;
  provenance: RestrictedSkillRetrievalCorpus["provenance"];
  splitPolicy: {
    algorithm: typeof SKILL_RETRIEVAL_SPLIT_ALGORITHM;
    seedHash: string;
    weights: SplitCounts;
    minimumQueries: SplitCounts;
    toleranceQueries: SplitCounts;
  };
  queries: SkillRetrievalCorpusSeedQuery[];
  leakageProof: {
    schemaVersion: typeof SKILL_RETRIEVAL_LEAKAGE_PROOF_SCHEMA_VERSION;
    algorithm: typeof SKILL_RETRIEVAL_SPLIT_ALGORITHM;
    seedHash: string;
    groupCount: number;
    targetQueries: SplitCounts;
    actualQueries: SplitCounts;
    absoluteDeviationQueries: SplitCounts;
    toleranceQueries: SplitCounts;
    minimumQueries: SplitCounts;
    groups: SkillRetrievalLeakageProofGroup[];
    assignmentHash: string;
  };
  corpusHash: string;
}

interface ParsedRestrictedQuery extends RestrictedSkillRetrievalQuery {
  normalizedText: string;
  queryHash: string;
}

type ParsedRestrictedCorpus = Omit<RestrictedSkillRetrievalCorpus, "queries"> & {
  queries: ParsedRestrictedQuery[];
};

interface CompiledGroup {
  groupHash: string;
  leakageKeyHashes: string[];
  members: ParsedRestrictedQuery[];
}

interface SplitGroup {
  groupHash: string;
  memberCount: number;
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
    if (!allowedKeys.has(key)) throw new Error(`${path}.${key} is not allowed.`);
  }
  for (const key of allowed) {
    if (!(key in record)) throw new Error(`${path}.${key} is required.`);
  }
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${path} must be a non-empty string.`);
  }
  return value;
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

function requireSha256(value: unknown, path: string): string {
  const digest = requireString(value, path);
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`${path} must be a lowercase SHA-256 hex digest.`);
  return digest;
}

function requireIsoTimestamp(value: unknown, path: string): string {
  const timestamp = requireString(value, path);
  if (!Number.isFinite(Date.parse(timestamp))) throw new Error(`${path} must be an ISO timestamp.`);
  return timestamp;
}

function requireInteger(value: unknown, path: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${path} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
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

function requireTrue(value: unknown, path: string): true {
  if (value !== true) throw new Error(`${path} must be true; automated credential redaction does not replace human PII review.`);
  return true;
}

function canonicalSerialize(value: unknown, path: string): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} contains a non-finite number.`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalSerialize(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalSerialize(value[key], `${path}.${key}`)}`
    ).join(",")}}`;
  }
  throw new Error(`${path} contains a non-JSON value.`);
}

function canonicalHash(value: unknown, path: string): string {
  return createHash("sha256").update(canonicalSerialize(value, path), "utf8").digest("hex");
}

function domainHash(domain: string, ...parts: string[]): string {
  const hash = createHash("sha256").update(domain, "utf8");
  for (const part of parts) hash.update("\0", "utf8").update(part, "utf8");
  return hash.digest("hex");
}

export function normalizeRestrictedSkillRetrievalQueryText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function canonicalRestrictedSkillRetrievalQueryHash(value: string): string {
  return domainHash("serai.skill-retrieval-query.v1", normalizeRestrictedSkillRetrievalQueryText(value));
}

function requireCounts(
  value: unknown,
  path: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER
): SplitCounts {
  const record = requireRecord(value, path);
  requireExactKeys(record, path, SPLITS);
  return {
    train: requireInteger(record.train, `${path}.train`, minimum, maximum),
    dev: requireInteger(record.dev, `${path}.dev`, minimum, maximum),
    test: requireInteger(record.test, `${path}.test`, minimum, maximum)
  };
}

function requireSortedUniqueSha256Array(value: unknown, path: string): string[] {
  const values = requireArray(value, path).map((entry, index) => requireSha256(entry, `${path}[${index}]`));
  if (values.length === 0) throw new Error(`${path} must be non-empty.`);
  const unique = [...new Set(values)].sort();
  if (unique.length !== values.length) throw new Error(`${path} must not contain duplicate hashes.`);
  return unique;
}

function parseRestrictedCorpus(value: unknown): ParsedRestrictedCorpus {
  const corpus = requireRecord(value, "restrictedCorpus");
  requireExactKeys(corpus, "restrictedCorpus", [
    "schemaVersion",
    "corpusId",
    "corpusVersion",
    "provenance",
    "splitPolicy",
    "queries"
  ]);
  if (corpus.schemaVersion !== RESTRICTED_SKILL_RETRIEVAL_CORPUS_SCHEMA_VERSION) {
    throw new Error(`restrictedCorpus.schemaVersion must equal ${RESTRICTED_SKILL_RETRIEVAL_CORPUS_SCHEMA_VERSION}.`);
  }
  const corpusId = requireOpaqueLabel(corpus.corpusId, "restrictedCorpus.corpusId");
  const corpusVersion = requireOpaqueLabel(corpus.corpusVersion, "restrictedCorpus.corpusVersion");

  const provenanceRecord = requireRecord(corpus.provenance, "restrictedCorpus.provenance");
  requireExactKeys(provenanceRecord, "restrictedCorpus.provenance", [
    "authorId",
    "reviewerId",
    "reviewedAt",
    "sourceRef"
  ]);
  const provenance = {
    authorId: requireOpaqueLabel(provenanceRecord.authorId, "restrictedCorpus.provenance.authorId"),
    reviewerId: requireOpaqueLabel(provenanceRecord.reviewerId, "restrictedCorpus.provenance.reviewerId"),
    reviewedAt: requireIsoTimestamp(provenanceRecord.reviewedAt, "restrictedCorpus.provenance.reviewedAt"),
    sourceRef: requireOpaqueSourceRef(provenanceRecord.sourceRef, "restrictedCorpus.provenance.sourceRef")
  };
  if (provenance.authorId === provenance.reviewerId) {
    throw new Error("restrictedCorpus.provenance.reviewerId must be independent from authorId.");
  }

  const policyRecord = requireRecord(corpus.splitPolicy, "restrictedCorpus.splitPolicy");
  requireExactKeys(policyRecord, "restrictedCorpus.splitPolicy", [
    "algorithm",
    "seed",
    "weights",
    "minimumQueries",
    "toleranceQueries"
  ]);
  if (policyRecord.algorithm !== SKILL_RETRIEVAL_SPLIT_ALGORITHM) {
    throw new Error(`restrictedCorpus.splitPolicy.algorithm must equal ${SKILL_RETRIEVAL_SPLIT_ALGORITHM}.`);
  }
  const splitPolicy = {
    algorithm: SKILL_RETRIEVAL_SPLIT_ALGORITHM,
    seed: requireOpaqueLabel(policyRecord.seed, "restrictedCorpus.splitPolicy.seed"),
    weights: requireCounts(policyRecord.weights, "restrictedCorpus.splitPolicy.weights", 1, MAX_WEIGHT),
    minimumQueries: requireCounts(policyRecord.minimumQueries, "restrictedCorpus.splitPolicy.minimumQueries", 1),
    toleranceQueries: requireCounts(policyRecord.toleranceQueries, "restrictedCorpus.splitPolicy.toleranceQueries", 0)
  };

  const queryValues = requireArray(corpus.queries, "restrictedCorpus.queries");
  if (queryValues.length === 0 || queryValues.length > MAX_RESTRICTED_SKILL_RETRIEVAL_QUERIES) {
    throw new Error(
      `restrictedCorpus.queries must contain between 1 and ${MAX_RESTRICTED_SKILL_RETRIEVAL_QUERIES} rows.`
    );
  }
  const queryIds = new Set<string>();
  const queryHashes = new Set<string>();
  const queries = queryValues.map((queryValue, index): ParsedRestrictedQuery => {
    const path = `restrictedCorpus.queries[${index}]`;
    const query = requireRecord(queryValue, path);
    requireExactKeys(query, path, ["queryId", "redactedText", "stratum", "source", "leakageKeyHashes"]);
    const queryId = requireOpaqueLabel(query.queryId, `${path}.queryId`);
    if (queryIds.has(queryId)) throw new Error(`restrictedCorpus.queries has duplicate queryId ${queryId}.`);
    queryIds.add(queryId);

    const redactedText = requireString(query.redactedText, `${path}.redactedText`);
    if (redactedText.length > MAX_QUERY_TEXT_LENGTH) {
      throw new Error(`${path}.redactedText exceeds ${MAX_QUERY_TEXT_LENGTH} characters.`);
    }
    const secretScan = redactSecretsForEmbedding(redactedText);
    if (secretScan.redacted) {
      throw new Error(`${path}.redactedText still contains credential-like material (${secretScan.types.sort().join(",")}).`);
    }
    const normalizedText = normalizeRestrictedSkillRetrievalQueryText(redactedText);
    if (normalizedText.length === 0) throw new Error(`${path}.redactedText is empty after canonical normalization.`);
    const queryHash = canonicalRestrictedSkillRetrievalQueryHash(redactedText);
    if (queryHashes.has(queryHash)) {
      throw new Error(`restrictedCorpus.queries has duplicate canonical queryHash ${queryHash}.`);
    }
    queryHashes.add(queryHash);

    const sourceRecord = requireRecord(query.source, `${path}.source`);
    requireExactKeys(sourceRecord, `${path}.source`, ["kind", "ref", "redactionVersion", "piiReviewed"]);
    const source = {
      kind: requireEnum(sourceRecord.kind, `${path}.source.kind`, SOURCE_KINDS),
      ref: requireOpaqueSourceRef(sourceRecord.ref, `${path}.source.ref`),
      redactionVersion: requireOpaqueLabel(sourceRecord.redactionVersion, `${path}.source.redactionVersion`),
      piiReviewed: requireTrue(sourceRecord.piiReviewed, `${path}.source.piiReviewed`)
    };
    return {
      queryId,
      redactedText,
      normalizedText,
      queryHash,
      stratum: requireOpaqueLabel(query.stratum, `${path}.stratum`),
      source,
      leakageKeyHashes: requireSortedUniqueSha256Array(query.leakageKeyHashes, `${path}.leakageKeyHashes`)
    };
  }).sort((left, right) => left.queryId.localeCompare(right.queryId));

  return {
    schemaVersion: RESTRICTED_SKILL_RETRIEVAL_CORPUS_SCHEMA_VERSION,
    corpusId,
    corpusVersion,
    provenance,
    splitPolicy,
    queries
  };
}

export function canonicalSkillRetrievalLeakageGroupHash(
  leakageKeyHashes: readonly string[],
  queries: ReadonlyArray<{ queryId: string; queryHash: string }>
): string {
  return canonicalHash({
    schemaVersion: SKILL_RETRIEVAL_LEAKAGE_PROOF_SCHEMA_VERSION,
    leakageKeyHashes,
    queries
  }, "leakageGroup");
}

function compileGroups(queries: ParsedRestrictedQuery[]): CompiledGroup[] {
  const parents = queries.map((_, index) => index);
  const root = (index: number): number => {
    let current = index;
    while (parents[current] !== current) current = parents[current]!;
    while (parents[index] !== index) {
      const next = parents[index]!;
      parents[index] = current;
      index = next;
    }
    return current;
  };
  const union = (left: number, right: number): void => {
    const leftRoot = root(left);
    const rightRoot = root(right);
    if (leftRoot === rightRoot) return;
    if (leftRoot < rightRoot) parents[rightRoot] = leftRoot;
    else parents[leftRoot] = rightRoot;
  };

  const firstByLeakageKey = new Map<string, number>();
  queries.forEach((query, queryIndex) => {
    for (const key of query.leakageKeyHashes) {
      const first = firstByLeakageKey.get(key);
      if (first === undefined) firstByLeakageKey.set(key, queryIndex);
      else union(first, queryIndex);
    }
  });

  const membersByRoot = new Map<number, ParsedRestrictedQuery[]>();
  queries.forEach((query, index) => {
    const queryRoot = root(index);
    const members = membersByRoot.get(queryRoot) ?? [];
    members.push(query);
    membersByRoot.set(queryRoot, members);
  });

  return [...membersByRoot.values()].map((members): CompiledGroup => {
    members.sort((left, right) => left.queryId.localeCompare(right.queryId));
    const leakageKeyHashes = [...new Set(members.flatMap((member) => member.leakageKeyHashes))].sort();
    const proofQueries = members.map((member) => ({ queryId: member.queryId, queryHash: member.queryHash }));
    const groupHash = canonicalSkillRetrievalLeakageGroupHash(leakageKeyHashes, proofQueries);
    return {
      groupHash,
      leakageKeyHashes,
      members
    };
  });
}

function orderSplitGroups<T extends SplitGroup>(groups: readonly T[], seedHash: string): T[] {
  return [...groups].sort((left, right) =>
    right.memberCount - left.memberCount ||
    domainHash("serai.skill-retrieval-split-order.v1", seedHash, left.groupHash).localeCompare(
      domainHash("serai.skill-retrieval-split-order.v1", seedHash, right.groupHash)
    ) ||
    left.groupHash.localeCompare(right.groupHash)
  );
}

function computeTargetQueries(total: number, weights: SplitCounts): SplitCounts {
  const weightTotal = weights.train + weights.dev + weights.test;
  const targets: SplitCounts = { train: 0, dev: 0, test: 0 };
  const remainders: Array<{ split: SkillRetrievalSplit; remainder: number; order: number }> = [];
  let assigned = 0;
  SPLITS.forEach((split, order) => {
    const product = total * weights[split];
    const floor = Math.floor(product / weightTotal);
    targets[split] = floor;
    assigned += floor;
    remainders.push({ split, remainder: product % weightTotal, order });
  });
  remainders.sort((left, right) => right.remainder - left.remainder || left.order - right.order);
  for (let index = 0; index < total - assigned; index += 1) {
    targets[remainders[index]!.split] += 1;
  }
  return targets;
}

function splitCounts(train: number, dev: number, total: number): SplitCounts {
  return { train, dev, test: total - train - dev };
}

function objective(counts: SplitCounts, targets: SplitCounts, assignment: string): [number, number, string] {
  const deviations = SPLITS.map((split) => Math.abs(counts[split] - targets[split]));
  return [Math.max(...deviations), deviations.reduce((sum, value) => sum + value, 0), assignment];
}

function compareObjective(left: [number, number, string], right: [number, number, string]): number {
  return left[0] - right[0] || left[1] - right[1] || left[2].localeCompare(right[2]);
}

function assignGroups(
  groups: readonly SplitGroup[],
  totalQueries: number,
  targets: SplitCounts,
  minimumQueries: SplitCounts,
  toleranceQueries: SplitCounts
): Map<string, SkillRetrievalSplit> {
  let states = new Map<string, string>([["0,0", ""]]);
  for (const group of groups) {
    const size = group.memberCount;
    const next = new Map<string, string>();
    for (const [stateKey, assignment] of states) {
      const [train, dev] = stateKey.split(",").map(Number) as [number, number];
      SPLITS.forEach((split, splitIndex) => {
        const nextTrain = train + (split === "train" ? size : 0);
        const nextDev = dev + (split === "dev" ? size : 0);
        if (nextTrain + nextDev > totalQueries) return;
        const key = `${nextTrain},${nextDev}`;
        const candidate = `${assignment}${splitIndex}`;
        const current = next.get(key);
        if (current === undefined || candidate.localeCompare(current) < 0) next.set(key, candidate);
      });
    }
    states = next;
  }

  let best: { assignment: string; counts: SplitCounts; score: [number, number, string] } | undefined;
  for (const [stateKey, assignment] of states) {
    const [train, dev] = stateKey.split(",").map(Number) as [number, number];
    const counts = splitCounts(train, dev, totalQueries);
    if (SPLITS.some((split) => counts[split] < minimumQueries[split])) continue;
    const score = objective(counts, targets, assignment);
    if (!best || compareObjective(score, best.score) < 0) best = { assignment, counts, score };
  }
  if (!best) {
    throw new Error(
      `split policy is infeasible: no whole-group assignment satisfies minimumQueries ${canonicalSerialize(minimumQueries, "minimumQueries")}.`
    );
  }
  const deviations = Object.fromEntries(SPLITS.map((split) => [
    split,
    Math.abs(best!.counts[split] - targets[split])
  ])) as SplitCounts;
  const exceeded = SPLITS.filter((split) => deviations[split] > toleranceQueries[split]);
  if (exceeded.length > 0) {
    throw new Error(
      `split policy is infeasible within tolerance: optimal counts ${canonicalSerialize(best.counts, "actualQueries")}, ` +
      `targets ${canonicalSerialize(targets, "targetQueries")}, deviations ${canonicalSerialize(deviations, "deviations")}, ` +
      `tolerance ${canonicalSerialize(toleranceQueries, "toleranceQueries")}.`
    );
  }

  return new Map(groups.map((group, index) => [group.groupHash, SPLITS[Number(best!.assignment[index])]!]));
}

function countQueries(queries: readonly SkillRetrievalCorpusSeedQuery[]): SplitCounts {
  const counts: SplitCounts = { train: 0, dev: 0, test: 0 };
  for (const query of queries) counts[query.split] += 1;
  return counts;
}

function absoluteDeviation(actual: SplitCounts, target: SplitCounts): SplitCounts {
  return {
    train: Math.abs(actual.train - target.train),
    dev: Math.abs(actual.dev - target.dev),
    test: Math.abs(actual.test - target.test)
  };
}

export function canonicalSkillRetrievalCorpusSeedHash(
  seed: Omit<SkillRetrievalCorpusSeed, "corpusHash">
): string {
  return canonicalHash(seed, "skillRetrievalCorpusSeed");
}

export function canonicalSkillRetrievalLeakageAssignmentHash(
  groups: readonly SkillRetrievalLeakageProofGroup[]
): string {
  return canonicalHash(groups, "leakageProof.groups");
}

export function compileRestrictedSkillRetrievalCorpus(value: unknown): SkillRetrievalCorpusSeed {
  const input = parseRestrictedCorpus(value);
  const seedHash = domainHash(
    "serai.skill-retrieval-split-seed.v1",
    input.splitPolicy.seed,
    input.corpusVersion
  );
  const groups = compileGroups(input.queries);
  if (groups.length < SPLITS.length) {
    throw new Error(`split policy is infeasible: ${groups.length} leakage groups cannot populate 3 non-empty splits.`);
  }
  const orderedGroups = orderSplitGroups(
    groups.map((group) => ({ groupHash: group.groupHash, memberCount: group.members.length })),
    seedHash
  );
  const targetQueries = computeTargetQueries(input.queries.length, input.splitPolicy.weights);
  const assignments = assignGroups(
    orderedGroups,
    input.queries.length,
    targetQueries,
    input.splitPolicy.minimumQueries,
    input.splitPolicy.toleranceQueries
  );
  const groupHashByQueryId = new Map<string, string>();
  groups.forEach((group) => group.members.forEach((member) => groupHashByQueryId.set(member.queryId, group.groupHash)));
  const queries: SkillRetrievalCorpusSeedQuery[] = input.queries.map((query) => {
    const leakageGroupHash = groupHashByQueryId.get(query.queryId)!;
    return {
      queryId: query.queryId,
      queryHash: query.queryHash,
      split: assignments.get(leakageGroupHash)!,
      stratum: query.stratum,
      source: { ...query.source },
      leakageGroupHash
    };
  });
  const proofGroups: SkillRetrievalLeakageProofGroup[] = groups.map((group) => ({
    groupHash: group.groupHash,
    split: assignments.get(group.groupHash)!,
    leakageKeyHashes: [...group.leakageKeyHashes],
    queries: group.members.map((member) => ({
      queryId: member.queryId,
      queryHash: member.queryHash
    }))
  })).sort((left, right) => left.groupHash.localeCompare(right.groupHash));
  const actualQueries = countQueries(queries);
  const withoutHash: Omit<SkillRetrievalCorpusSeed, "corpusHash"> = {
    schemaVersion: SKILL_RETRIEVAL_CORPUS_SEED_SCHEMA_VERSION,
    corpusId: input.corpusId,
    corpusVersion: input.corpusVersion,
    provenance: { ...input.provenance },
    splitPolicy: {
      algorithm: SKILL_RETRIEVAL_SPLIT_ALGORITHM,
      seedHash,
      weights: { ...input.splitPolicy.weights },
      minimumQueries: { ...input.splitPolicy.minimumQueries },
      toleranceQueries: { ...input.splitPolicy.toleranceQueries }
    },
    queries,
    leakageProof: {
      schemaVersion: SKILL_RETRIEVAL_LEAKAGE_PROOF_SCHEMA_VERSION,
      algorithm: SKILL_RETRIEVAL_SPLIT_ALGORITHM,
      seedHash,
      groupCount: proofGroups.length,
      targetQueries,
      actualQueries,
      absoluteDeviationQueries: absoluteDeviation(actualQueries, targetQueries),
      toleranceQueries: { ...input.splitPolicy.toleranceQueries },
      minimumQueries: { ...input.splitPolicy.minimumQueries },
      groups: proofGroups,
      assignmentHash: canonicalSkillRetrievalLeakageAssignmentHash(proofGroups)
    }
  };
  return { ...withoutHash, corpusHash: canonicalSkillRetrievalCorpusSeedHash(withoutHash) };
}

function sameCanonical(left: unknown, right: unknown, path: string): boolean {
  return canonicalSerialize(left, `${path}.left`) === canonicalSerialize(right, `${path}.right`);
}

export function validateSkillRetrievalCorpusSeed(value: unknown): SkillRetrievalCorpusSeed {
  const seed = requireRecord(value, "corpusSeed");
  requireExactKeys(seed, "corpusSeed", [
    "schemaVersion",
    "corpusId",
    "corpusVersion",
    "provenance",
    "splitPolicy",
    "queries",
    "leakageProof",
    "corpusHash"
  ]);
  if (seed.schemaVersion !== SKILL_RETRIEVAL_CORPUS_SEED_SCHEMA_VERSION) {
    throw new Error(`corpusSeed.schemaVersion must equal ${SKILL_RETRIEVAL_CORPUS_SEED_SCHEMA_VERSION}.`);
  }
  requireOpaqueLabel(seed.corpusId, "corpusSeed.corpusId");
  requireOpaqueLabel(seed.corpusVersion, "corpusSeed.corpusVersion");
  const corpusHash = requireSha256(seed.corpusHash, "corpusSeed.corpusHash");

  const provenance = requireRecord(seed.provenance, "corpusSeed.provenance");
  requireExactKeys(provenance, "corpusSeed.provenance", ["authorId", "reviewerId", "reviewedAt", "sourceRef"]);
  const authorId = requireOpaqueLabel(provenance.authorId, "corpusSeed.provenance.authorId");
  const reviewerId = requireOpaqueLabel(provenance.reviewerId, "corpusSeed.provenance.reviewerId");
  if (authorId === reviewerId) throw new Error("corpusSeed.provenance reviewer must be independent from author.");
  requireIsoTimestamp(provenance.reviewedAt, "corpusSeed.provenance.reviewedAt");
  requireOpaqueSourceRef(provenance.sourceRef, "corpusSeed.provenance.sourceRef");

  const policy = requireRecord(seed.splitPolicy, "corpusSeed.splitPolicy");
  requireExactKeys(policy, "corpusSeed.splitPolicy", [
    "algorithm",
    "seedHash",
    "weights",
    "minimumQueries",
    "toleranceQueries"
  ]);
  if (policy.algorithm !== SKILL_RETRIEVAL_SPLIT_ALGORITHM) {
    throw new Error(`corpusSeed.splitPolicy.algorithm must equal ${SKILL_RETRIEVAL_SPLIT_ALGORITHM}.`);
  }
  const seedHash = requireSha256(policy.seedHash, "corpusSeed.splitPolicy.seedHash");
  const weights = requireCounts(policy.weights, "corpusSeed.splitPolicy.weights", 1, MAX_WEIGHT);
  const minimumQueries = requireCounts(policy.minimumQueries, "corpusSeed.splitPolicy.minimumQueries", 1);
  const toleranceQueries = requireCounts(policy.toleranceQueries, "corpusSeed.splitPolicy.toleranceQueries", 0);

  const queryValues = requireArray(seed.queries, "corpusSeed.queries");
  if (queryValues.length === 0 || queryValues.length > MAX_RESTRICTED_SKILL_RETRIEVAL_QUERIES) {
    throw new Error(`corpusSeed.queries must contain between 1 and ${MAX_RESTRICTED_SKILL_RETRIEVAL_QUERIES} rows.`);
  }
  const queryIds = new Set<string>();
  const queryHashes = new Set<string>();
  const queries = queryValues.map((queryValue, index): SkillRetrievalCorpusSeedQuery => {
    const path = `corpusSeed.queries[${index}]`;
    const query = requireRecord(queryValue, path);
    requireExactKeys(query, path, ["queryId", "queryHash", "split", "stratum", "source", "leakageGroupHash"]);
    const queryId = requireOpaqueLabel(query.queryId, `${path}.queryId`);
    const queryHash = requireSha256(query.queryHash, `${path}.queryHash`);
    if (queryIds.has(queryId)) throw new Error(`corpusSeed.queries has duplicate queryId ${queryId}.`);
    if (queryHashes.has(queryHash)) throw new Error(`corpusSeed.queries has duplicate queryHash ${queryHash}.`);
    queryIds.add(queryId);
    queryHashes.add(queryHash);
    const sourceRecord = requireRecord(query.source, `${path}.source`);
    requireExactKeys(sourceRecord, `${path}.source`, ["kind", "ref", "redactionVersion", "piiReviewed"]);
    return {
      queryId,
      queryHash,
      split: requireEnum(query.split, `${path}.split`, SPLITS),
      stratum: requireOpaqueLabel(query.stratum, `${path}.stratum`),
      source: {
        kind: requireEnum(sourceRecord.kind, `${path}.source.kind`, SOURCE_KINDS),
        ref: requireOpaqueSourceRef(sourceRecord.ref, `${path}.source.ref`),
        redactionVersion: requireOpaqueLabel(sourceRecord.redactionVersion, `${path}.source.redactionVersion`),
        piiReviewed: requireTrue(sourceRecord.piiReviewed, `${path}.source.piiReviewed`)
      },
      leakageGroupHash: requireSha256(query.leakageGroupHash, `${path}.leakageGroupHash`)
    };
  });
  const sortedQueries = [...queries].sort((left, right) => left.queryId.localeCompare(right.queryId));
  if (!sameCanonical(queries, sortedQueries, "corpusSeed.queries")) {
    throw new Error("corpusSeed.queries must be in canonical queryId order.");
  }

  const proof = requireRecord(seed.leakageProof, "corpusSeed.leakageProof");
  requireExactKeys(proof, "corpusSeed.leakageProof", [
    "schemaVersion",
    "algorithm",
    "seedHash",
    "groupCount",
    "targetQueries",
    "actualQueries",
    "absoluteDeviationQueries",
    "toleranceQueries",
    "minimumQueries",
    "groups",
    "assignmentHash"
  ]);
  if (proof.schemaVersion !== SKILL_RETRIEVAL_LEAKAGE_PROOF_SCHEMA_VERSION) {
    throw new Error(`corpusSeed.leakageProof.schemaVersion must equal ${SKILL_RETRIEVAL_LEAKAGE_PROOF_SCHEMA_VERSION}.`);
  }
  if (proof.algorithm !== SKILL_RETRIEVAL_SPLIT_ALGORITHM) {
    throw new Error(`corpusSeed.leakageProof.algorithm must equal ${SKILL_RETRIEVAL_SPLIT_ALGORITHM}.`);
  }
  if (requireSha256(proof.seedHash, "corpusSeed.leakageProof.seedHash") !== seedHash) {
    throw new Error("corpusSeed.leakageProof.seedHash must match splitPolicy.seedHash.");
  }
  const targetQueries = requireCounts(proof.targetQueries, "corpusSeed.leakageProof.targetQueries", 0);
  const expectedTargets = computeTargetQueries(queries.length, weights);
  if (!sameCanonical(targetQueries, expectedTargets, "targetQueries")) {
    throw new Error("corpusSeed.leakageProof.targetQueries does not match weighted largest-remainder targets.");
  }
  const actualQueries = requireCounts(proof.actualQueries, "corpusSeed.leakageProof.actualQueries", 0);
  const expectedActual = countQueries(queries);
  if (!sameCanonical(actualQueries, expectedActual, "actualQueries")) {
    throw new Error("corpusSeed.leakageProof.actualQueries does not match query assignments.");
  }
  const deviations = requireCounts(proof.absoluteDeviationQueries, "corpusSeed.leakageProof.absoluteDeviationQueries", 0);
  if (!sameCanonical(deviations, absoluteDeviation(actualQueries, targetQueries), "deviations")) {
    throw new Error("corpusSeed.leakageProof.absoluteDeviationQueries is incorrect.");
  }
  if (!sameCanonical(requireCounts(proof.toleranceQueries, "corpusSeed.leakageProof.toleranceQueries", 0), toleranceQueries, "tolerance")) {
    throw new Error("corpusSeed.leakageProof.toleranceQueries must match splitPolicy.");
  }
  if (!sameCanonical(requireCounts(proof.minimumQueries, "corpusSeed.leakageProof.minimumQueries", 1), minimumQueries, "minimum")) {
    throw new Error("corpusSeed.leakageProof.minimumQueries must match splitPolicy.");
  }
  for (const split of SPLITS) {
    if (actualQueries[split] < minimumQueries[split]) throw new Error(`corpusSeed split ${split} is below minimumQueries.`);
    if (deviations[split] > toleranceQueries[split]) throw new Error(`corpusSeed split ${split} exceeds toleranceQueries.`);
  }

  const proofGroupValues = requireArray(proof.groups, "corpusSeed.leakageProof.groups");
  const proofGroups = proofGroupValues.map((groupValue, index): SkillRetrievalLeakageProofGroup => {
    const path = `corpusSeed.leakageProof.groups[${index}]`;
    const group = requireRecord(groupValue, path);
    requireExactKeys(group, path, ["groupHash", "split", "leakageKeyHashes", "queries"]);
    const leakageKeyHashes = requireSortedUniqueSha256Array(group.leakageKeyHashes, `${path}.leakageKeyHashes`);
    const proofQueries = requireArray(group.queries, `${path}.queries`).map((queryValue, queryIndex) => {
      const queryPath = `${path}.queries[${queryIndex}]`;
      const query = requireRecord(queryValue, queryPath);
      requireExactKeys(query, queryPath, ["queryId", "queryHash"]);
      return {
        queryId: requireOpaqueLabel(query.queryId, `${queryPath}.queryId`),
        queryHash: requireSha256(query.queryHash, `${queryPath}.queryHash`)
      };
    });
    if (proofQueries.length === 0) throw new Error(`${path}.queries must be non-empty.`);
    const sortedProofQueries = [...proofQueries].sort((left, right) => left.queryId.localeCompare(right.queryId));
    if (!sameCanonical(proofQueries, sortedProofQueries, `${path}.queries`)) {
      throw new Error(`${path}.queries must be in canonical queryId order.`);
    }
    if (new Set(proofQueries.map((query) => query.queryId)).size !== proofQueries.length) {
      throw new Error(`${path}.queries must not contain duplicate queryId values.`);
    }
    if (new Set(proofQueries.map((query) => query.queryHash)).size !== proofQueries.length) {
      throw new Error(`${path}.queries must not contain duplicate queryHash values.`);
    }
    const groupHash = requireSha256(group.groupHash, `${path}.groupHash`);
    const expectedGroupHash = canonicalSkillRetrievalLeakageGroupHash(leakageKeyHashes, proofQueries);
    if (groupHash !== expectedGroupHash) throw new Error(`${path}.groupHash does not match its key/query membership.`);
    return {
      groupHash,
      split: requireEnum(group.split, `${path}.split`, SPLITS),
      leakageKeyHashes,
      queries: proofQueries
    };
  });
  const sortedProofGroups = [...proofGroups].sort((left, right) => left.groupHash.localeCompare(right.groupHash));
  if (!sameCanonical(proofGroups, sortedProofGroups, "proofGroups")) {
    throw new Error("corpusSeed.leakageProof.groups must be in canonical groupHash order.");
  }
  if (requireInteger(proof.groupCount, "corpusSeed.leakageProof.groupCount", 1) !== proofGroups.length) {
    throw new Error("corpusSeed.leakageProof.groupCount does not match groups length.");
  }
  const seenGroupHashes = new Set<string>();
  const seenLeakageKeys = new Set<string>();
  const seenProofQueryIds = new Set<string>();
  proofGroups.forEach((group) => {
    if (seenGroupHashes.has(group.groupHash)) throw new Error(`duplicate leakage proof group ${group.groupHash}.`);
    seenGroupHashes.add(group.groupHash);
    group.leakageKeyHashes.forEach((key) => {
      if (seenLeakageKeys.has(key)) throw new Error(`leakage key ${key} appears in multiple proof groups.`);
      seenLeakageKeys.add(key);
    });
    group.queries.forEach((proofQuery) => {
      if (seenProofQueryIds.has(proofQuery.queryId)) {
        throw new Error(`query ${proofQuery.queryId} appears in multiple proof groups.`);
      }
      seenProofQueryIds.add(proofQuery.queryId);
      const query = queries.find((candidate) => candidate.queryId === proofQuery.queryId);
      if (!query || query.queryHash !== proofQuery.queryHash) {
        throw new Error(`proof group ${group.groupHash} does not bind query ${proofQuery.queryId} to its exact queryHash.`);
      }
      if (query.leakageGroupHash !== group.groupHash || query.split !== group.split) {
        throw new Error(`proof group ${group.groupHash} disagrees with query ${proofQuery.queryId}.`);
      }
    });
  });
  if (seenProofQueryIds.size !== queries.length) throw new Error("leakage proof does not cover every query exactly once.");
  const replayGroups = orderSplitGroups(
    proofGroups.map((group) => ({ groupHash: group.groupHash, memberCount: group.queries.length })),
    seedHash
  );
  const expectedAssignments = assignGroups(
    replayGroups,
    queries.length,
    targetQueries,
    minimumQueries,
    toleranceQueries
  );
  for (const group of proofGroups) {
    if (group.split !== expectedAssignments.get(group.groupHash)) {
      throw new Error(`proof group ${group.groupHash} does not match deterministic seed-bound DP assignment.`);
    }
  }
  const assignmentHash = requireSha256(proof.assignmentHash, "corpusSeed.leakageProof.assignmentHash");
  if (assignmentHash !== canonicalSkillRetrievalLeakageAssignmentHash(proofGroups)) {
    throw new Error("corpusSeed.leakageProof.assignmentHash does not match canonical groups.");
  }

  const withoutHash = { ...seed };
  delete withoutHash.corpusHash;
  const expectedCorpusHash = canonicalSkillRetrievalCorpusSeedHash(
    withoutHash as unknown as Omit<SkillRetrievalCorpusSeed, "corpusHash">
  );
  if (corpusHash !== expectedCorpusHash) {
    throw new Error(`corpusSeed.corpusHash does not match canonical seed ${expectedCorpusHash}.`);
  }
  return value as SkillRetrievalCorpusSeed;
}
