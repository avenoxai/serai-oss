import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING, resolvedTuningSnapshotIdentity } from "@serai/core";
import { parseCandidateManifest } from "../src/candidates/manifest.js";
import { parseOfflineProposalRequest, proposeOfflineCandidates, SEARCH_VALUES, validateOfflineSearchDomain, type OfflineProposalRequest } from "../src/candidates/propose.js";

function request(): OfflineProposalRequest {
  return { workspaceId: "ws_test", projectId: "project_test", codeVersion: "fixture-code",
    corpusSha256: "a".repeat(64), incumbentRevision: 7, incumbentOverrides: {}, seed: "fixture-seed", searchCounter: 0 };
}
const allowed = new Set(["retrieval.rrfK", "retrieval.fusionMode", "retrieval.pureSemanticBoundary", "retrieval.exactMatchScoreMultiplier", "retrieval.defaultPerSourceSoftCap"]);

describe("bounded offline proposer", () => {
  it("rejects a deprecated alias added to a copy of the search grid", () => {
    assert.deepEqual(validateOfflineSearchDomain(SEARCH_VALUES), Object.keys(SEARCH_VALUES));
    assert.throws(() => validateOfflineSearchDomain({ ...SEARCH_VALUES, "retrieval.authorityContextEnabled": [0, 1] }),
      /search allowlist contains a deprecated alias; use its successors/);
  });
  it("deterministically emits 24 single-knob and 8 two-knob manifests without mutating input", () => {
    const input = request();
    const before = JSON.stringify(input);
    const result = proposeOfflineCandidates(input);
    assert.deepEqual(result, proposeOfflineCandidates(input));
    assert.equal(JSON.stringify(input), before);
    assert.equal(result.candidates.length, 32);
    assert.equal(result.candidates.filter(candidate => candidate.changedKnobs.length === 1).length, 24);
    assert.equal(result.candidates.filter(candidate => candidate.changedKnobs.length === 2).length, 8);
    assert.equal(result.promotionEligible, false);
    assert.equal(result.modelBenefit, "UNKNOWN");
    assert.equal(result.mechanismCoverage, "UNVERIFIED");
  });
  it("validates every emitted manifest against the existing canonical parser", () => {
    const result = proposeOfflineCandidates(request());
    const parent = resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash;
    const hashes = new Set<string>();
    for (const [index, candidate] of result.candidates.entries()) {
      const manifest = parseCandidateManifest(candidate.manifest);
      const { manifestHash: _manifestHash, ...normalized } = manifest;
      assert.deepEqual(candidate.manifest, normalized);
      assert.equal(Object.hasOwn(candidate.manifest, "manifestHash"), false);
      assert.equal(manifest.queuePosition, index);
      assert.ok(candidate.changedKnobs.every(key => allowed.has(key)));
      assert.ok(candidate.changedKnobs.length >= 1 && candidate.changedKnobs.length <= 2);
      const actualHash = resolvedTuningSnapshotIdentity(applyTuningOverrides(DEFAULT_TUNING, manifest.values, 0)).contentHash;
      assert.equal(candidate.tuningHash, actualHash);
      assert.notEqual(candidate.tuningHash, parent);
      assert.equal(hashes.has(actualHash), false);
      hashes.add(actualHash);
    }
  });
  it("preserves incumbent overrides outside the search permitlist", () => {
    const input = request();
    input.incumbentOverrides = { "retrieval.bootMaxTokens": 750, "retrieval.rrfK": 40 };
    const result = proposeOfflineCandidates(input);
    for (const candidate of result.candidates) {
      assert.equal(candidate.manifest.values["retrieval.bootMaxTokens"], 750);
      if (!candidate.changedKnobs.includes("retrieval.rrfK")) assert.equal(candidate.manifest.values["retrieval.rrfK"], 40);
      assert.notEqual(candidate.tuningHash, result.incumbentTuningHash);
    }
  });
  it("uses effective content identity instead of incumbent insertion order", () => {
    const a = request(); a.incumbentOverrides = { "retrieval.rrfK": 40, "retrieval.bootMaxTokens": 750 };
    const b = { ...a, incumbentOverrides: { "retrieval.bootMaxTokens": 750, "retrieval.rrfK": 40 } };
    assert.deepEqual(proposeOfflineCandidates(a), proposeOfflineCandidates(b));
  });
  it("excludes already evaluated effective tunings", () => {
    const input = request();
    const first = proposeOfflineCandidates(input);
    const seen = first.candidates.map(candidate => candidate.tuningHash);
    const second = proposeOfflineCandidates({ ...input, seenTuningHashes: seen });
    assert.ok(second.candidates.every(candidate => !seen.includes(candidate.tuningHash)));
  });
  it("backfills a one-cell budget with a pair when every single has been seen", () => {
    const input = { ...request(), maxCandidates: 1 };
    const seen: string[] = [];
    let foundPair = false;
    for (let iteration = 0; iteration < 100; iteration++) {
      const result = proposeOfflineCandidates({ ...input, seenTuningHashes: seen });
      assert.equal(result.status, "PROPOSED", "pairs remain after the single-knob neighborhood");
      assert.equal(result.candidates.length, 1);
      if (result.candidates[0]!.changedKnobs.length === 2) { foundPair = true; break; }
      seen.push(result.candidates[0]!.tuningHash);
    }
    assert.ok(foundPair);
  });
  it("terminates honestly when the finite search space has no novel candidate", () => {
    const input = request();
    const seen = new Set<string>();
    let exhausted = false;
    for (let iteration = 0; iteration < 100; iteration++) {
      const result = proposeOfflineCandidates({ ...input, seenTuningHashes: [...seen] });
      if (result.status === "NO_NOVEL_CANDIDATE") {
        assert.equal(result.candidates.length, 0);
        assert.equal(result.promotionEligible, false);
        exhausted = true; break;
      }
      for (const candidate of result.candidates) {
        assert.equal(seen.has(candidate.tuningHash), false);
        seen.add(candidate.tuningHash);
      }
    }
    assert.ok(exhausted, "bounded grid must terminate instead of replaying candidates");
  });
  for (const field of ["workspaceId", "projectId", "codeVersion", "corpusSha256", "seed", "searchCounter", "incumbentRevision"] as const) {
    it(`binds candidate evidence to ${field}`, () => {
      const input = request();
      const original = proposeOfflineCandidates(input);
      const changed = { ...input, [field]: typeof input[field] === "number" ? 11 : field === "corpusSha256" ? "b".repeat(64) : "changed" };
      const result = proposeOfflineCandidates(changed as OfflineProposalRequest);
      assert.notEqual(result.contextHash, original.contextHash);
      assert.notEqual(result.evidenceHash, original.evidenceHash);
      assert.ok(result.candidates.every(candidate => !original.candidates.some(previous => previous.manifest.id === candidate.manifest.id)));
    });
  }
  it("requires explicit workspace/global scope and rejects injected control fields", () => {
    const input = request();
    assert.equal(parseOfflineProposalRequest({ ...input, projectId: null }).projectId, null);
    const { projectId: _project, ...missing } = input;
    assert.throws(() => parseOfflineProposalRequest(missing), /projectId/);
    assert.throws(() => parseOfflineProposalRequest({ ...input, activate: true }), /unknown field.*activate/);
    assert.throws(() => parseOfflineProposalRequest({ ...input, searchValues: { "security.test": [0] } }), /unknown field.*searchValues/);
  });
  for (const overrides of [{ "retrieval.rrfK": 121 }, { "retrieval.rrfK": NaN }, { "retrieval.rrfK": "40" }, { "retrieval.maxBudgetItems": 100 }, { "retrieval.nonexistent": 1 }]) {
    it(`rejects invalid or immutable overrides: ${Object.keys(overrides)[0]}=${Object.values(overrides)[0]}`, () => {
      assert.throws(() => proposeOfflineCandidates({ ...request(), incumbentOverrides: overrides }), /Invalid offline proposal request/);
    });
  }
  it("does not silently reset non-retrieval or governance incumbent state", () => {
    assert.throws(() => proposeOfflineCandidates({ ...request(), incumbentOverrides: { "retrieval.cacheTtlMs": 60_000 } }), /cannot be preserved/);
    assert.throws(() => proposeOfflineCandidates({ ...request(), incumbentOverrides: { "frame.anything": 1 } }), /cannot be preserved/);
  });
  for (const value of [0, 33, 1.5, -1, NaN]) {
    it(`enforces candidate budget ${value}`, () => {
      assert.throws(() => proposeOfflineCandidates({ ...request(), maxCandidates: value }), /maxCandidates/);
    });
  }
  it("rejects malformed history and unsafe counters", () => {
    assert.throws(() => proposeOfflineCandidates({ ...request(), seenTuningHashes: ["not-a-hash"] }), /seenTuningHashes/);
    assert.throws(() => proposeOfflineCandidates({ ...request(), searchCounter: Number.MAX_SAFE_INTEGER + 1 }), /searchCounter/);
    assert.throws(() => proposeOfflineCandidates({ ...request(), seed: " " }), /seed/);
  });
});
