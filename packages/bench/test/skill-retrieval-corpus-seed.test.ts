import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateSkillRetrievalCorpusSeed } from "../src/skill-retrieval-corpus.js";

const artifactPath = new URL(
  "../corpus/skill-retrieval/source-backed-friction-v1.seed.json",
  import.meta.url
);

function readSeed() {
  return validateSkillRetrievalCorpusSeed(JSON.parse(readFileSync(artifactPath, "utf8")));
}

describe("source-backed skill retrieval corpus seed", () => {
  it("pins a validated 60-row friction corpus with exact leakage-safe split counts", () => {
    const seed = readSeed();

    expect(seed.schemaVersion).toBe("serai.skill-retrieval-corpus-seed.v1");
    expect(seed.corpusId).toBe("skill-retrieval-scratchpad-friction");
    expect(seed.corpusVersion).toBe("2026-08-09.v1");
    expect(seed.queries).toHaveLength(60);
    expect(seed.leakageProof.targetQueries).toEqual({ train: 36, dev: 12, test: 12 });
    expect(seed.leakageProof.actualQueries).toEqual({ train: 36, dev: 12, test: 12 });
    expect(seed.leakageProof.absoluteDeviationQueries).toEqual({ train: 0, dev: 0, test: 0 });
    expect(seed.leakageProof.groupCount).toBe(52);
    expect(Math.max(...seed.leakageProof.groups.map((group) => group.queries.length))).toBe(3);
    expect(seed.corpusHash).toBe("2e5091e02479e1127766598084a4a0217826d11ea9a2fa9bb2f45102059283cf");
  });

  it("balances all four strata across train, dev, and held-out test", () => {
    const seed = readSeed();
    const strata = ["direct-trigger", "paraphrase", "scope-authority", "adversarial"];

    for (const split of ["train", "dev", "test"] as const) {
      const expected = split === "train" ? 9 : 3;
      for (const stratum of strata) {
        expect(seed.queries.filter((query) => query.split === split && query.stratum === stratum)).toHaveLength(expected);
      }
    }
  });

  it("contains only hash/ref provenance and no restricted query or scoring payload", () => {
    const seed = readSeed();
    const serialized = JSON.stringify(seed);
    const refs = seed.queries.map((query) => query.source.ref);

    expect(seed.provenance).toEqual({
      authorId: "deterministic-authoring-v1",
      reviewerId: "codex-pii-review-96189246",
      reviewedAt: "2026-08-09T00:12:00.000Z",
      sourceRef: "serai://scratchpad/snapshot/5e9b57701976c347fa5472f51ee0cc4177c72b6729ce99df011c78f0c862972d"
    });
    expect(new Set(refs).size).toBe(60);
    expect(seed.queries.every((query) =>
      query.source.kind === "friction" &&
      query.source.piiReviewed === true &&
      query.source.redactionVersion === "scratchpad-redaction.v1" &&
      /^serai:\/\/scratchpad\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(query.source.ref)
    )).toBe(true);
    expect(serialized).not.toMatch(/redactedText|queryText|"arms"|"judgments"/);
  });
});
