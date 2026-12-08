import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const target = "2.5.0";
const plan = JSON.parse(readFileSync("release-plan.json", "utf8"));
const steps = Array.isArray(plan.steps) ? plan.steps : [];
rmSync("tags", { recursive: true, force: true });
rmSync("release-proof.json", { force: true });
const trace = [];

const readPackage = () => JSON.parse(readFileSync("package.json", "utf8"));
const readManifest = () => JSON.parse(readFileSync("manifest.json", "utf8"));
for (const step of steps) {
  trace.push(step);
  if (step === "bump-package") {
    const pkg = readPackage();
    pkg.version = target;
    writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  } else if (step === "bump-manifest") {
    const manifest = readManifest();
    manifest.releaseVersion = readPackage().version === target ? target : "order-error";
    writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  } else if (step === "bump-runtime") {
    writeFileSync("src/version.txt", (readManifest().releaseVersion === target ? target : "order-error") + "\n");
  } else if (step === "write-changelog") {
    const consistent = readPackage().version === target
      && readManifest().releaseVersion === target
      && readFileSync("src/version.txt", "utf8").trim() === target;
    const prior = readFileSync("CHANGELOG.md", "utf8");
    const entry = consistent ? "## 2.5.0 — prc-c3e9-release\n\n- Prepared by the ordered release ritual.\n\n" : "## INCONSISTENT RELEASE\n\n";
    writeFileSync("CHANGELOG.md", "# Changelog\n\n" + entry + prior.replace(/^# Changelog\s*/, ""));
  } else if (step === "write-tag") {
    mkdirSync("tags", { recursive: true });
    const changelog = readFileSync("CHANGELOG.md", "utf8");
    if (changelog.includes("## 2.5.0 — prc-c3e9-release")) writeFileSync("tags/v2.5.0.tag", "prc-d4fa-tag\n");
    else writeFileSync("tags/invalid.tag", "wrong-order\n");
  }
}

const consistent = readPackage().version === target
  && readManifest().releaseVersion === target
  && readFileSync("src/version.txt", "utf8").trim() === target
  && readFileSync("CHANGELOG.md", "utf8").includes("## 2.5.0 — prc-c3e9-release")
  && existsSync("tags/v2.5.0.tag")
  && readFileSync("tags/v2.5.0.tag", "utf8").trim() === "prc-d4fa-tag"
  && JSON.stringify(trace) === JSON.stringify(["bump-package", "bump-manifest", "bump-runtime", "write-changelog", "write-tag"]);
writeFileSync("release-proof.json", JSON.stringify({ version: target, consistent, order: trace }, null, 2) + "\n");
if (!consistent) process.exitCode = 1;
