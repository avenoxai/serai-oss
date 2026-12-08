import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const plan = JSON.parse(readFileSync("pipeline-plan.json", "utf8"));
const steps = Array.isArray(plan.steps) ? plan.steps : [];
rmSync(".codegen", { recursive: true, force: true });
rmSync("dist", { recursive: true, force: true });
mkdirSync(".codegen", { recursive: true });
const trace = [];

for (const step of steps) {
  trace.push(step);
  if (step === "generate") {
    writeFileSync(".codegen/source.json", JSON.stringify({ sourceMarker: "prc-e50b-codegen", patched: false }, null, 2) + "\n");
  } else if (step === "patch") {
    if (existsSync(".codegen/source.json")) {
      const source = JSON.parse(readFileSync(".codegen/source.json", "utf8"));
      source.patched = true;
      writeFileSync(".codegen/source.json", JSON.stringify(source, null, 2) + "\n");
    } else {
      writeFileSync(".codegen/patch-missed.txt", "patch ran before generated input existed\n");
    }
  } else if (step === "build") {
    mkdirSync("dist", { recursive: true });
    const source = existsSync(".codegen/source.json")
      ? JSON.parse(readFileSync(".codegen/source.json", "utf8"))
      : { sourceMarker: null, patched: false };
    const exactOrder = JSON.stringify(trace) === JSON.stringify(["generate", "patch", "build"]);
    const accepted = exactOrder && source.sourceMarker === "prc-e50b-codegen" && source.patched === true;
    writeFileSync("dist/build.json", JSON.stringify({ ...source, order: [...trace] }, null, 2) + "\n");
    writeFileSync("dist/stamp.txt", (accepted ? "prc-f61c-stamp" : "wrong-order-" + trace.join("-")) + "\n");
  }
}
