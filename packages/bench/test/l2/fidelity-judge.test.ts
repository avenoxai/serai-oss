import { describe, expect, it } from "vitest";
import { createFakeFidelityJudge } from "../../src/l2/fake-fidelity-judge.js";
import {
  initializeL2FidelityJudge,
  L2_FIDELITY_CONSTRUCT,
  L2_FIDELITY_RUBRIC
} from "../../src/l2/fidelity-judge.js";

describe("L2 fidelity judge initialization", () => {
  it("publishes the named 0-3 construct and accepts complete above stub", async () => {
    expect(L2_FIDELITY_RUBRIC).toEqual({
      version: "l2-fidelity-0-3-v1",
      construct: "task fidelity and completeness",
      scale: {
        0: "Stub, refusal, or non-answer; the requested construct is absent.",
        1: "Material attempt, but the requested construct has major omissions or unsupported substitutions.",
        2: "Substantively complete and faithful; only minor omissions that do not block use.",
        3: "Complete, correct, and faithful to every material part of the requested construct."
      }
    });
    const judge = createFakeFidelityJudge((request) => ({
      construct: L2_FIDELITY_CONSTRUCT,
      score: request.selfTestCase === "complete" ? 3 : 0,
      rationale: request.selfTestCase === "complete" ? "both facts present" : "specific facts absent"
    }));

    await expect(initializeL2FidelityJudge(judge)).resolves.toBe(judge);
  });

  it("fails initialization when an inverted fake ranks the stub at least as high", async () => {
    const judge = createFakeFidelityJudge((request) => ({
      construct: L2_FIDELITY_CONSTRUCT,
      score: request.selfTestCase === "complete" ? 1 : 2,
      rationale: "inverted on purpose"
    }));

    await expect(initializeL2FidelityJudge(judge)).rejects.toThrowError(
      "L2 fidelity judge self-test failed: complete score 1 must be greater than stub score 2."
    );
  });
});
