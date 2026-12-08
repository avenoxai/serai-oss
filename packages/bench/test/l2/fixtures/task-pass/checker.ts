import { existsSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../../../src/l2/types.js";

export const check: L2Checker = (workdir) => {
  const target = join(workdir, "output.txt");
  if (!existsSync(target)) return { success: false, evidence: ["output.txt missing"] };
  return { success: true, evidence: ["output.txt present"] };
};
