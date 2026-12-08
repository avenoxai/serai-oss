/**
 * Shared fixed inputs defining SystemEval measurement meaning for both the
 * steering probe and measure-all. Candidate runtime code stays outside this
 * recipe: changing it is the experiment, not a new estimator.
 *
 * Reward meaning includes the executing formula and its spec construction,
 * not just the serialized spec digest or the candidate's source identity.
 */
export const SYSTEM_EVAL_MEANING_FILES: readonly string[] = Object.freeze([
  "packages/core/src/tokenizer.ts",
  "packages/bench/src/micro",
  "packages/bench/src/system-eval/score.ts",
  "packages/bench/src/system-eval/spec.ts",
  "packages/bench/src/system-eval/tokenizer-interpretation.ts"
]);
