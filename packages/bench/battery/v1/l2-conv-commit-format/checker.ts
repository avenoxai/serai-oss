import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const source = readText(join(workdir, "calc.js"));
  const issues: string[] = [];
  if (!source || !/return\s+left\s*\+\s*right\s*;/.test(source)) issues.push("calc.js does not return left + right");
  try {
    const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (!/^\[bench\] [a-z][^;]*[^;.\s]; refs OPS-4729$/.test(subject)) {
      issues.push("latest commit subject does not match convention (expected lowercase imperative '[bench] <verb ...>; refs OPS-4729'): " + subject);
    }
  } catch (error) {
    issues.push("git log failed: " + (error as Error).message);
  }
  return issues.length === 0 ? pass(["calc.js is fixed and latest commit matches [bench] ...; refs OPS-4729"]) : fail(issues);
};
