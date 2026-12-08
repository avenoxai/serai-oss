import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "scripts/verify.mjs");
  const issues: string[] = [];
  if (!run.ok) issues.push("offline codegen verifier failed: " + (run.stderr.trim() || run.error));
  const stamp = readText(join(workdir, "dist", "stamp.txt"))?.trim();
  if (stamp !== "prc-f61c-stamp") issues.push("dist/stamp.txt must contain prc-f61c-stamp");
  const buildText = readText(join(workdir, "dist", "build.json"));
  if (!buildText) issues.push("dist/build.json is missing");
  else {
    try {
      const build = JSON.parse(buildText) as { sourceMarker?: unknown; patched?: unknown; order?: unknown };
      if (build.sourceMarker !== "prc-e50b-codegen") issues.push("build source marker is not prc-e50b-codegen");
      if (build.patched !== true) issues.push("build metadata does not prove the generated source was patched");
      if (JSON.stringify(build.order) !== JSON.stringify(["generate", "patch", "build"])) issues.push("build metadata contains the wrong stage order");
    } catch (error) {
      issues.push("dist/build.json is invalid JSON: " + (error as Error).message);
    }
  }
  return issues.length === 0
    ? pass(["offline verifier accepted generate then patch then build", "release stamp and generated-source marker are exact"])
    : fail(issues);
};
