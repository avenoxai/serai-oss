import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadCorpusDir } from "../src/corpus.js";
import {
  GENERATED_NOW_ISO,
  generateL0Scenario,
  listL0Templates,
  makeNonsenseVocabulary,
  serializeScenario,
  writeL0Scenario
} from "../src/generate/index.js";
import { runCorpus, runScenario } from "../src/runner.js";

const publicCorpusDir = fileURLToPath(new URL("../corpus/public", import.meta.url));
const generatedCorpusDir = fileURLToPath(new URL("../corpus/generated", import.meta.url));
const templates = [...listL0Templates()];

function corpusText(dir: string): string {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n")
    .toLowerCase();
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("synthetic L0 generator", () => {
  it("ships the initial retrieval template library", () => {
    expect(templates).toEqual([
      "anchor-long-tail",
      "conflicting-authority",
      "conflicting-evidence",
      "decoy-density",
      "intent-routing-stress",
      "multi-hop-synthesis"
    ]);
  });

  it.each(templates)("emits byte-identical JSON for %s with the same seed", (template) => {
    const first = serializeScenario(generateL0Scenario({ template, seed: "17" }));
    const second = serializeScenario(generateL0Scenario({ template, seed: "17" }));
    expect(second).toBe(first);
  });

  it("round-trips generated scenarios through the corpus loader and runner", () => {
    const dir = makeTempDir("bench-generated-");
    for (const template of templates) {
      writeL0Scenario({ template, seed: "17", outDir: dir });
    }

    const scenarios = loadCorpusDir(dir);
    expect(scenarios).toHaveLength(templates.length);
    for (const scenario of scenarios) {
      const result = runScenario(scenario);
      expect(result.scenarioId).toBe(scenario.scenarioId);
      expect(result.knownGap).toBe(scenario.knownGap);
      // A generated known gap reproduces exactly its pinned shortfall; every other family passes.
      expect(result.verdict).toBe(scenario.knownGap === undefined ? "PASS" : "EXPECTED_SHORTFALL");
      expect(result.composite).toEqual(expect.any(Number));
    }
  });

  it.each(templates)("keeps deterministic nonsense tokens for %s out of the hand-authored public corpus", (template) => {
    const publicText = corpusText(publicCorpusDir);
    const vocab = makeNonsenseVocabulary(`${template}:17`);
    for (const token of vocab.tokens) {
      expect(publicText).not.toContain(token.toLowerCase());
    }
  });

  it("pins only the conflicting-authority family as a known gap; every other generated family is scored", () => {
    const scenarios = loadCorpusDir(generatedCorpusDir);
    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) {
      expect(scenario.provenance.kind).toBe("synthetic");
      expect(scenario.provenance.sourceRefs.join("\n")).toContain("packages/bench/src/generate/");
      if (scenario.scenarioId.startsWith("generated-conflicting-authority-")) {
        expect(scenario.knownGap).toMatch(/^generated:conflicting-authority:/);
        expect(scenario.knownGapReason).toMatch(/retrieval\.authorityDemotionEnabled/);
        // One constant pins every seed; a breach message must send the reader there, not to the JSON.
        expect(scenario.knownGapPinSource).toMatch(/^packages\/bench\/src\/generate\/templates\.ts CONFLICTING_AUTHORITY_EXPECTED_COMPOSITE, then regenerate .* with gen:l0$/);
      } else {
        expect(scenario.knownGap).toBeUndefined();
      }
    }
  });

  it("runs the checked-in generated corpus green: scored families pass, pinned gaps hold", { timeout: 120_000 }, () => {
    const scenarios = loadCorpusDir(generatedCorpusDir);
    const result = runCorpus(scenarios, { scoredAt: GENERATED_NOW_ISO });

    // The five families that already pass were bare known gaps until 2026-09-24, so a regression
    // on decoy density, conflicting evidence, anchors, multi-hop or intent routing was invisible.
    expect(result.status).toBe("SCORED");
    expect(result.scoredScenarioCount).toBe(scenarios.filter((scenario) => scenario.knownGap === undefined).length);
    expect(result.knownGaps.breaches).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.composite).toBe(1);
  });
});
