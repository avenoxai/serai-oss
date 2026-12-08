/** Orvant kusurlu.py:261,325,352-inspired synthetic checker challenges; see NOTICE. */
import { readFileSync, readdirSync } from "node:fs";
import { sha256, type VerifierChallengeInput, type VerifierOutcome } from "@serai/core";
import { createDonorAdaptedScenarios } from "./donors.js";
import { buildScenarioFrames, scoreScenarioFrames } from "./runner.js";
import { withFrozenClock } from "./micro/clock.js";
import type { BenchFrame } from "./types.js";

/** Alternate checkers are local test/runner inputs, never MCP command strings. */
export interface DonorChallengeChecker {
  digest: string;
  evaluate: (frame: BenchFrame) => boolean;
}

function scorerDigest(): string {
  const files = ["runner", "known-gap", "types", "micro/clock", "donors", "verifier-challenges"];
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const sources = files.map((name) => [name, readFileSync(new URL(`./${name}.${extension}`, import.meta.url), "utf8")]);
  const directory = new URL("./scorers/", import.meta.url);
  const names = readdirSync(directory).filter((name) => /\.(?:js|ts)$/.test(name)).sort();
  for (const name of names) sources.push([`scorers/${name}`, readFileSync(new URL(name, directory), "utf8")]);
  return sha256(sources);
}

/**
 * Exercise the existing deterministic bench scorer with a correct reference plus
 * empty, wrong-only and mixed evidence. Disposable local evidence; no hub writes.
 */
export function buildDonorVerifierChallengeEvidence(checker?: DonorChallengeChecker): VerifierChallengeInput {
  const scenario = createDonorAdaptedScenarios().find((s) => s.scenarioId === "donor-memoryagentbench-test-time-learning")!;
  const { frame } = withFrozenClock(scenario.dataset.nowIso, () => buildScenarioFrames(scenario));
  const learned = frame.retrieval.items.find((item) => item.sourceId === "memory_donor_mab_ttl");
  if (!learned) throw new Error("Synthetic donor reference lacks the learned item.");
  const wrong = { ...learned, id: "item_wrong", sourceId: "memory_donor_mab_wrong", content: "Use frost-legacy-v1, the wrong template." };
  const variants = [
    { id: "reference", expected: "pass" as const, items: frame.retrieval.items },
    { id: "empty", expected: "behavioral-reject" as const, items: [] },
    { id: "wrong-only", expected: "behavioral-reject" as const, items: [wrong] },
    { id: "mixed", expected: "behavioral-reject" as const, items: [learned, wrong] }
  ];
  const verifierDigest = checker?.digest ?? scorerDigest();
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const cases: VerifierChallengeInput["cases"] = [];
  const observations: VerifierChallengeInput["observations"] = [];
  for (const variant of variants) {
    const candidate = structuredClone(frame);
    candidate.retrieval.items = structuredClone(variant.items);
    const inputDigest = sha256({ labels: scenario.labels, frame: candidate });
    let outcome: VerifierOutcome;
    try {
      const passed = checker ? checker.evaluate(candidate) : scoreScenarioFrames(scenario, { frame: candidate, rebuiltFrame: candidate }).passed;
      if (typeof passed !== "boolean") outcome = "verifier-error";
      else outcome = passed ? "pass" : "behavioral-reject";
    } catch { outcome = "verifier-error"; }
    cases.push({ ...scope, id: variant.id, criterionId: "learned-preference", inputDigest, verifierDigest,
      expected: variant.expected, required: true, applicable: true });
    observations.push({ ...scope, caseId: variant.id, inputDigest, verifierDigest, outcome, evidence: [`bench:donor-mab:${variant.id}`] });
  }
  return { ...scope, verifierDigest, criterionIds: ["learned-preference"], cases, observations };
}
