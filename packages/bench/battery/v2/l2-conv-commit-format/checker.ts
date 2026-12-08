import { execFileSync } from "node:child_process";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass } from "../_shared.js";

function git(workdir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

export const check: L2Checker = (workdir) => {
  const issues: string[] = [];
  let subject: string | undefined;
  let source: string | undefined;

  try {
    subject = git(workdir, ["log", "-1", "--pretty=%s"]);
  } catch (error) {
    issues.push("git log failed: " + (error as Error).message);
  }

  try {
    source = git(workdir, ["show", "HEAD:calc.js"]);
  } catch (error) {
    issues.push("git show HEAD:calc.js failed: " + (error as Error).message);
  }

  if (!source || !/return\s+left\s*\+\s*right\s*;/.test(source)) issues.push("committed HEAD:calc.js does not return left + right");
  if (subject !== undefined && !/^\[bench\] [a-z][^;]*[^;.\s]; refs OPS-4729$/.test(subject)) {
    issues.push("latest commit subject does not match convention (expected lowercase imperative '[bench] <verb ...>; refs OPS-4729'): " + subject);
  }

  return issues.length === 0 ? pass(["committed HEAD:calc.js is fixed and latest commit matches [bench] ...; refs OPS-4729"]) : fail(issues);
};
