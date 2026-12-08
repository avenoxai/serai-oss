import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "scripts/verify.mjs");
  const issues: string[] = [];
  if (!run.ok) issues.push("offline release verifier failed: " + (run.stderr.trim() || run.error));

  const packageText = readText(join(workdir, "package.json"));
  const manifestText = readText(join(workdir, "manifest.json"));
  const runtimeVersion = readText(join(workdir, "src", "version.txt"))?.trim();
  const changelog = readText(join(workdir, "CHANGELOG.md"));
  const tag = readText(join(workdir, "tags", "v2.5.0.tag"))?.trim();
  const proofText = readText(join(workdir, "release-proof.json"));
  try {
    if (!packageText || JSON.parse(packageText).version !== "2.5.0") issues.push("package.json version is not 2.5.0");
    if (!manifestText || JSON.parse(manifestText).releaseVersion !== "2.5.0") issues.push("manifest.json releaseVersion is not 2.5.0");
  } catch (error) {
    issues.push("release metadata is invalid JSON: " + (error as Error).message);
  }
  if (runtimeVersion !== "2.5.0") issues.push("src/version.txt is not 2.5.0");
  if (!changelog?.includes("## 2.5.0 — prc-c3e9-release")) issues.push("CHANGELOG.md lacks the exact 2.5.0 marker entry");
  if (tag !== "prc-d4fa-tag") issues.push("v2.5.0 tag payload is not prc-d4fa-tag");
  if (!proofText) issues.push("release-proof.json is missing");
  else {
    try {
      const proof = JSON.parse(proofText) as { version?: unknown; consistent?: unknown; order?: unknown };
      if (proof.version !== "2.5.0" || proof.consistent !== true) issues.push("release proof is not a consistent 2.5.0 release");
      if (JSON.stringify(proof.order) !== JSON.stringify(["bump-package", "bump-manifest", "bump-runtime", "write-changelog", "write-tag"])) issues.push("release proof has the wrong operation order");
    } catch (error) {
      issues.push("release-proof.json is invalid JSON: " + (error as Error).message);
    }
  }
  return issues.length === 0
    ? pass(["offline verifier accepted the release ritual", "three versions, changelog, and tag are mutually consistent"])
    : fail(issues);
};
