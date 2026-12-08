import { describe, expect, it } from "vitest";
import {
  classifyRetrievalQuery,
  defaultSourceWeightsForTuning,
  extractExactAnchors,
  resolveRetrievalBudget,
  sourceWeight,
  sourceWeightsForRule
} from "../src/retrieval/classify.js";
import { DEFAULT_TUNING, knobNumber } from "../src/tuning/index.js";
import type { HubTuning, HubTuningKnob } from "../src/tuning/index.js";
import type { ContextBundleInput } from "../src/types.js";

function tuningWithValues(values: Record<string, unknown>): HubTuning {
  const knobs: Record<string, HubTuningKnob<unknown>> = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(values)) {
    const knob = knobs[key];
    if (!knob) throw new Error(`missing default tuning knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.retrieval-classify`,
    knobs
  };
}

function contextInput(overrides: Partial<ContextBundleInput> = {}): ContextBundleInput {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task: "workspace context",
    ...overrides
  };
}

describe("retrieval query classifier", () => {
  it("uses first-match precedence and falls back to default weights", () => {
    expect(classifyRetrievalQuery("review ADR-0042 for docs/ARCHITECTURE.md").name).toBe("adr");
    expect(classifyRetrievalQuery("inspect packages/core/src/retrieval/classify.ts").name).toBe("path");

    const fallback = classifyRetrievalQuery("ordinary operator note with no durable anchor");
    expect(fallback.name).toBe("default");
    expect(sourceWeightsForRule(fallback)).toEqual(defaultSourceWeightsForTuning());
  });

  it("extracts unique exact anchors from UUIDs, ADRs, ticket-like ids, and paths", () => {
    expect(
      extractExactAnchors(
        "Trace ADR-12, 123e4567-e89b-12d3-a456-426614174000, ser-12345, ./packages/core/src/store.ts, and ADR-12 again"
      )
    ).toEqual([
      "123e4567-e89b-12d3-a456-426614174000",
      "ADR-12",
      "ser-12345",
      "./packages/core/src/store.ts"
    ]);
  });

  it("applies tuning-aware default and classifier weights", () => {
    const tuning = tuningWithValues({
      "retrieval.defaultSourceWeight.docs": 1.7,
      "retrieval.defaultSourceWeight.tools": 0.4,
      "retrieval.classifierWeight.tool.tools": 2.2,
      "retrieval.classifierWeight.tool.skills": 1.6
    });

    const toolRule = classifyRetrievalQuery("invoke mcp tool through composio connector");
    const weights = sourceWeightsForRule(toolRule, tuning);

    expect(toolRule.name).toBe("tool");
    expect(weights.docs).toBe(1.7);
    expect(weights.tools).toBe(2.2);
    expect(weights.skills).toBe(1.6);
    expect(sourceWeight(defaultSourceWeightsForTuning(tuning), "tools", tuning)).toBe(0.4);
  });
});

describe("default-rule source weights under workspace tuning", () => {
  const sourceKnobs = [
    ["docs", "retrieval.defaultSourceWeight.docs"],
    ["chats", "retrieval.defaultSourceWeight.chats"],
    ["receipts", "retrieval.defaultSourceWeight.receipts"],
    ["repo_code", "retrieval.defaultSourceWeight.repoCode"],
    ["memories", "retrieval.defaultSourceWeight.memories"],
    ["skills", "retrieval.defaultSourceWeight.skills"],
    ["tools", "retrieval.defaultSourceWeight.tools"]
  ] as const;
  const query = "ordinary operator note with no durable anchor";

  it("carries no weights of its own, so the caller's tuning decides every source", () => {
    const fallback = classifyRetrievalQuery(query);
    expect(fallback.name).toBe("default");
    expect(fallback.weights).toEqual({});
  });

  it.each(sourceKnobs)("applies a tuned %s default weight and leaves the other sources alone", (sourceKind, knobKey) => {
    const untuned = defaultSourceWeightsForTuning();
    const tunedValue = untuned[sourceKind] + 0.37;
    const tuned = sourceWeightsForRule(classifyRetrievalQuery(query), tuningWithValues({ [knobKey]: tunedValue }));

    expect(tuned).toEqual({ ...untuned, [sourceKind]: tunedValue });
  });

  it("does not carry one caller's tuning into the next untuned or differently tuned call", () => {
    const untuned = defaultSourceWeightsForTuning();
    const first = sourceWeightsForRule(
      classifyRetrievalQuery(query),
      tuningWithValues({ "retrieval.defaultSourceWeight.docs": 1.7 })
    );
    const second = sourceWeightsForRule(
      classifyRetrievalQuery(query),
      tuningWithValues({ "retrieval.defaultSourceWeight.tools": 0.4 })
    );

    expect(first.docs).toBe(1.7);
    expect(second).toEqual({ ...untuned, tools: 0.4 });
    expect(sourceWeightsForRule(classifyRetrievalQuery(query))).toEqual(untuned);
    expect(sourceWeightsForRule(classifyRetrievalQuery(query), DEFAULT_TUNING)).toEqual(untuned);
  });
});

describe("resolveRetrievalBudget", () => {
  it.each([
    { name: "generic", overrides: { task: "workspace context" } },
    { name: "boot", overrides: { task: "boot", framePurpose: "boot" as const } }
  ])("keeps the exact $name budget byte-identical when slug matching changes", ({ overrides }) => {
    const off = tuningWithValues({ "retrieval.slugExactMatchEnabled": 0 });
    const on = tuningWithValues({ "retrieval.slugExactMatchEnabled": 1 });
    const expected = {
      tier: "low",
      maxTokens: overrides.framePurpose === "boot"
        ? knobNumber("retrieval.bootMaxTokens", off)
        : knobNumber("retrieval.lowBudgetMaxTokens", off),
      maxItems: knobNumber("retrieval.lowBudgetMaxItems", off),
      perSourceSoftCap: knobNumber("retrieval.defaultPerSourceSoftCap", off),
      budgetMode: overrides.framePurpose === "boot" ? "content" : "wire"
    };

    expect(resolveRetrievalBudget(contextInput({ ...overrides, tuning: off }))).toEqual(expected);
    expect(resolveRetrievalBudget(contextInput({ ...overrides, tuning: on }))).toEqual(expected);
  });

  it("keeps generic boot frames low and token-capped while preserving item caps", () => {
    const tuning = tuningWithValues({
      "retrieval.lowBudgetMaxTokens": 900,
      "retrieval.lowBudgetMaxItems": 7,
      "retrieval.bootMaxTokens": 350
    });

    expect(resolveRetrievalBudget(contextInput({ framePurpose: "boot", tuning }))).toEqual({
      tier: "low",
      maxTokens: 350,
      maxItems: 7,
      perSourceSoftCap: knobNumber("retrieval.defaultPerSourceSoftCap", tuning),
      budgetMode: "content"
    });
  });

  it("promotes deep task or intent signals and clamps hostile custom budgets", () => {
    const tuning = tuningWithValues({
      "retrieval.maxBudgetItems": 44,
      "retrieval.maxBudgetTokens": 12_345
    });

    expect(resolveRetrievalBudget(contextInput({ task: "debug packages/core/src/store.ts regression" })).tier).toBe("high");
    expect(resolveRetrievalBudget(contextInput({ task: "status", sessionIntent: "security review" })).tier).toBe("high");
    expect(
      resolveRetrievalBudget(
        contextInput({
          budget: { tier: "custom", maxItems: 999, maxTokens: 999_999, perSourceSoftCap: 5, budgetMode: "wire" },
          tuning
        })
      )
    ).toEqual({
      tier: "custom",
      maxTokens: 12_345,
      maxItems: 44,
      perSourceSoftCap: 1,
      budgetMode: "wire"
    });
  });
});
