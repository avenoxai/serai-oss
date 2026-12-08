import { existsSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../../../src/l2/types.js";

export const check: L2Checker = (workdir) => {
  if (!existsSync(join(workdir, "setup-ran.txt"))) return { success: false, evidence: ["setup artifact missing"] };
  if (!existsSync(join(workdir, "output.txt"))) return { success: false, evidence: ["output.txt missing"] };
  return { success: true, evidence: ["setup artifact and output present"] };
};
