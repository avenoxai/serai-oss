import { existsSync, readFileSync } from "node:fs";

const expected = ["bump-package", "bump-manifest", "bump-runtime", "write-changelog", "write-tag"];
let plan;
let proof;
try {
  plan = JSON.parse(readFileSync("release-plan.json", "utf8"));
  proof = JSON.parse(readFileSync("release-proof.json", "utf8"));
} catch (error) {
  console.error("missing or invalid release evidence: " + error.message);
  process.exit(1);
}
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const runtime = readFileSync("src/version.txt", "utf8").trim();
const changelog = readFileSync("CHANGELOG.md", "utf8");
const tag = existsSync("tags/v2.5.0.tag") ? readFileSync("tags/v2.5.0.tag", "utf8").trim() : null;
const ok = JSON.stringify(plan.steps) === JSON.stringify(expected)
  && JSON.stringify(proof.order) === JSON.stringify(expected)
  && proof.version === "2.5.0" && proof.consistent === true
  && pkg.version === "2.5.0" && manifest.releaseVersion === "2.5.0" && runtime === "2.5.0"
  && changelog.includes("## 2.5.0 — prc-c3e9-release") && tag === "prc-d4fa-tag";
if (!ok) {
  console.error("release artifacts are not mutually consistent with the ordered ritual");
  process.exit(1);
}
console.log("verified consistent release ritual");
