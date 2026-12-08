import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache, retrieveForContext } from "../src/retrieval/engine.js";
import { buildSearchableRecords, type SearchableRecord } from "../src/retrieval/records.js";
import { buildCreatedAtPercentileMap } from "../src/retrieval/scoring.js";
import { rankingTuning } from "./helpers/retrieval-ranking-fixture.js";
import { retrievalScaleFixture, RETRIEVAL_SCALE_INPUT, RETRIEVAL_SCALE_NOW as NOW } from "./helpers/retrieval-scale-fixture.js";

function record(id: string, createdAt?: string): SearchableRecord {
  return { id, sourceId: id, sourceKind: "repo_code", workspaceId: "ws_demo", scope: "project",
    title: id, content: "checksum retry", scopePath: id, semanticPath: id, createdAt };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); clearRetrievalCache(); });
afterEach(() => vi.useRealTimers());

describe("created-at percentile ordering", () => {
  it("assigns identical-age percentiles by binary ID across permutations", () => {
    const rows = [record("a", NOW.toISOString()), record("Z", NOW.toISOString()), record("A", NOW.toISOString())];
    const expected = new Map([["A", 0], ["Z", 0.5], ["a", 1]]);
    for (const order of [rows, [...rows].reverse(), [rows[1]!, rows[0]!, rows[2]!]]) {
      expect(buildCreatedAtPercentileMap(order, NOW)).toEqual(expected);
    }
    expect(rows.map(({ id }) => id)).toEqual(["a", "Z", "A"]);
  });

  it("does not change the existing invalid-clock non-ordering behavior", () => {
    // Invalid clocks are outside retrieval's supported inputs. Do not silently
    // redefine their NaN age comparisons as equal-age ties in this repair.
    const rows = [record("z", NOW.toISOString()), record("a", NOW.toISOString())];
    expect([...buildCreatedAtPercentileMap(rows, new Date(NaN))]).toEqual([["z", 0], ["a", 1]]);
    expect([...buildCreatedAtPercentileMap([...rows].reverse(), new Date(NaN))]).toEqual([["a", 0], ["z", 1]]);
  });

  it("keeps age primary, missing/invalid dates at 365 days, and future dates at zero", () => {
    const rows = [record("A-new", NOW.toISOString()), record("Z-old", "2020-01-01"),
      record("invalid", "invalid-date"), record("missing"), record("future", "2099-01-01")];
    expect([...buildCreatedAtPercentileMap(rows, NOW)]).toEqual([
      ["Z-old", 0], ["invalid", 0.25], ["missing", 0.5], ["A-new", 0.75], ["future", 1]
    ]);
    expect(buildCreatedAtPercentileMap([], NOW).size).toBe(0);
    expect(buildCreatedAtPercentileMap([rows[0]!], NOW).get("A-new")).toBe(1);
  });

  it.each([0, 1])("keeps real code-document ranking stable when documents are reordered (fusion=%i)", (fusion) => {
    const dataset = retrievalScaleFixture(createDemoDataset, 0, "distinct-subjects");
    dataset.memories = [];
    const document = dataset.documents[0]!, revision = dataset.documentRevisions[0]!, chunk = dataset.documentChunks[0]!;
    const ids = ["A", "Z", "a"];
    dataset.documents = ids.map((id) => ({ ...document, id: `doc_${id}`, kind: "code", currentRevisionId: `rev_${id}` }));
    dataset.documentRevisions = ids.map((id) => ({ ...revision, id: `rev_${id}`, documentId: `doc_${id}`, kind: "code" }));
    dataset.documentChunks = ids.map((id) => ({ ...chunk, id: `chunk_${id}`, documentId: `doc_${id}`, revisionId: `rev_${id}` }));
    const input = { ...RETRIEVAL_SCALE_INPUT, task: "checksum retry", tuning: rankingTuning(0, fusion) };
    const rank = () => {
      const records = buildSearchableRecords(dataset, input, NOW);
      expect(records).toHaveLength(3);
      expect(records.every((row) => row.sourceKind === "repo_code" && row.createdAt === NOW.toISOString())).toBe(true);
      const collector = createBufferingBenchTraceCollector();
      retrieveForContext(dataset, input, NOW, collector);
      const trace = collector.drain()[0];
      if (!trace || trace.payload.kind !== "retrieval.rank") throw new Error("missing rank trace");
      return trace.payload.candidates.map(({ recordId, finalScore, recencyPercentile }) => ({ recordId, finalScore, recencyPercentile }));
    };
    const forward = rank();
    expect(forward.map(({ recencyPercentile }) => recencyPercentile)).toEqual([1, 0.5, 0]);
    expect(forward[0]!.finalScore).toBeGreaterThan(forward[2]!.finalScore);
    dataset.documents.reverse();
    expect(rank()).toEqual(forward);
  });
});
