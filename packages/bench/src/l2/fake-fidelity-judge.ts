import {
  L2_DEFAULT_FIDELITY_JUDGE_CONFIG,
  L2_FIDELITY_CONSTRUCT,
  type L2FidelityJudge,
  type L2FidelityJudgeRequest,
  type L2FidelityJudgeResult
} from "./fidelity-judge.js";

export type L2FakeFidelityJudgeBehavior =
  | L2FidelityJudgeResult
  | Error
  | ((request: L2FidelityJudgeRequest, callIndex: number) => L2FidelityJudgeResult | Error);

/** Fake-only scorer seam matching createFakeAdapter's behavior/call-index pattern. */
export function createFakeFidelityJudge(
  behavior: L2FakeFidelityJudgeBehavior
): L2FidelityJudge {
  let callIndex = 0;
  return {
    id: "fake-claude-opus-fidelity",
    ...L2_DEFAULT_FIDELITY_JUDGE_CONFIG,
    async score(request) {
      const current = callIndex++;
      const resolved = typeof behavior === "function" ? behavior(request, current) : behavior;
      if (resolved instanceof Error) throw resolved;
      return {
        construct: resolved.construct ?? L2_FIDELITY_CONSTRUCT,
        score: resolved.score,
        rationale: resolved.rationale
      };
    }
  };
}
