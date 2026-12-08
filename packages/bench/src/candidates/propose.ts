/** Bounded development proposals. No LLM, clock, network, reward edit or activation. */
import { applyTuningOverrides, DEFAULT_TUNING, resolvedTuningSnapshotIdentity,
  tuningSearchDomain, validateTuningOverrideValues, type HubTuningOverrideValues } from "@serai/core";
import { canonicalCandidateOverrideHash } from "../candidate.js";
import { parseCandidateManifest, type CandidateManifestBounds, type CandidateManifestV1 } from "./manifest.js";

export const OFFLINE_PROPOSER_VERSION = "retrieval-proposer.offline.v1";
/** Smaller than the mutable registry: no policy/exposure TTLs, tokenizer
 * calibration, deprecated aliases or quarantined mechanisms. Not a claim that
 * each mechanism is exercised by the selected corpus: witnesses are still needed. */
export const SEARCH_VALUES: Readonly<Record<string, readonly number[]>> = Object.freeze({
  "retrieval.rrfK": Object.freeze([20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]),
  "retrieval.fusionMode": Object.freeze([0, 1]),
  "retrieval.pureSemanticBoundary": Object.freeze([0, .025, .05, .075, .1, .15, .2]),
  "retrieval.exactMatchScoreMultiplier": Object.freeze([25, 50, 75, 100, 125, 150, 175, 200, 225, 250]),
  "retrieval.defaultPerSourceSoftCap": Object.freeze([.1, .25, .5, .75, 1])
});

export interface OfflineProposalRequest {
  workspaceId: string;
  /** Explicit null means workspace scope. Omission is not implicit scope. */
  projectId: string | null;
  codeVersion: string;
  corpusSha256: string;
  incumbentRevision: number;
  incumbentOverrides: HubTuningOverrideValues;
  seed: string;
  searchCounter: number;
  maxCandidates?: number;
  /** Effective tuning content hashes, not labels or sparse override hashes. */
  seenTuningHashes?: string[];
}

const REQUEST_KEYS = new Set(["workspaceId", "projectId", "codeVersion", "corpusSha256",
  "incumbentRevision", "incumbentOverrides", "seed", "searchCounter", "maxCandidates", "seenTuningHashes"]);
const HASH = /^[a-f0-9]{64}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const fail = (reason: string): never => { throw new Error(`Invalid offline proposal request: ${reason}`); };
const boundedText = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim() || value.length > 512) fail(`${field} must be nonempty text of at most 512 characters`);
  return value as string;
};
const counter = (value: unknown, field: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail(`${field} must be a nonnegative safe integer`);
  return value as number;
};

export function parseOfflineProposalRequest(input: unknown): OfflineProposalRequest {
  if (!record(input)) fail("root must be a plain object");
  const value = input as Record<string, unknown>;
  const extra = Object.keys(value).filter(key => !REQUEST_KEYS.has(key));
  if (extra.length) fail(`unknown field(s): ${extra.sort().join(", ")}`);
  const workspaceId = boundedText(value.workspaceId, "workspaceId");
  const projectId = value.projectId === null ? null : boundedText(value.projectId, "projectId (or explicit null)");
  const codeVersion = boundedText(value.codeVersion, "codeVersion");
  if (typeof value.corpusSha256 !== "string" || !HASH.test(value.corpusSha256)) fail("corpusSha256 must be a lowercase SHA-256");
  const incumbentRevision = counter(value.incumbentRevision, "incumbentRevision");
  const searchCounter = counter(value.searchCounter, "searchCounter");
  const seed = boundedText(value.seed, "seed");
  const maxCandidates = value.maxCandidates === undefined ? 32 : counter(value.maxCandidates, "maxCandidates");
  if (maxCandidates < 1 || maxCandidates > 32) fail("maxCandidates must be in [1,32]");
  if (!record(value.incumbentOverrides) || Object.keys(value.incumbentOverrides).length > 128) fail("incumbentOverrides must be an object with at most 128 keys");
  const overrides = value.incumbentOverrides as HubTuningOverrideValues;
  // Existing bench-cycle manifests are complete DEFAULT-relative retrieval maps,
  // not patches to an arbitrary parent. Reject rather than silently reset another
  // subsystem or carry governance authority through this developer lane.
  for (const key of Object.keys(overrides)) {
    if (!key.startsWith("retrieval.") || DEFAULT_TUNING.knobs[key]?.governance) {
      fail(`incumbent knob ${key} cannot be preserved by a nongovernance retrieval manifest`);
    }
  }
  const issues = validateTuningOverrideValues(overrides, DEFAULT_TUNING);
  if (issues.length) fail(issues.map(issue => `${issue.knobKey}: ${issue.code}`).join("; "));
  const seen = value.seenTuningHashes ?? [];
  if (!Array.isArray(seen) || seen.length > 4096 || !seen.every(hash => typeof hash === "string" && HASH.test(hash))) {
    fail("seenTuningHashes must contain at most 4096 lowercase SHA-256 hashes");
  }
  return { workspaceId, projectId, codeVersion, corpusSha256: value.corpusSha256 as string,
    incumbentRevision, incumbentOverrides: Object.fromEntries(Object.entries(overrides).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    seed, searchCounter, maxCandidates, seenTuningHashes: [...new Set(seen as string[])].sort() };
}

function manifestBounds(values: HubTuningOverrideValues): Record<string, CandidateManifestBounds> {
  return Object.fromEntries(Object.keys(values).sort().map(key => {
    const bounds = DEFAULT_TUNING.knobs[key]?.bounds;
    if (bounds?.enum) return [key, { enum: [...bounds.enum] }];
    if (typeof bounds?.min !== "number" || typeof bounds.max !== "number") fail(`missing manifest bounds: ${key}`);
    return [key, { min: bounds!.min!, max: bounds!.max! }];
  }));
}

/** Validate the source-owned grid; request JSON cannot override the search domain. */
export function validateOfflineSearchDomain(grid: Readonly<Record<string, readonly number[]>>): string[] {
  const keys = Object.keys(grid);
  const domain = tuningSearchDomain(keys);
  if (domain.length !== keys.length || domain.some((key, index) => key !== keys[index])) {
    fail("search allowlist contains a deprecated alias; use its successors");
  }
  return domain;
}

export function proposeOfflineCandidates(input: OfflineProposalRequest) {
  const request = parseOfflineProposalRequest(input);
  const incumbent = applyTuningOverrides(DEFAULT_TUNING, request.incumbentOverrides, request.incumbentRevision);
  const parent = resolvedTuningSnapshotIdentity(incumbent);
  const context = { version: OFFLINE_PROPOSER_VERSION, workspaceId: request.workspaceId, projectId: request.projectId,
    codeVersion: request.codeVersion, corpusSha256: request.corpusSha256, incumbentRevision: request.incumbentRevision,
    incumbentTuningHash: parent.contentHash, seed: request.seed, searchCounter: request.searchCounter };
  const contextHash = canonicalCandidateOverrideHash(context);
  const singles: HubTuningOverrideValues[] = [];
  for (const key of validateOfflineSearchDomain(SEARCH_VALUES)) {
    const values = SEARCH_VALUES[key]!;
    const knob = DEFAULT_TUNING.knobs[key];
    if (!knob || knob.class !== "T" || !knob.mutable || knob.governance || knob.subsystem !== "retrieval") {
      fail(`search allowlist no longer matches registry: ${key}`);
    }
    for (const value of values) {
      if (validateTuningOverrideValues({ [key]: value }, DEFAULT_TUNING).length) fail(`search value is no longer in bounds: ${key}`);
      if (value !== incumbent.knobs[key]!.value) singles.push({ [key]: value });
    }
  }
  const pairs: HubTuningOverrideValues[] = [];
  for (let i = 0; i < singles.length; i++) {
    for (let j = i + 1; j < singles.length; j++) {
      if (Object.keys(singles[i]!)[0] !== Object.keys(singles[j]!)[0]) pairs.push({ ...singles[i], ...singles[j] });
    }
  }
  const order = (values: HubTuningOverrideValues[]) => values.map(mutation => ({ mutation,
    order: canonicalCandidateOverrideHash({ contextHash, mutation }) }))
    .sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0).map(row => row.mutation);
  const seen = new Set([parent.contentHash, ...request.seenTuningHashes!]);
  const candidates: Array<{ tuningHash: string; changedKnobs: string[]; manifest: CandidateManifestV1 }> = [];
  const add = (mutations: HubTuningOverrideValues[], limit: number) => {
    let added = 0;
    for (const mutation of order(mutations)) {
      if (added >= limit) break;
      // Preserve every incumbent override; replacing only mutated keys would
      // accidentally benchmark DEFAULT against an already promoted incumbent.
      const values = { ...request.incumbentOverrides, ...mutation };
      const tuningHash = resolvedTuningSnapshotIdentity(applyTuningOverrides(DEFAULT_TUNING, values, 0)).contentHash;
      if (seen.has(tuningHash)) continue;
      seen.add(tuningHash);
      const idHash = canonicalCandidateOverrideHash({ contextHash, tuningHash });
      const manifest: CandidateManifestV1 = {
        schemaVersion: 1, id: `offline-${idHash}`, class: "retrieval-tuning", values,
        bounds: manifestBounds(values), acceptanceFamilies: ["conflict", "needle-retrieval", "procedure", "fact-recall", "synthesis"],
        queuePosition: candidates.length,
        notes: `Development proposal only; no mechanism witness, L2 benefit or promotion authority. Context ${contextHash}; parent ${parent.contentHash}.`
      };
      // The parser adds a derived manifestHash which is not accepted in input JSON.
      const { manifestHash: _manifestHash, ...normalized } = parseCandidateManifest(manifest);
      candidates.push({ tuningHash, changedKnobs: Object.keys(mutation).sort(), manifest: normalized });
      added++;
    }
  };
  const singleLimit = Math.ceil(request.maxCandidates! * .75);
  add(singles, singleLimit);
  add(pairs, request.maxCandidates! - singleLimit);
  // Exhausted single/pair quotas must not falsely report an exhausted search.
  // Backfill from the remaining non-equivalent configurations (not behavioral witnesses).
  add([...singles, ...pairs], request.maxCandidates! - candidates.length);
  const evidence = { ...context, contextHash, maxCandidates: request.maxCandidates!,
    seenTuningHashes: request.seenTuningHashes!, status: candidates.length ? "PROPOSED" as const : "NO_NOVEL_CANDIDATE" as const,
    candidates, modelBenefit: "UNKNOWN" as const, mechanismCoverage: "UNVERIFIED" as const, promotionEligible: false as const };
  return { ...evidence, evidenceHash: canonicalCandidateOverrideHash(evidence) };
}
