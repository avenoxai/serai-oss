import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyTuningOverrides, DEFAULT_TUNING, type HubTuning } from "@serai/core";
import { describe, expect, it } from "vitest";
import { resolveCandidateDescriptor } from "../src/candidate.js";
import { loadCorpusDir } from "../src/corpus.js";
import { runCorpusPair } from "../src/pair.js";
import { runScenario } from "../src/runner.js";
import type { BenchScenario, BenchScenarioResult } from "../src/types.js";

const publicCorpusDir = fileURLToPath(new URL("../corpus/public", import.meta.url));

const rankingScenario: BenchScenario = {
  schemaVersion: 1,
  scenarioId: "candidate-entity-anchor-ranking",
  title: "Candidate entity anchor changes a demo-dataset ranking",
  decision: "retrieval.rank",
  provenance: {
    kind: "synthetic",
    sourceRefs: ["packages/bench/test/candidate-pair.test.ts"],
    adjudicatedBy: "echo",
    createdAt: "2026-08-04T00:00:00.000Z"
  },
  dataset: {
    base: "demo",
    nowIso: "2026-08-04T00:00:00.000Z",
    overlay: {
      memories: [
        {
          id: "memory_entity_target",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          namespace: "candidate-pair",
          subject: "Orion",
          content: "Orion status note",
          source: "human",
          confidence: 1,
          createdAt: "2026-08-04T00:00:00.000Z"
        },
        {
          id: "memory_lexical_control",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          namespace: "candidate-pair",
          subject: "payment pipeline",
          content: "repair payment pipeline settlement failure",
          source: "human",
          confidence: 1,
          createdAt: "2026-08-04T00:00:00.000Z"
        }
      ]
    }
  },
  request: {
    task: "repair Orion payment pipeline",
    budget: { tier: "custom", maxItems: 20, maxTokens: 20_000, perSourceSoftCap: 1, budgetMode: "wire" }
  },
  labels: {
    graded: [
      { kind: "retrieval-item", ref: "memory_entity_target", grade: 3, why: "named entity target" },
      { kind: "retrieval-item", ref: "memory_lexical_control", grade: 1, why: "lexical control" }
    ]
  }
};

const overrideValues = {
  "retrieval.entityAnchorEnabled": 1,
  "retrieval.entityAnchorBoost": 100
} as const;

function candidateTuning(): HubTuning {
  return applyTuningOverrides(DEFAULT_TUNING, overrideValues, 1);
}

function descriptor(tuning: HubTuning, values: Record<string, unknown> = overrideValues) {
  return resolveCandidateDescriptor({
    tuningVersion: tuning.tuningVersion,
    overrideValues: values,
    codeVersion: "fixture-code-v1"
  });
}

describe("candidate-aware L0 runner", () => {
  it("threads a retrieval tuning that provably changes the ranked output", () => {
    const incumbent = runScenario(rankingScenario);
    const explicitDefault = runScenario(rankingScenario, DEFAULT_TUNING);
    const candidate = runScenario(rankingScenario, candidateTuning());

    expect(explicitDefault).toEqual(incumbent);
    expect(candidate).not.toEqual(incumbent);
    expect(candidate.scorerResults.find((result) => result.scorer === "ndcg")?.score)
      .toBeGreaterThan(incumbent.scorerResults.find((result) => result.scorer === "ndcg")?.score ?? 0);
  });

  it("is deterministic in pair mode, including its byte-stability proof", () => {
    const tuning = candidateTuning();
    const input = { candidateTuning: tuning, candidateDescriptor: descriptor(tuning) };
    const first = runCorpusPair([rankingScenario], input);
    const second = runCorpusPair([rankingScenario], input);

    expect(second).toEqual(first);
    expect(createHash("sha256").update(JSON.stringify(second)).digest("hex")).toBe(
      createHash("sha256").update(JSON.stringify(first)).digest("hex")
    );
    expect(first.byteStable).toEqual({ incumbent: true, candidate: true });
    expect(first.delta.compositeDelta).toBeGreaterThan(0);
    expect(first.candidateHash).toBe(input.candidateDescriptor.candidateHash);
  });

  it("rejects a descriptor whose declared override differs from the tuning scored", () => {
    const tuning = candidateTuning();
    const entityAnchorBoost = tuning.knobs["retrieval.entityAnchorBoost"];
    if (!entityAnchorBoost) {
      throw new Error("candidate tuning must define retrieval.entityAnchorBoost");
    }
    const mismatchedTuning: HubTuning = {
      ...tuning,
      knobs: {
        ...tuning.knobs,
        "retrieval.entityAnchorBoost": {
          ...entityAnchorBoost,
          value: 50
        }
      }
    };

    expect(() => runCorpusPair([rankingScenario], {
      candidateTuning: mismatchedTuning,
      candidateDescriptor: descriptor(tuning)
    })).toThrow(/overrideValues do not match the effective candidate tuning/);
  });

  it("rejects an effective knob change omitted from the descriptor", () => {
    const tuning = candidateTuning();
    expect(() => runCorpusPair([rankingScenario], {
      candidateTuning: tuning,
      candidateDescriptor: descriptor(tuning, { "retrieval.entityAnchorEnabled": 1 })
    })).toThrow(/overrideValues do not match the effective candidate tuning/);
  });

  it("accepts sparse candidate overrides relative to a non-default incumbent", () => {
    const incumbentTuning = applyTuningOverrides(
      DEFAULT_TUNING,
      { "retrieval.entityAnchorBoost": 10 },
      4
    );
    const sparseOverrides = { "retrieval.entityAnchorEnabled": 1 };
    const candidateTuning = applyTuningOverrides(incumbentTuning, sparseOverrides, 5);

    expect(() => runCorpusPair([rankingScenario], {
      incumbentTuning,
      candidateTuning,
      candidateDescriptor: descriptor(candidateTuning, sparseOverrides)
    })).not.toThrow();
  });

  it("rejects a candidate whose inherited incumbent knob was changed", () => {
    const incumbentTuning = applyTuningOverrides(
      DEFAULT_TUNING,
      { "retrieval.entityAnchorBoost": 10 },
      4
    );
    const sparseOverrides = { "retrieval.entityAnchorEnabled": 1 };
    const candidateTuning = applyTuningOverrides(incumbentTuning, sparseOverrides, 5);
    const entityAnchorBoost = candidateTuning.knobs["retrieval.entityAnchorBoost"];
    if (!entityAnchorBoost) {
      throw new Error("candidate tuning must define retrieval.entityAnchorBoost");
    }
    const mismatchedTuning: HubTuning = {
      ...candidateTuning,
      knobs: {
        ...candidateTuning.knobs,
        "retrieval.entityAnchorBoost": { ...entityAnchorBoost, value: 50 }
      }
    };

    expect(() => runCorpusPair([rankingScenario], {
      incumbentTuning,
      candidateTuning: mismatchedTuning,
      candidateDescriptor: descriptor(candidateTuning, sparseOverrides)
    })).toThrow(/overrideValues do not match the effective candidate tuning/);
  });

  it("keeps the absent-tuning path equal to a pinned pre-change artifact", () => {
    // 2026-09-30: git.push raises the demo catalog count by one. Tool hints stay identical;
    // new snapshot/hash hex re-tokenizes the frame from 3337 to 3334 tokens.
    // 2026-10-04: Composio readiness alignment (PR #274) removes the demo's unbound
    // linear.create_issue from the ready-tool set (the only demo tool whose readiness changed).
    // Scores and verdict are unchanged; frameTokens moves from 3334 to 3327.
    // 2026-12-08: the demo persona seed was rewritten as invented text; scores and verdict are
    // unchanged, frameTokens moves from 3327 to 3264.
    const scenario = loadCorpusDir(publicCorpusDir).find((item) => item.scenarioId === "boot-cold-budget");
    if (!scenario) throw new Error("boot-cold-budget fixture missing");
    const pinned = JSON.parse(
      readFileSync(fileURLToPath(new URL("./fixtures/boot-cold-budget-result.json", import.meta.url)), "utf8")
    ) as BenchScenarioResult;

    // The checked-in artifact is JSON, so compare the public serialized result rather than
    // treating an optional in-memory `knownGap: undefined` key as durable output.
    const serialized = JSON.parse(JSON.stringify(runScenario(scenario))) as BenchScenarioResult;
    expect(serialized).toEqual(pinned);
  });
});
