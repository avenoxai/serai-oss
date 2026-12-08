import { join } from "node:path";
import { sha256 } from "@serai/core";
import { loadCorpusDir } from "../corpus.js";
import { auditCorpusQuality } from "../corpus-quality.js";
import { CONTEXT_SENSITIVITY_CASES, runContextSensitivity } from "../context-sensitivity.js";
import { sourceHeldOutCoverage } from "../source-held-out.js";
import { measureCorpus } from "./corpus.js";
import { metric, type MeasureProbe } from "./report.js";

const corpusDirectories = ["public", "generated", "contrast", "context-quality", "source-held-out", "context-sensitivity"] as const;

/** Audit the mixture, so loading the holdout alone cannot conceal a cross-split collision. */
export function measureContextCorpusQuality(root: string): MeasureProbe {
  const corpora = corpusDirectories.map(name => ({ name, scenarios: loadCorpusDir(join(root, "packages/bench/corpus", name)) }));
  const scenarios = corpora.flatMap(corpus => corpus.scenarios);
  const audit = auditCorpusQuality(scenarios);
  const heldOut = corpora.find(corpus => corpus.name === "source-held-out")!.scenarios;
  const heldOutAudit = auditCorpusQuality(heldOut);
  const heldOutCoverage = sourceHeldOutCoverage(heldOut.map(scenario => scenario.scenarioId));
  const errors = audit.issues.filter(issue => issue.severity === "error");
  const admittedHoldout = heldOutCoverage.complete && audit.counts.heldOutEligibleScenarios === heldOut.length;
  return {
    id: "context.corpus-quality",
    fixtureDigest: sha256({ contract: "offline-context-corpus-quality.v1", corpora }),
    status: errors.length || heldOutAudit.status === "INVALID" ? "FAIL" : admittedHoldout ? "PASS" : "UNAVAILABLE",
    metrics: scenarios.length === 0 ? [] : [
      metric("source_backed_scenarios", audit.counts.sourceBackedScenarios, "count", "informational", scenarios.length),
      metric("eligible_held_out_scenarios", audit.counts.heldOutEligibleScenarios, "count", "informational", scenarios.length),
      metric("source_documents", audit.counts.uniqueSourceDocuments, "count", "informational", scenarios.length),
      metric("template_families", audit.counts.templateFamilies, "count", "informational", scenarios.length),
      metric("unreviewed_scenarios", audit.counts.unreviewed, "count", "informational", scenarios.length),
      metric("blocking_issues", errors.length, "count", "lower", scenarios.length)
    ],
    evidence: {
      audit,
      heldOutAudit,
      heldOutCoverage,
      heldOutCorpusSha256: sha256(heldOut),
      corpusScenarioKeys: corpora.flatMap(corpus => corpus.scenarios.map(scenario => `${corpus.name}/${scenario.scenarioId}`)),
      corpusSizes: Object.fromEntries(corpora.map(corpus => [corpus.name, corpus.scenarios.length])),
      boundary: "PASS means the audit found no blocking defect and the independent holdout is eligible. Legacy independence can remain LIMITED; this is not human adjudication or an effective sample-size estimate.",
      modelTaskSuccess: "UNKNOWN"
    }
  };
}

/** Separate holdout results from the frozen public L0 mean and from corpus eligibility. */
export function measureSourceHeldOut(root: string): MeasureProbe {
  const scenarios = loadCorpusDir(join(root, "packages/bench/corpus/source-held-out"));
  const audit = auditCorpusQuality(scenarios);
  const coverage = sourceHeldOutCoverage(scenarios.map(scenario => scenario.scenarioId));
  const probe = measureCorpus(scenarios, "retrieval.source-held-out", sha256({ datasetBase: "empty", contract: "source-held-out.v1" }));
  if (audit.status === "INVALID") probe.status = "FAIL";
  else if (probe.status !== "FAIL" && (!coverage.complete || audit.counts.heldOutEligibleScenarios !== scenarios.length || scenarios.length === 0)) probe.status = "UNAVAILABLE";
  return {
    ...probe,
    evidence: {
      ...probe.evidence,
      corpusQuality: audit,
      corpusQualityScope: "Only the source-held-out directory; cross-corpus eligibility requires the matching context.corpus-quality probe.",
      corpusSha256: sha256(scenarios),
      coverage,
      crossCorpusEligibility: { status: "UNKNOWN", requiredProbe: "context.corpus-quality", reason: "The mixture audit has not been joined to these observations." },
      tuning: "DEFAULT_TUNING",
      includedInFrozenPublicL0: false,
      boundary: "Source-backed fixture retrieval, using existing labels and scorers. Local label eligibility alone does not establish cross-corpus holdout independence. Authored passages and tasks are synthetic, not real agent outcomes. Observed failures take precedence over incompleteness; expected missing case IDs remain visible in coverage.",
      modelTaskSuccess: "UNKNOWN"
    }
  };
}

/** Join only matching, freshly measured source inputs; keep independent score observations. */
export function withSourceHeldOutEligibility(heldOut: MeasureProbe, mixture: MeasureProbe | undefined): MeasureProbe {
  const audit = mixture?.evidence.audit as ReturnType<typeof auditCorpusQuality> | undefined;
  const coverage = mixture?.evidence.heldOutCoverage as ReturnType<typeof sourceHeldOutCoverage> | undefined;
  const matches = typeof heldOut.evidence.corpusSha256 === "string" && mixture?.evidence.heldOutCorpusSha256 === heldOut.evidence.corpusSha256;
  const available = mixture?.id === "context.corpus-quality" && mixture.status !== "UNAVAILABLE" && audit && coverage && matches;
  const eligible = available && audit.status !== "INVALID" && coverage.complete && audit.counts.heldOutEligibleScenarios === coverage.expected;
  return { ...heldOut, evidence: { ...heldOut.evidence, crossCorpusEligibility: {
    status: available ? eligible ? "ELIGIBLE" : "INELIGIBLE" : "UNKNOWN",
    requiredProbe: "context.corpus-quality",
    auditFixtureDigest: available ? mixture.fixtureDigest : null,
    reason: available ? eligible ? "Matching full-mixture audit retains all registered holdout cases without a blocking independence issue."
      : "The full-mixture audit reports missing cases or an independence defect."
      : "No available full-mixture audit matches these source input bytes."
  } } };
}

/** Strength observations remain per condition; known capacity limits never become a pooled lift. */
export function measureContextSensitivity(root: string): MeasureProbe {
  const sensitivity = runContextSensitivity({ root });
  return {
    id: "retrieval.sensitivity",
    fixtureDigest: sha256({ contract: "offline-context-sensitivity.v1", cases: CONTEXT_SENSITIVITY_CASES,
      corpus: sensitivity.corpusSha256, profile: sensitivity.baseProfile, arms: sensitivity.arms }),
    status: sensitivity.status === "FAIL" ? "FAIL" : sensitivity.status === "INCOMPLETE" ? "UNAVAILABLE" : "PASS",
    metrics: [
      metric("missing_or_invalid_cases", sensitivity.results.filter(row => row.observations === null).length, "count", "lower", sensitivity.results.length),
      ...sensitivity.results.flatMap(row => row.observations ? [
        metric(`${row.scenarioId}.reference_meets_bar`, row.observations.reference.metBar ? 1 : 0, "ratio", row.required ? "higher" : "informational", 1),
        metric(`${row.scenarioId}.declared_property_holds`, row.passed ? 1 : 0, "ratio", row.required ? "higher" : "informational", 4),
        ...Object.entries(row.observations).flatMap(([arm, observation]) => [
          metric(`${row.scenarioId}.${arm}.composite`, observation.composite, "ratio", "informational", 1),
          metric(`${row.scenarioId}.${arm}.violations`, observation.violationCount, "count", "informational", 1)
        ])
      ] : [])
    ],
    evidence: {
      sensitivity,
      includedInFrozenPublicL0: false,
      boundary: "PASS means required strength and authority checks hold. The nested status retains PARTIAL when measured spelling or capacity conditions remain unresolved.",
      modelTaskSuccess: "UNKNOWN"
    }
  };
}
