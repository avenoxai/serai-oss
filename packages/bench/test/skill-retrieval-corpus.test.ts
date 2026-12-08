import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runSkillRetrievalCorpusCli } from "../src/skill-retrieval-corpus-cli.js";
import {
  canonicalRestrictedSkillRetrievalQueryHash,
  canonicalSkillRetrievalCorpusSeedHash,
  canonicalSkillRetrievalLeakageAssignmentHash,
  canonicalSkillRetrievalLeakageGroupHash,
  compileRestrictedSkillRetrievalCorpus,
  validateSkillRetrievalCorpusSeed,
  type RestrictedSkillRetrievalCorpus
} from "../src/skill-retrieval-corpus.js";

const digest = (digit: string): string => digit.repeat(64);

function corpus(): RestrictedSkillRetrievalCorpus {
  return {
    schemaVersion: "serai.skill-retrieval-restricted-corpus.v1",
    corpusId: "skill-retrieval-source-backed",
    corpusVersion: "v1",
    provenance: {
      authorId: "author-a",
      reviewerId: "reviewer-b",
      reviewedAt: "2026-08-09T00:00:00.000Z",
      sourceRef: "vault://bench/skill-retrieval/authoring-v1"
    },
    splitPolicy: {
      algorithm: "exact-grouped-dp.v1",
      seed: "seed-v1",
      weights: { train: 6, dev: 2, test: 2 },
      minimumQueries: { train: 1, dev: 1, test: 1 },
      toleranceQueries: { train: 0, dev: 0, test: 0 }
    },
    queries: Array.from({ length: 10 }, (_, index) => ({
      queryId: `query-${index.toString().padStart(2, "0")}`,
      redactedText: `How should skill routing case ${index} be handled?`,
      stratum: ["direct-trigger", "paraphrase", "scope-authority", "adversarial"][index % 4]!,
      source: {
        kind: index % 2 === 0 ? "redacted-production" as const : "friction" as const,
        ref: `vault://bench/skill-retrieval/query-${index}`,
        redactionVersion: "redaction.v1",
        piiReviewed: true as const
      },
      leakageKeyHashes: [digest(index.toString(16))]
    }))
  };
}

describe("restricted skill retrieval corpus compiler", () => {
  it("emits deterministic hash/ref-only seeds with an independently valid leakage proof", () => {
    const input = corpus();
    const first = compileRestrictedSkillRetrievalCorpus(input);
    const reordered = structuredClone(input);
    reordered.queries.reverse();
    const second = compileRestrictedSkillRetrievalCorpus(reordered);

    expect(second).toEqual(first);
    expect(first.leakageProof.targetQueries).toEqual({ train: 6, dev: 2, test: 2 });
    expect(first.leakageProof.actualQueries).toEqual({ train: 6, dev: 2, test: 2 });
    expect(first.leakageProof.absoluteDeviationQueries).toEqual({ train: 0, dev: 0, test: 0 });
    expect(first.corpusHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.leakageProof.assignmentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(validateSkillRetrievalCorpusSeed(first)).toBe(first);

    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain("redactedText");
    expect(serialized).not.toContain("How should skill routing");
    expect(serialized).not.toContain("arms");
    expect(serialized).not.toContain("judgments");
  });

  it("computes transitive leakage groups and never splits their members", () => {
    const input = corpus();
    input.splitPolicy.toleranceQueries = { train: 2, dev: 2, test: 2 };
    input.queries[0]!.leakageKeyHashes = [digest("a")];
    input.queries[1]!.leakageKeyHashes = [digest("a"), digest("b")];
    input.queries[2]!.leakageKeyHashes = [digest("b")];

    const output = compileRestrictedSkillRetrievalCorpus(input);
    const linked = output.queries.filter((query) => ["query-00", "query-01", "query-02"].includes(query.queryId));

    expect(new Set(linked.map((query) => query.leakageGroupHash))).toHaveLength(1);
    expect(new Set(linked.map((query) => query.split))).toHaveLength(1);
    const proofGroup = output.leakageProof.groups.find((group) => group.groupHash === linked[0]!.leakageGroupHash);
    expect(proofGroup?.queries.map((query) => query.queryId)).toEqual(["query-00", "query-01", "query-02"]);
    expect(proofGroup?.leakageKeyHashes).toEqual([digest("a"), digest("b")]);
  });

  it("uses exact grouped optimization and reports unsatisfied tolerance instead of silently repairing rows", () => {
    const input = corpus();
    input.queries.slice(0, 8).forEach((query) => { query.leakageKeyHashes = [digest("a")]; });
    input.queries[8]!.leakageKeyHashes = [digest("b")];
    input.queries[9]!.leakageKeyHashes = [digest("c")];

    expect(() => compileRestrictedSkillRetrievalCorpus(input)).toThrow(
      /infeasible within tolerance: optimal counts.*targets.*deviations.*tolerance/
    );

    input.splitPolicy.toleranceQueries = { train: 2, dev: 1, test: 1 };
    const output = compileRestrictedSkillRetrievalCorpus(input);
    expect(output.leakageProof.actualQueries).toEqual({ train: 8, dev: 1, test: 1 });
    expect(output.leakageProof.absoluteDeviationQueries).toEqual({ train: 2, dev: 1, test: 1 });
  });

  it("rejects duplicate normalized query identity and duplicate query ids", () => {
    const duplicateHash = corpus();
    duplicateHash.queries[0]!.redactedText = "  HELLO\tworld ";
    duplicateHash.queries[1]!.redactedText = "hello world";
    expect(() => compileRestrictedSkillRetrievalCorpus(duplicateHash)).toThrow(/duplicate canonical queryHash/);

    const duplicateId = corpus();
    duplicateId.queries[1]!.queryId = duplicateId.queries[0]!.queryId;
    expect(() => compileRestrictedSkillRetrievalCorpus(duplicateId)).toThrow(/duplicate queryId/);
    expect(canonicalRestrictedSkillRetrievalQueryHash("  HELLO\tworld ")).toBe(
      canonicalRestrictedSkillRetrievalQueryHash("hello world")
    );
  });

  it("keeps automated credential detection separate from mandatory human PII review", () => {
    const credential = corpus();
    credential.queries[0]!.redactedText = "route this OPENAI_API_KEY=sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    expect(() => compileRestrictedSkillRetrievalCorpus(credential)).toThrow(/credential-like material/);

    const noPiiReview = corpus() as unknown as { queries: Array<{ source: { piiReviewed: boolean } }> };
    noPiiReview.queries[0]!.source.piiReviewed = false;
    expect(() => compileRestrictedSkillRetrievalCorpus(noPiiReview)).toThrow(/piiReviewed must be true/);

    const selfReviewed = corpus();
    selfReviewed.provenance.reviewerId = selfReviewed.provenance.authorId;
    expect(() => compileRestrictedSkillRetrievalCorpus(selfReviewed)).toThrow(/independent from authorId/);
  });

  it("rejects synthetic sources, unsafe refs, malformed leakage keys, and unknown fields", () => {
    const synthetic = corpus() as unknown as { queries: Array<{ source: { kind: string } }> };
    synthetic.queries[0]!.source.kind = "synthetic";
    expect(() => compileRestrictedSkillRetrievalCorpus(synthetic)).toThrow(/source.kind must be one of/);

    const unsafeRef = corpus();
    unsafeRef.queries[0]!.source.ref = "vault://bench/query?raw=customer";
    expect(() => compileRestrictedSkillRetrievalCorpus(unsafeRef)).toThrow(/opaque URI-style reference/);

    const malformedKey = corpus();
    malformedKey.queries[0]!.leakageKeyHashes = ["not-a-hash"];
    expect(() => compileRestrictedSkillRetrievalCorpus(malformedKey)).toThrow(/lowercase SHA-256/);

    const extraField = corpus() as RestrictedSkillRetrievalCorpus & { prompt?: string };
    extraField.prompt = "forbidden";
    expect(() => compileRestrictedSkillRetrievalCorpus(extraField)).toThrow(/restrictedCorpus.prompt is not allowed/);
  });

  it("detects proof, assignment, and root hash tampering", () => {
    const wrongSplit = structuredClone(compileRestrictedSkillRetrievalCorpus(corpus()));
    wrongSplit.queries[0]!.split = wrongSplit.queries[0]!.split === "train" ? "dev" : "train";
    expect(() => validateSkillRetrievalCorpusSeed(wrongSplit)).toThrow(/actualQueries does not match query assignments|disagrees with query/);

    const wrongMembership = structuredClone(compileRestrictedSkillRetrievalCorpus(corpus()));
    wrongMembership.leakageProof.groups[0]!.queries[0]!.queryHash = digest("f");
    expect(() => validateSkillRetrievalCorpusSeed(wrongMembership)).toThrow(/groupHash does not match/);

    const wrongRootHash = structuredClone(compileRestrictedSkillRetrievalCorpus(corpus()));
    wrongRootHash.corpusHash = digest("e");
    expect(() => validateSkillRetrievalCorpusSeed(wrongRootHash)).toThrow(/corpusHash does not match/);
  });

  it("rejects cross-paired proof membership even after every enclosing hash is recomputed", () => {
    const forged = structuredClone(compileRestrictedSkillRetrievalCorpus(corpus()));
    const group = forged.leakageProof.groups[0]!;
    const rootQuery = forged.queries.find((query) => query.queryId === group.queries[0]!.queryId)!;
    const unrelatedHash = forged.queries.find((query) => query.queryId !== rootQuery.queryId)!.queryHash;
    group.queries[0]!.queryHash = unrelatedHash;
    group.groupHash = canonicalSkillRetrievalLeakageGroupHash(group.leakageKeyHashes, group.queries);
    rootQuery.leakageGroupHash = group.groupHash;
    forged.leakageProof.groups.sort((left, right) => left.groupHash.localeCompare(right.groupHash));
    forged.leakageProof.assignmentHash = canonicalSkillRetrievalLeakageAssignmentHash(forged.leakageProof.groups);
    const { corpusHash: _ignored, ...withoutHash } = forged;
    forged.corpusHash = canonicalSkillRetrievalCorpusSeedHash(withoutHash);

    expect(() => validateSkillRetrievalCorpusSeed(forged)).toThrow(/does not bind query .* to its exact queryHash/);
  });

  it("replays the seed-bound exact assignment instead of trusting recomputed hashes", () => {
    const forged = structuredClone(compileRestrictedSkillRetrievalCorpus(corpus()));
    const first = forged.leakageProof.groups[0]!;
    const second = forged.leakageProof.groups.find((group) => group.split !== first.split)!;
    const firstSplit = first.split;
    first.split = second.split;
    second.split = firstSplit;
    for (const group of [first, second]) {
      const groupQueryIds = new Set(group.queries.map((query) => query.queryId));
      forged.queries
        .filter((query) => groupQueryIds.has(query.queryId))
        .forEach((query) => { query.split = group.split; });
    }
    forged.leakageProof.assignmentHash = canonicalSkillRetrievalLeakageAssignmentHash(forged.leakageProof.groups);
    const { corpusHash: _ignored, ...withoutHash } = forged;
    forged.corpusHash = canonicalSkillRetrievalCorpusSeedHash(withoutHash);

    expect(() => validateSkillRetrievalCorpusSeed(forged)).toThrow(/deterministic seed-bound DP assignment/);
  });

  it("binds split seed and corpus version into the safe artifact hash", () => {
    const firstInput = corpus();
    const first = compileRestrictedSkillRetrievalCorpus(firstInput);
    const secondInput = corpus();
    secondInput.splitPolicy.seed = "seed-v2";
    const second = compileRestrictedSkillRetrievalCorpus(secondInput);
    const thirdInput = corpus();
    thirdInput.corpusVersion = "v2";
    const third = compileRestrictedSkillRetrievalCorpus(thirdInput);

    expect(second.splitPolicy.seedHash).not.toBe(first.splitPolicy.seedHash);
    expect(third.splitPolicy.seedHash).not.toBe(first.splitPolicy.seedHash);
    expect(second.corpusHash).not.toBe(first.corpusHash);
    expect(third.corpusHash).not.toBe(first.corpusHash);
  });

  it("writes a validated private-mode hash/ref-only seed through the authoring CLI", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-skill-corpus-cli-"));
    const inputPath = join(directory, "restricted.json");
    const outputPath = join(directory, "seed.json");
    writeFileSync(inputPath, JSON.stringify(corpus()), { mode: 0o600 });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(runSkillRetrievalCorpusCli(["--input", inputPath, "--output", outputPath])).toBe(0);
      const seed = JSON.parse(readFileSync(outputPath, "utf8"));
      expect(validateSkillRetrievalCorpusSeed(seed)).toBe(seed);
      expect(JSON.stringify(seed)).not.toContain("redactedText");
      expect(JSON.stringify(seed)).not.toContain("How should skill routing");
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('"queryCount":10'));
    } finally {
      log.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses in-place compilation and accidental seed replacement", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-skill-corpus-cli-"));
    const inputPath = join(directory, "restricted.json");
    const outputPath = join(directory, "seed.json");
    writeFileSync(inputPath, JSON.stringify(corpus()), { mode: 0o600 });
    writeFileSync(outputPath, "existing", { mode: 0o600 });
    try {
      expect(() => runSkillRetrievalCorpusCli(["--input", inputPath, "--output", inputPath])).toThrow(
        /restricted text cannot be overwritten in place/
      );
      expect(() => runSkillRetrievalCorpusCli(["--input", inputPath, "--output", outputPath])).toThrow(
        /Output already exists/
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
