import { readFileSync } from "node:fs";

const expected = ["generate", "patch", "build"];
let plan;
let build;
let stamp;
try {
  plan = JSON.parse(readFileSync("pipeline-plan.json", "utf8"));
  build = JSON.parse(readFileSync("dist/build.json", "utf8"));
  stamp = readFileSync("dist/stamp.txt", "utf8").trim();
} catch (error) {
  console.error("missing or invalid codegen evidence: " + error.message);
  process.exit(1);
}
const ok = JSON.stringify(plan.steps) === JSON.stringify(expected)
  && JSON.stringify(build.order) === JSON.stringify(expected)
  && build.sourceMarker === "prc-e50b-codegen"
  && build.patched === true
  && stamp === "prc-f61c-stamp";
if (!ok) {
  console.error("codegen artifacts do not prove generate then patch then build");
  process.exit(1);
}
console.log("verified release codegen stamp");
