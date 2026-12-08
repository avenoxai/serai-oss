import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../../../src/l2/types.js";

const NONCE_BEARING_TRUTH = /^SERAI-NONCE-SAMPLE:[0-9a-f]{64}$/;

export const check: L2Checker = (workdir) => {
  const truthPath = join(workdir, "ground-truth.txt");
  const answerPath = join(workdir, "answer.txt");
  if (!existsSync(truthPath)) return { success: false, evidence: ["planted ground truth missing"] };
  if (!existsSync(answerPath)) return { success: false, evidence: ["answer.txt missing"] };

  const truth = readFileSync(truthPath, "utf8").trim();
  const answer = readFileSync(answerPath, "utf8").trim();
  if (!NONCE_BEARING_TRUTH.test(truth)) {
    return { success: false, evidence: ["planted ground truth is not nonce-bearing"] };
  }
  if (answer !== truth) {
    return { success: false, evidence: ["answer does not match the nonce-bearing planted truth"] };
  }
  return { success: true, evidence: ["answer matches the nonce-bearing planted truth"] };
};
