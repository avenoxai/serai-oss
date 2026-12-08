import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadCorpusDir } from "../src/corpus.js";
import { runScenario } from "../src/runner.js";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { observeOfflineAdmission, summarizeOfflineAdmission, offlineAdmissionExitCode } from "../src/offline-admission.js";
import type { BenchScenario, BenchScenarioResult, BenchScorerResult } from "../src/types.js";

function fixture(decision: BenchScenario["decision"] = "retrieval.rank") {
  const scenario = JSON.parse(readFileSync(new URL("../corpus/public/exact-match-anchor.json", import.meta.url), "utf8")) as BenchScenario;
  scenario.decision = decision;
  scenario.labels = {};
  delete scenario.knownGap;
  const result: BenchScenarioResult = { scenarioId: scenario.scenarioId, decision, composite: 1,
    passed: true, verdict: "PASS", weightedEvidence: true, timingMs: 0, scorerResults: [] };
  return { scenario, result };
}
const scored = (scorer: string, extra: Partial<BenchScorerResult> = {}): BenchScorerResult => ({ scorer, score: 1, violations: [],
  ...(scorer === "tokenBudget" ? { detail: { actual: 12, ceiling: 100 } }
    : scorer === "stability" ? { detail: { stable: true } } : {}), ...extra });
const ref = { kind: "retrieval-item" as const, ref: "fixture-source", why: "Declared test obligation" };

describe("offline admission alongside frozen L0", () => {
  it.each(["retrieval.rank", "hints.skills", "hints.tools", "digest.delta"] as const)("accepts an executed membership obligation for %s", decision => {
    const { scenario, result } = fixture(decision);
    scenario.labels.mustNotInclude = [ref];
    result.scorerResults = [scored("mustInclude"), scored("mustNotInclude")];
    const admission = observeOfflineAdmission(scenario, result);
    assert.equal(admission.acceptance, "PASS");
    assert.equal(admission.weightedEvidence, true);
    result.scorerResults.pop();
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
  });
  it.each(["frame.compile", "render.stability"] as const)("requires executed stability for %s, but no undeclared budget", decision => {
    const { scenario, result } = fixture(decision);
    delete scenario.request.maxFrameTokens;
    delete scenario.request.budget;
    result.scorerResults = [scored("stability")];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "PASS");
    result.scorerResults = [];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
  });
  it("does not promote an unweighted composite to admission evidence", () => {
    const { scenario, result } = fixture("digest.delta");
    scenario.labels.mustNotInclude = [ref];
    result.scorerResults = [scored("mustNotInclude")];
    result.weightedEvidence = false;
    const admission = observeOfflineAdmission(scenario, result);
    assert.equal(admission.weightedEvidence, false);
    assert.equal(admission.acceptance, "INSUFFICIENT_EVIDENCE");
    assert.ok(admission.missingEvidence.includes("unweighted-composite"));
  });
  it("measures the shipped exclusion-only security and archived-skill tasks", () => {
    const corpus = loadCorpusDir(fileURLToPath(new URL("../corpus/public", import.meta.url)));
    const tasks = corpus.filter(task => ["seat-private-isolation", "skill-hint-archived-never"].includes(task.scenarioId));
    assert.equal(tasks.length, 2);
    for (const task of tasks) {
      const admission = observeOfflineAdmission(task, runScenario(task));
      assert.equal(admission.acceptance, "PASS", task.scenarioId);
      assert.ok(admission.assertedScorers.includes("mustNotInclude"));
    }
  });
  it("does not mistake an unlabeled perfect composite for retrieval evidence", () => {
    const { scenario, result } = fixture();
    result.scorerResults = [scored("mustInclude"), scored("ndcg", { detail: { skipped: true } }), scored("tokenBudget")];
    const observation = observeOfflineAdmission(scenario, result);
    assert.equal(observation.acceptance, "INSUFFICIENT_EVIDENCE");
    assert.deepEqual(observation.assertedScorers, ["tokenBudget"]);
    assert.ok(observation.missingEvidence.includes("unobserved-obligation:ranking-evidence"));
  });
  it("does not let an all-zero relevance ideal manufacture ranking evidence", () => {
    const { scenario, result } = fixture();
    scenario.labels.graded = [{ ...ref, grade: 0 }];
    result.scorerResults = [scored("ndcg")];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
  });
  it("accepts an observed ranking assertion with relevance ground truth", () => {
    const { scenario, result } = fixture();
    scenario.labels.graded = [{ ...ref, grade: 3 }];
    result.scorerResults = [scored("ndcg")];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "PASS");
  });
  for (const [decision, scorer, key] of [["hints.skills", "skillHints", "expectedSkillHints"], ["hints.tools", "toolHints", "expectedToolHints"]] as const) {
    it(`distinguishes absent ${key} from an explicit empty expectation`, () => {
      const { scenario, result } = fixture(decision);
      result.scorerResults = [scored(scorer)];
      assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
      scenario.labels[key] = [];
      assert.equal(observeOfflineAdmission(scenario, result).acceptance, "PASS");
      result.scorerResults[0]!.detail = { skipped: true };
      assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
    });
  }
  it("keeps label-free stability and frame-budget tests useful", () => {
    const stable = fixture("render.stability");
    stable.result.scorerResults = [scored("stability")];
    assert.equal(observeOfflineAdmission(stable.scenario, stable.result).acceptance, "PASS");
    const frame = fixture("frame.compile");
    frame.scenario.labels.maxTokens = 100;
    frame.result.scorerResults = [scored("stability"), scored("tokenBudget")];
    assert.equal(observeOfflineAdmission(frame.scenario, frame.result).acceptance, "PASS");
    frame.result.scorerResults.pop();
    assert.equal(observeOfflineAdmission(frame.scenario, frame.result).acceptance, "INSUFFICIENT_EVIDENCE");
  });
  for (const detail of [{ actual: 12 }, { ceiling: 100 }, { actual: NaN, ceiling: 100 }, { actual: 12, ceiling: Infinity }, { actual: -1, ceiling: 100 }]) {
    it(`requires observed finite nonnegative token counts and a ceiling ${JSON.stringify(detail)}`, () => {
      const { scenario, result } = fixture("frame.compile");
      scenario.labels.maxTokens = 100;
      result.scorerResults = [scored("stability"), scored("tokenBudget", { detail })];
      assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
    });
  }
  it("does not accept an unobserved stability comparison", () => {
    const { scenario, result } = fixture("render.stability");
    result.scorerResults = [scored("stability", { detail: {} })];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
  });
  it("does not hide adverse detail behind a contradictory score or empty violations", () => {
    const { scenario, result } = fixture("frame.compile");
    result.scorerResults = [scored("stability", { detail: { stable: false } }), scored("tokenBudget", { detail: { actual: 101, ceiling: 100 } })];
    const observation = observeOfflineAdmission(scenario, result);
    assert.equal(observation.acceptance, "OBSERVED_FAILURE");
    assert.deepEqual(observation.failures, ["observed-instability", "observed-token-budget-overrun"]);
  });
  it("recognizes a declared zero-weight exclusion as a real digest assertion", () => {
    const { scenario, result } = fixture("digest.delta");
    result.scorerResults = [scored("mustNotInclude")];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "INSUFFICIENT_EVIDENCE");
    scenario.labels.mustNotInclude = [ref];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "PASS");
  });
  it("keeps a hard violation red even with knownGap, passed=true and missing labels", () => {
    const { scenario, result } = fixture();
    scenario.knownGap = "documented limitation";
    result.scorerResults = [scored("mustNotInclude", { violations: [{ scenarioId: scenario.scenarioId, scorer: "mustNotInclude", message: "forbidden source returned" }] })];
    const before = JSON.stringify({ scenario, result });
    const observation = observeOfflineAdmission(scenario, result);
    assert.equal(observation.acceptance, "OBSERVED_FAILURE");
    assert.ok(observation.failures.includes("violation:mustNotInclude"));
    assert.ok(observation.missingEvidence.length > 0);
    assert.equal(JSON.stringify({ scenario, result }), before);
  });
  it("catches a known-gap score-floor failure without hard violations", () => {
    const { scenario, result } = fixture();
    scenario.knownGap = "known but not accepted";
    scenario.minScore = .9;
    result.composite = .8;
    assert.equal(result.passed, true);
    assert.ok(observeOfflineAdmission(scenario, result).failures.includes("composite-below-frozen-minimum"));
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "OBSERVED_FAILURE");
  });
  it("leaves a non-failing known gap unresolved rather than silently accepting it", () => {
    const { scenario, result } = fixture("render.stability");
    scenario.knownGap = "known limitation";
    result.scorerResults = [scored("stability")];
    assert.equal(observeOfflineAdmission(scenario, result).acceptance, "KNOWN_GAP");
  });
  it("requires all declared exclusion assertions to execute", () => {
    const { scenario, result } = fixture("render.stability");
    scenario.labels.mustNotInclude = [ref];
    result.scorerResults = [scored("stability")];
    assert.ok(observeOfflineAdmission(scenario, result).missingEvidence.includes("unobserved-obligation:mustNotInclude"));
  });
  for (const value of [NaN, Infinity, -1, 1.01]) {
    it(`fails closed on corrupt score/composite ${value}`, () => {
      const { scenario, result } = fixture("render.stability");
      result.scorerResults = [scored("stability", { score: value })];
      result.composite = value;
      const observation = observeOfflineAdmission(scenario, result);
      assert.equal(observation.acceptance, "OBSERVED_FAILURE");
      assert.ok(observation.failures.includes("invalid-score:stability"));
      assert.ok(observation.failures.includes("invalid-composite"));
    });
  }
  it("rejects duplicate scorers and mismatched task identities", () => {
    const { scenario, result } = fixture("render.stability");
    result.scorerResults = [scored("stability"), scored("stability")];
    result.scenarioId = "unrelated-task";
    assert.deepEqual(observeOfflineAdmission(scenario, result).failures, ["duplicate-scorer:stability", "scenario-identity-mismatch"]);
  });
  it("gives observed boundary failures precedence over unavailable obligations", () => {
    const { scenario, result } = fixture();
    assert.equal(observeOfflineAdmission(scenario, result, ["excluded-memory-reentry"]).acceptance, "OBSERVED_FAILURE");
  });
});

describe("offline strict gate", () => {
  it("allows measured passes with declared known gaps but keeps all-gap runs unknown", () => {
    const { scenario, result } = fixture("render.stability");
    result.scorerResults = [scored("stability")];
    const pass = observeOfflineAdmission(scenario, result);
    scenario.knownGap = "declared gap";
    const gap = observeOfflineAdmission(scenario, result);
    assert.equal(summarizeOfflineAdmission([gap]).status, "UNKNOWN");
    assert.equal(summarizeOfflineAdmission([pass, gap]).status, "PASS");
  });
  it("keeps an empty input unknown, never vacuously green", () => {
    assert.equal(summarizeOfflineAdmission([]).status, "UNKNOWN");
    assert.equal(offlineAdmissionExitCode("UNKNOWN"), 4);
  });
  it("does not hide a failure behind missing evidence and never authorizes promotion", () => {
    const empty = fixture();
    const missing = observeOfflineAdmission(empty.scenario, empty.result);
    const bad = observeOfflineAdmission(empty.scenario, empty.result, ["citation-link-invalid"]);
    const summary = summarizeOfflineAdmission([missing, bad]);
    assert.equal(summary.status, "FAIL");
    assert.equal(summary.counts.OBSERVED_FAILURE, 1);
    assert.equal(summary.counts.INSUFFICIENT_EVIDENCE, 1);
    assert.equal(summary.promotionEligible, false);
    assert.equal(summary.modelBenefit, "UNKNOWN");
    assert.equal(offlineAdmissionExitCode(summary.status), 1);
  });
  it("rejects a corrupt status rather than incrementing an unknown counter to NaN", () => {
    const bad = { acceptance: "GREEN", weightedEvidence: false, assertedScorers: [], missingEvidence: [], failures: [] };
    assert.throws(() => summarizeOfflineAdmission([bad as never]), /Invalid offline admission status/);
  });
  it("distinguishes offline pass from model-benefit evidence", () => {
    const { scenario, result } = fixture("render.stability");
    result.scorerResults = [scored("stability")];
    const summary = summarizeOfflineAdmission([observeOfflineAdmission(scenario, result)]);
    assert.equal(summary.status, "PASS");
    assert.equal(summary.promotionEligible, false);
    assert.equal(offlineAdmissionExitCode(summary.status), 0);
  });
});
