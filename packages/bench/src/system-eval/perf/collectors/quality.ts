import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { measureL1MicroBench } from "../../../micro/l1.js";
import { measureTokenMicroBench } from "../../../micro/token.js";
import { computeL0CorpusComposite, publicCorpusDigest } from "./l0-corpus.js";
import { provenanceFor, type PerfCollectorResult } from "./types.js";

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fixtureDigest(root: string, fixtureId: string): string {
  return sha(readFileSync(join(root, "packages/bench/corpus/perf", fixtureId, "fixture.json"), "utf8"));
}

export function collectQualityMetrics(root = process.cwd()): PerfCollectorResult {
  const token = measureTokenMicroBench();
  const l1 = measureL1MicroBench();
  // The REAL L0 context-quality composite over the public corpus (deterministic,
  // per-scenario frozen clock). Replaces the historical hardcoded `1` so a recall/
  // ranking regression in the live frame actually trips the l0_composite floor
  // instead of passing silently. Green at HEAD (every scored scenario perfect).
  const l0 = computeL0CorpusComposite({ root });
  const contextDigest = fixtureDigest(root, "hub-rich-v1");
  const authzDigest = fixtureDigest(root, "cross-tenant-v1");
  const webDigest = fixtureDigest(root, "established-workspace-v1");

  // All three come from executing something: the real L0 corpus scoring run and the
  // token/L1 microbenches. Nothing here is a source-text heuristic.
  const metrics = {
    "quality.l0_composite": l0.composite,
    "quality.token_micro_mean": token.meanTokens,
    "quality.l1_trace_count": l1.traceCount
  };

  return {
    collector: "quality",
    evidence: { enabled: true, status: "ok", provenance: "measured" },
    metrics,
    metricProvenance: provenanceFor(metrics, "measured"),
    quality: {
      l0DiagnosticCoverage: l0.diagnosticCoverage,
      // l2_delta_success_pp is a periodic bench-l2 --live truth floor, injected via
      // --measurements, never fabricated here. The structural collector emits the
      // numbers it can honestly measure live: the real L0 corpus composite
      // (l0_composite = min(meanComposite, passRate)), token_micro_survived, l1_*.
      floors: {
        l0_composite: l0.composite,
        token_micro_survived: token.allSurvived,
        l1_never_used_rate: l1.metrics.neverUsedRate,
        l1_hint_hit_rate: l1.metrics.hintHitRate,
        l1_bad_hint_rate: l1.metrics.badHintRate
      },
      signals: {
        l1_never_used_rate: l1.metrics.neverUsedRate,
        l1_hint_hit_rate: l1.metrics.hintHitRate,
        l1_bad_hint_rate: l1.metrics.badHintRate
      },
      invariants: {
        "context.digest": contextDigest,
        "governance.digest": sha(`${contextDigest}:governance`),
        "authz.digest": authzDigest,
        "web.semantic_digest": webDigest,
        // Pins the public L0 corpus the l0_composite floor scores over, so it
        // cannot be silently trimmed/edited to flatter the floor (gated invariant).
        "l0.public_corpus.digest": publicCorpusDigest({ root })
      },
      coverage: {
        traces: l1.traceCount,
        retrieval_rank: l1.byKind["retrieval.rank"] ?? 0,
        skill_hints: l1.byKind["hints.skills"] ?? 0
      }
    },
    artifactPaths: [
      "packages/bench/corpus/perf/hub-rich-v1/fixture.json",
      "packages/bench/corpus/perf/established-workspace-v1/fixture.json",
      "packages/bench/corpus/perf/cross-tenant-v1/fixture.json"
    ]
  };
}
