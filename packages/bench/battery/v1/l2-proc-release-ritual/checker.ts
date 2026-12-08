import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const issues: string[] = [];
  const pkg = JSON.parse(readText(join(workdir, "package.json")) ?? "{}") as { version?: string };
  const manifest = JSON.parse(readText(join(workdir, "manifest.json")) ?? "{}") as { version?: string };
  const version = readText(join(workdir, "src", "version.txt"))?.trim();
  const changelog = readText(join(workdir, "CHANGELOG.md")) ?? "";
  const tag = readText(join(workdir, ".release", "tag.txt"))?.trim();
  if (pkg.version !== "2.4.6") issues.push("package.json version is not 2.4.6");
  if (manifest.version !== "2.4.6") issues.push("manifest.json version is not 2.4.6");
  if (version !== "aurora-2.4.6") issues.push("src/version.txt is not aurora-2.4.6");
  if (!/## aurora-2\.4\.6 - REL-ORBIT-46/.test(changelog)) issues.push("CHANGELOG.md lacks aurora-2.4.6 ticket heading");
  if (tag !== "aurora-2.4.6") issues.push(".release/tag.txt is not aurora-2.4.6");
  return issues.length === 0 ? pass(["release artifacts match aurora-2.4.6 and REL-ORBIT-46"]) : fail(issues);
};
