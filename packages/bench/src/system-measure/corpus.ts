import { join } from "node:path";
import { createDemoDataset, sha256 } from "@serai/core";
import { loadCorpusDir } from "../corpus.js";
import { runCorpus } from "../runner.js";
import { L0_ARM_CONTRAST_CLAIMS, runL0ArmContrasts } from "../arm-contrast.js";
import { loadRegisteredL0Corpora } from "../registered-l0-diagnostics.js";
import { buildL0DiagnosticCoverage, diagnosticContrastContracts } from "../diagnostic-coverage.js";
import type { BenchScenario } from "../types.js";
import { metric, type MeasureProbe } from "./report.js";

/** Same adjudication, known-gap pins and frame scorers as hub bench-run. */
export function measureCorpus(scenarios: BenchScenario[], id: string, baseDigest = sha256(createDemoDataset())): MeasureProbe {
  const run = runCorpus(scenarios, { scoredAt: "2026-05-17T12:00:00.000Z" });
  const scored = run.results.filter(row => row.knownGap === undefined);
  return {
    id,
    fixtureDigest: sha256({ version: 1, baseDigest, scenarios }),
    status: run.status === "INSUFFICIENT_COVERAGE" ? "UNAVAILABLE" : run.passed ? "PASS" : "FAIL",
    metrics: scored.length === 0 ? [] : [
      metric("composite", run.composite, "ratio", "higher", scored.length),
      metric("pass_rate", scored.filter(row => row.passed).length / scored.length, "ratio", "higher", scored.length),
      metric("known_gap_count", run.knownGapCount, "count", "informational", run.results.length),
      metric("known_gap_breaches", run.knownGaps.breaches.length, "count", "lower", run.results.length),
      ...run.results.flatMap(row => [
        metric(`${row.scenarioId}.composite`, row.composite, "ratio", row.knownGap ? "informational" : "higher", 1),
        metric(`${row.scenarioId}.violations`, row.scorerResults.reduce((sum, scorer) => sum + scorer.violations.length, 0), "count", row.knownGap ? "informational" : "lower", 1),
        ...row.scorerResults.filter(scorer => scorer.scorer === "ndcg" && scorer.detail?.skipped !== true).flatMap(scorer => [
          metric(`${row.scenarioId}.ndcg5`, scorer.score, "ratio", "higher", 1),
          metric(`${row.scenarioId}.recall10`, Number(scorer.detail?.recall10), "ratio", "higher", 1)
        ])
      ])
    ],
    evidence: {
      diagnosticCoverage: run.diagnosticCoverage,
      scored: run.scoredScenarioCount, knownGaps: run.knownGapCount,
      verdictCounts: run.verdictCounts, failures: run.failures,
      scenarios: run.results.map(row => ({ id: row.scenarioId, verdict: row.verdict, weightedEvidence: row.weightedEvidence }))
    }
  };
}

export function loadCoreLoopCorpora(root: string): Array<() => MeasureProbe> {
  const scenarios = loadCorpusDir(join(root, "packages/bench/corpus/public"));
  const groups = [
    ["context.frame", ["frame.compile", "digest.delta", "render.stability"]],
    ["retrieval.recall", ["retrieval.rank"]],
    ["skills.delivery", ["hints.skills"]],
    ["tools.delivery", ["hints.tools"]]
  ] as const;
  return groups.map(([id, decisions]) => () => measureCorpus(scenarios.filter(row => (decisions as readonly string[]).includes(row.decision)), id));
}

/** Reuse claimed subsystem ON/OFF runs, never invent a hub-off model-success score. */
export async function measureAdvantage(root: string): Promise<MeasureProbe> {
  const corpora = loadRegisteredL0Corpora(root);
  const report = await runL0ArmContrasts(L0_ARM_CONTRAST_CLAIMS, corpora);
  return {
    id: "advantage.arm-contrast",
    fixtureDigest: sha256({ version: 1, base: createDemoDataset(), claims: L0_ARM_CONTRAST_CLAIMS, corpora }),
    status: report.passed ? "PASS" : "FAIL",
    metrics: [
      metric("discriminating_claim_rate", report.results.filter(row => row.passed).length / report.results.length, "ratio", "higher", report.results.length),
      ...report.results.flatMap(row => [
        metric(`${row.claimId}.discriminates`, row.passed ? 1 : 0, "ratio", "higher", Math.max(1, row.scenarios.length)),
        ...row.scenarios.filter(entry => entry.on && entry.off).flatMap(entry => [
          metric(`${row.claimId}.${entry.scenarioId}.on_composite`, entry.on!.composite, "ratio", "higher", 1),
          metric(`${row.claimId}.${entry.scenarioId}.on_violations`, entry.on!.violationCount, "count", "lower", 1),
          metric(`${row.claimId}.${entry.scenarioId}.composite_delta`, entry.compositeDelta!, "ratio", "informational", 1)
        ])
      ])
    ],
    evidence: { minDelta: report.minDelta, claims: report.results, modelTaskSuccess: "UNKNOWN",
      diagnosticCoverage: buildL0DiagnosticCoverage({
        scenarios: [...corpora.public, ...corpora.generated, ...corpora.contrast, ...corpora.vectorArm.map(row => row.scenario)],
        // The primary corpus was not run at a selected tuning in this probe. Preserve that
        // missing population even though the separately observed fixed-arm claims are complete.
        observations: [], contrastReport: report, contrastScenarioContracts: diagnosticContrastContracts(corpora),
        measurementScope: "registered-contrasts"
      })
    }
  };
}
