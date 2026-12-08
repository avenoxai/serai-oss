import { createHash } from "node:crypto";
import { applyTuningOverrides, DEFAULT_TUNING, type HubTuning } from "@serai/core";
import { canonicalCandidateHash, resolveCandidateDescriptor, type CandidateDescriptor } from "./candidate.js";
import { runCorpus } from "./runner.js";
import { copyScenarioSources } from "./scenario-source.js";
import type { BenchCorpusResult, BenchScenario } from "./types.js";

export interface L0CorpusPairResult {
  incumbent: BenchCorpusResult;
  candidate: BenchCorpusResult;
  delta: {
    compositeDelta: number;
    perScenarioDeltas: Array<{
      scenarioId: string;
      compositeDelta: number;
    }>;
  };
  candidateHash: string;
  byteStable: {
    incumbent: boolean;
    candidate: boolean;
  };
}

function freezeValue<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeValue(child);
  return value;
}

function frozenCorpus(corpus: readonly BenchScenario[]): BenchScenario[] {
  const clone = JSON.parse(JSON.stringify(corpus)) as BenchScenario[];
  // Keep each scenario's corpus file, so a breach in either arm still names where to re-pin.
  copyScenarioSources(corpus, clone);
  return freezeValue(clone);
}

function artifactHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function effectiveTuningHash(tuning: HubTuning): string {
  const values = Object.fromEntries(
    Object.entries(tuning.knobs)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, knob]) => [key, knob.value])
  );
  return canonicalCandidateHash({
    tuningVersion: tuning.tuningVersion,
    overrideValues: values,
    overrideHash: "",
    codeVersion: ""
  });
}

function validateCandidateDescriptor(
  candidateDescriptor: CandidateDescriptor,
  candidateTuning: HubTuning,
  incumbentTuning: HubTuning
): string {
  const resolved = resolveCandidateDescriptor({
    tuningVersion: candidateDescriptor.tuningVersion,
    overrideValues: candidateDescriptor.overrideValues,
    codeVersion: candidateDescriptor.codeVersion
  });
  if (resolved.overrideHash !== candidateDescriptor.overrideHash) {
    throw new Error("CandidateDescriptor overrideHash does not match overrideValues.");
  }
  if (candidateDescriptor.tuningVersion !== candidateTuning.tuningVersion) {
    throw new Error(
      `CandidateDescriptor tuningVersion ${candidateDescriptor.tuningVersion} does not match candidate tuning ${candidateTuning.tuningVersion}.`
    );
  }
  const expectedTuning = applyTuningOverrides(incumbentTuning, candidateDescriptor.overrideValues, 0);
  const expectedAtDeclaredVersion = { ...expectedTuning, tuningVersion: candidateDescriptor.tuningVersion };
  if (effectiveTuningHash(expectedAtDeclaredVersion) !== effectiveTuningHash(candidateTuning)) {
    throw new Error("CandidateDescriptor overrideValues do not match the effective candidate tuning.");
  }
  return canonicalCandidateHash(candidateDescriptor);
}

function stableCorpusRun(
  corpus: BenchScenario[],
  input: { scoredAt: string; tuning?: HubTuning; codeVersion: string }
): { artifact: BenchCorpusResult; byteStable: boolean } {
  const first = runCorpus(corpus, input);
  const second = runCorpus(corpus, input);
  return {
    artifact: first,
    byteStable: artifactHash(first) === artifactHash(second)
  };
}

export function runCorpusPair(
  corpus: readonly BenchScenario[],
  input: {
    incumbentTuning?: HubTuning;
    candidateTuning: HubTuning;
    candidateDescriptor: CandidateDescriptor;
  }
): L0CorpusPairResult {
  const candidateHash = validateCandidateDescriptor(
    input.candidateDescriptor,
    input.candidateTuning,
    input.incumbentTuning ?? DEFAULT_TUNING
  );
  const fixture = frozenCorpus(corpus);
  const scoredAt = fixture[0]?.dataset.nowIso ?? "1970-01-01T00:00:00.000Z";
  const common = { scoredAt, codeVersion: input.candidateDescriptor.codeVersion };
  const incumbent = stableCorpusRun(fixture, { ...common, tuning: input.incumbentTuning });
  const candidate = stableCorpusRun(fixture, { ...common, tuning: input.candidateTuning });
  const incumbentByScenario = new Map(incumbent.artifact.results.map((result) => [result.scenarioId, result]));

  return {
    incumbent: incumbent.artifact,
    candidate: candidate.artifact,
    delta: {
      compositeDelta: candidate.artifact.composite - incumbent.artifact.composite,
      perScenarioDeltas: candidate.artifact.results.map((result) => ({
        scenarioId: result.scenarioId,
        compositeDelta: result.composite - (incumbentByScenario.get(result.scenarioId)?.composite ?? 0)
      }))
    },
    candidateHash,
    byteStable: {
      incumbent: incumbent.byteStable,
      candidate: candidate.byteStable
    }
  };
}
