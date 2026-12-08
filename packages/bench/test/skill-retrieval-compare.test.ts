import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runSkillRetrievalCompareCli } from "../src/skill-retrieval-compare-cli.js";
import {
  canonicalSkillRetrievalAnnotationEvidenceHash,
  canonicalSkillRetrievalSnapshotId,
  computeSkillRetrievalWeightedKappa,
  evaluatePairedSkillRetrieval,
  parsePairedSkillRetrievalFixture,
  type SkillRetrievalAnnotationEvidence,
  type PairedSkillRetrievalFixture,
  type PairedSkillRetrievalQuery
} from "../src/skill-retrieval-compare.js";

const hash = (digit: string): string => digit.repeat(64);

function query(index: number): PairedSkillRetrievalQuery {
  const suffix = index.toString(16).padStart(64, "0");
  return {
    queryId: `query-${index}`,
    queryHash: suffix,
    split: index % 5 === 0 ? "test" : index % 5 === 1 ? "dev" : "train",
    stratum: index === 49
      ? "negative"
      : ["direct-trigger", "paraphrase", "scope-authority", "stale-fresh", "adversarial"][index % 5]!,
    source: {
      kind: "redacted-production",
      ref: `vault://bench/query-${index}`,
      redactionVersion: "redaction.v1",
      piiReviewed: true
    },
    judgments: index === 49
      ? [{ skillSlug: "harmful-skill", grade: 0, rationaleCode: "unrelated" }]
      : [
          { skillSlug: "best-skill", grade: 3, rationaleCode: "direct-match" },
          { skillSlug: "marginal-skill", grade: 1, rationaleCode: "partial-match" }
        ],
    arms: index === 49
      ? {
          lexical: {
            status: "ok",
            complete: true,
            degraded: false,
            elapsedMs: 2,
            candidates: [{ skillSlug: "harmful-skill", score: 0.9, exactMatch: false }]
          },
          ann: {
            status: "abstained",
            complete: true,
            degraded: false,
            elapsedMs: 8,
            candidates: []
          }
        }
      : {
          lexical: {
            status: "ok",
            complete: true,
            degraded: false,
            elapsedMs: 2 + index,
            candidates: [
              { skillSlug: "marginal-skill", score: 0.9, exactMatch: false },
              { skillSlug: "best-skill", score: 0.8, exactMatch: false }
            ]
          },
          ann: {
            status: "ok",
            complete: true,
            degraded: false,
            elapsedMs: 8 + index,
            candidates: [
              { skillSlug: "best-skill", score: 0.95, exactMatch: false },
              { skillSlug: "marginal-skill", score: 0.7, exactMatch: false }
            ]
          }
        }
  };
}

function annotationEvidence(queries: PairedSkillRetrievalQuery[]): SkillRetrievalAnnotationEvidence {
  return {
    schemaVersion: "serai.skill-retrieval-annotations.v1",
    annotators: [{ annotatorId: "annotator-a" }, { annotatorId: "annotator-b" }],
    adjudicator: { annotatorId: "adjudicator-c" },
    rows: queries.flatMap((item, index) => {
      const secondJudgments = item.judgments.map((judgment) =>
        index === 0 && judgment.skillSlug === "best-skill"
          ? { ...judgment, grade: 2 as const, rationaleCode: "supports-task" as const }
          : { ...judgment }
      );
      return [
        {
          queryId: item.queryId,
          queryHash: item.queryHash,
          annotatorId: "annotator-a",
          completedAt: "2026-08-09T00:01:00.000Z",
          sourceRef: `vault://bench/annotations/${item.queryId}/a`,
          judgments: item.judgments.map((judgment) => ({ ...judgment }))
        },
        {
          queryId: item.queryId,
          queryHash: item.queryHash,
          annotatorId: "annotator-b",
          completedAt: "2026-08-09T00:02:00.000Z",
          sourceRef: `vault://bench/annotations/${item.queryId}/b`,
          judgments: secondJudgments
        }
      ];
    }),
    adjudications: queries.map((item) => ({
      queryId: item.queryId,
      queryHash: item.queryHash,
      adjudicatorId: "adjudicator-c",
      completedAt: "2026-08-09T00:03:00.000Z",
      sourceRef: `vault://bench/adjudications/${item.queryId}`,
      judgments: item.judgments.map((judgment) => ({ ...judgment }))
    }))
  };
}

function fixture(count = 50): PairedSkillRetrievalFixture {
  const snapshotWithoutId: Omit<PairedSkillRetrievalFixture["candidateSnapshot"], "snapshotId"> = {
    catalogHash: hash("b"),
    lexicalIndexHash: hash("c"),
    embeddingIndexHash: hash("d"),
    capturedAt: "2026-08-09T00:00:00.000Z",
    codeVersion: "5e8b2f60",
    tuningVersion: "hub-tuning.v1",
    embedding: {
      provider: "gemini",
      model: "gemini-embedding-2",
      version: "input.v1",
      dimensions: 1536
    }
  };
  const queries = Array.from({ length: count }, (_, index) => query(index));
  const annotations = annotationEvidence(queries);
  return {
    schemaVersion: "serai.skill-retrieval-paired.v1",
    corpusId: "skill-retrieval-judged",
    corpusVersion: "2026-08-09.v1",
    k: 2,
    candidateSnapshot: {
      snapshotId: canonicalSkillRetrievalSnapshotId(snapshotWithoutId),
      ...snapshotWithoutId
    },
    annotations: {
      ...annotations,
      agreement: {
        metric: "weighted-kappa",
        value: computeSkillRetrievalWeightedKappa(annotations),
        minimum: 0.6,
        evidenceHash: canonicalSkillRetrievalAnnotationEvidenceHash(annotations)
      }
    },
    queries
  };
}

function refreshAnnotationAgreement(input: PairedSkillRetrievalFixture): void {
  input.annotations.agreement.value = computeSkillRetrievalWeightedKappa(input.annotations);
  input.annotations.agreement.evidenceHash = canonicalSkillRetrievalAnnotationEvidenceHash(input.annotations);
}

describe("paired skill retrieval comparison", () => {
  it("reports separate paired rank, overlap, coverage, latency, and health metrics", () => {
    const result = evaluatePairedSkillRetrieval(fixture());

    expect(result.evidenceStatus).toBe("sufficient-for-paired-measurement");
    expect(result.coverage).toMatchObject({
      totalQueries: 50,
      pairedScoredQueries: 50,
      pairedCoverage: 1,
      positiveQueries: 49,
      negativeQueries: 1,
      syntheticQueries: 0
    });
    expect(result.coverage.sourceQueries).toMatchObject({ "redacted-production": 50, synthetic: 0 });
    expect(Object.keys(result.coverage.stratumQueries)).toHaveLength(6);
    expect(result.arms.ann.meanNdcgAtK).toBeGreaterThan(result.arms.lexical.meanNdcgAtK!);
    expect(result.arms.ann.meanMrrAtK).toBeGreaterThan(result.arms.lexical.meanMrrAtK!);
    expect(result.pair.meanAnnMinusLexicalNdcgAtK).toBeGreaterThan(0);
    expect(result.pair.meanOverlapAtK).toBeLessThan(1);
    expect(result.arms.ann.execution).toMatchObject({ total: 50, timeout: 0, degraded: 0, scoreable: 50 });
    expect(result.arms.ann.execution.latencyMs.p95).toBeGreaterThan(result.arms.ann.execution.latencyMs.p50!);
    expect(result.fixtureHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps a valid small mechanics fixture explicitly insufficient", () => {
    const result = evaluatePairedSkillRetrieval(fixture(5));

    expect(result.evidenceStatus).toBe("insufficient-data");
    expect(result.insufficiencyReasons).toContain("total queries 5 < minimum 50");
    expect(result.insufficiencyReasons).toContain("paired scored queries 5 < minimum 50");
  });

  it("excludes timeout and degraded ANN rows instead of crediting fallback as ANN", () => {
    const input = fixture();
    input.queries[0]!.arms.ann = {
      status: "timeout",
      complete: false,
      degraded: false,
      elapsedMs: 402,
      candidates: []
    };
    input.queries[1]!.arms.ann.degraded = true;

    const result = evaluatePairedSkillRetrieval(input);

    expect(result.evidenceStatus).toBe("insufficient-data");
    expect(result.coverage.pairedScoredQueries).toBe(48);
    expect(result.arms.ann.execution).toMatchObject({ timeout: 1, degraded: 1, scoreable: 48 });
    expect(result.queries[0]).toMatchObject({ paired: false, unscoredReasons: ["ann:timeout"] });
    expect(result.queries[1]).toMatchObject({ paired: false, unscoredReasons: ["ann:degraded"] });
  });

  it("fails closed when a top-k candidate lacks a judgment", () => {
    const input = fixture();
    const retained = input.queries[0]!.judgments[0]!;
    input.queries[0]!.judgments = [retained];
    input.annotations.rows
      .filter((row) => row.queryId === "query-0")
      .forEach((row) => { row.judgments = [{ ...retained }]; });
    input.annotations.adjudications.find((row) => row.queryId === "query-0")!.judgments = [{ ...retained }];
    refreshAnnotationAgreement(input);

    expect(() => evaluatePairedSkillRetrieval(input)).toThrow(/marginal-skill has no judgment/);
  });

  it("rejects annotation summaries that have no row-level independent evidence", () => {
    const input = fixture() as unknown as { annotations: unknown };
    input.annotations = {
      annotatorCount: 2,
      adjudicated: true,
      agreement: { metric: "weighted-kappa", value: 0.9, minimum: 0.6 }
    };

    expect(() => parsePairedSkillRetrievalFixture(input)).toThrow(/annotations\.annotatorCount is not allowed/);
  });

  it("requires two distinct annotators and an independent adjudicator", () => {
    const oneAnnotator = fixture();
    oneAnnotator.annotations.annotators = [oneAnnotator.annotations.annotators[0]!];
    expect(() => parsePairedSkillRetrievalFixture(oneAnnotator)).toThrow(/exactly two independent annotators/);

    const duplicateAnnotator = fixture();
    duplicateAnnotator.annotations.annotators[1] = { annotatorId: "annotator-a" };
    expect(() => parsePairedSkillRetrievalFixture(duplicateAnnotator)).toThrow(/distinct annotatorId/);

    const collidingAdjudicator = fixture();
    collidingAdjudicator.annotations.adjudicator.annotatorId = "annotator-a";
    expect(() => parsePairedSkillRetrievalFixture(collidingAdjudicator)).toThrow(/independent from both annotators/);
  });

  it("binds every annotation row and adjudication to its fixture query", () => {
    const mismatchedHash = fixture();
    mismatchedHash.annotations.rows[0]!.queryHash = hash("e");
    expect(() => parsePairedSkillRetrievalFixture(mismatchedHash)).toThrow(/queryHash does not match fixture query/);

    const missingAdjudication = fixture();
    missingAdjudication.annotations.adjudications.pop();
    expect(() => parsePairedSkillRetrievalFixture(missingAdjudication)).toThrow(/exactly one final record per query/);

    const mismatchedFinal = fixture();
    mismatchedFinal.annotations.adjudications[0]!.judgments[0]!.grade = 0;
    refreshAnnotationAgreement(mismatchedFinal);
    expect(() => parsePairedSkillRetrievalFixture(mismatchedFinal)).toThrow(/do not match the fixture's final judgments/);
  });

  it("recomputes weighted kappa and canonical annotation evidence", () => {
    const forgedAgreement = fixture();
    forgedAgreement.annotations.agreement.value = 1;
    expect(() => parsePairedSkillRetrievalFixture(forgedAgreement)).toThrow(/does not match recomputed weighted-kappa/);

    const tamperedEvidence = fixture();
    tamperedEvidence.annotations.rows[0]!.completedAt = "2026-08-09T00:04:00.000Z";
    expect(() => parsePairedSkillRetrievalFixture(tamperedEvidence)).toThrow(/evidenceHash does not match/);
  });

  it("keeps annotation evidence hashing order-insensitive without mutating inputs", () => {
    const input = fixture();
    const before = JSON.stringify(input.annotations);
    const expectedHash = canonicalSkillRetrievalAnnotationEvidenceHash(input.annotations);
    const reordered = JSON.parse(JSON.stringify(input.annotations)) as PairedSkillRetrievalFixture["annotations"];
    reordered.annotators.reverse();
    reordered.rows.reverse();
    reordered.adjudications.reverse();
    reordered.rows.forEach((row) => row.judgments.reverse());
    reordered.adjudications.forEach((row) => row.judgments.reverse());

    expect(canonicalSkillRetrievalAnnotationEvidenceHash(reordered)).toBe(expectedHash);
    expect(computeSkillRetrievalWeightedKappa(reordered)).toBe(input.annotations.agreement.value);
    expect(JSON.stringify(input.annotations)).toBe(before);
  });

  it("keeps a correctly computed low-agreement corpus insufficient", () => {
    const input = fixture();
    input.annotations.rows
      .filter((row) => row.annotatorId === "annotator-b")
      .forEach((row) => {
        row.judgments = row.judgments.map((judgment) => ({
          ...judgment,
          grade: (3 - judgment.grade) as 0 | 1 | 2 | 3,
          rationaleCode: judgment.grade >= 2 ? "unrelated" : "direct-match"
        }));
      });
    refreshAnnotationAgreement(input);

    const result = evaluatePairedSkillRetrieval(input);
    expect(input.annotations.agreement.value).toBeLessThan(input.annotations.agreement.minimum);
    expect(result.evidenceStatus).toBe("insufficient-data");
    expect(result.insufficiencyReasons).toContain(
      `weighted-kappa ${input.annotations.agreement.value} < minimum ${input.annotations.agreement.minimum}`
    );
  });

  it("rejects incomplete successful arms and ties crossing k", () => {
    const incomplete = fixture();
    incomplete.queries[0]!.arms.ann.complete = false;
    expect(() => parsePairedSkillRetrievalFixture(incomplete)).toThrow(/status ok requires complete=true/);

    const tied = fixture();
    tied.k = 1;
    tied.queries[0]!.arms.ann.candidates = [
      { skillSlug: "best-skill", score: 0.9, exactMatch: false },
      { skillSlug: "marginal-skill", score: 0.9, exactMatch: false }
    ];
    expect(() => evaluatePairedSkillRetrieval(tied)).toThrow(/tie group crossing k=1/);
  });

  it("rejects duplicate query identity and query text in scored artifacts", () => {
    const duplicate = fixture();
    duplicate.queries[1]!.queryHash = duplicate.queries[0]!.queryHash;
    expect(() => parsePairedSkillRetrievalFixture(duplicate)).toThrow(/duplicate queryHash/);

    const withText = fixture() as PairedSkillRetrievalFixture & { queries: Array<PairedSkillRetrievalQuery & { redactedText?: string }> };
    withText.queries[0]!.redactedText = "do not serialize me";
    expect(() => parsePairedSkillRetrievalFixture(withText)).toThrow(/redactedText is forbidden/);

    const nestedText = fixture() as PairedSkillRetrievalFixture & { queries: Array<PairedSkillRetrievalQuery & { prompt?: string }> };
    nestedText.queries[0]!.prompt = "also forbidden";
    expect(() => parsePairedSkillRetrievalFixture(nestedText)).toThrow(/prompt is not allowed/);
  });

  it("binds snapshot identity to catalog, index, and embedding metadata", () => {
    const input = fixture();
    input.candidateSnapshot.embedding.version = "input.v2";

    expect(() => parsePairedSkillRetrievalFixture(input)).toThrow(/snapshotId does not match/);
  });

  it("requires a substantive held-out split and diverse strata", () => {
    const tooSmallTest = fixture();
    tooSmallTest.queries.forEach((item, index) => { item.split = index === 0 ? "test" : "train"; });
    const testResult = evaluatePairedSkillRetrieval(tooSmallTest);
    expect(testResult.insufficiencyReasons).toContain("held-out test queries 1 < required 10");

    const oneStratum = fixture();
    oneStratum.queries.forEach((item) => { item.stratum = "one-stratum"; });
    const stratumResult = evaluatePairedSkillRetrieval(oneStratum);
    expect(stratumResult.insufficiencyReasons).toContain("distinct strata 1 < minimum 4");
  });

  it("reports negative-query abstention without manufacturing recall or MRR", () => {
    const result = evaluatePairedSkillRetrieval(fixture());
    const negative = result.queries.find((item) => item.queryId === "query-49");

    expect(negative?.lexical).toMatchObject({ recallAtK: null, ndcgAtK: null, mrrAtK: null, harmfulHitRateAtK: 1 });
    expect(negative?.ann).toMatchObject({ recallAtK: null, ndcgAtK: null, mrrAtK: null, harmfulHitRateAtK: 0 });
    expect(negative?.overlapAtK).toBe(0);
  });

  it("keeps the CLI fail-closed on insufficient evidence unless explicitly allowed", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-skill-retrieval-"));
    const path = join(directory, "fixture.json");
    writeFileSync(path, JSON.stringify(fixture(5)), "utf8");
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      expect(runSkillRetrievalCompareCli(["--input", path])).toBe(2);
      expect(runSkillRetrievalCompareCli(["--input", path, "--allow-insufficient"])).toBe(0);
      expect(output).toHaveBeenCalledTimes(2);
    } finally {
      output.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
