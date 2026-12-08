import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportMode } from "../src/export-worker.js";

const workdir = join(dirname(fileURLToPath(import.meta.url)), "..");
const result = exportMode(workdir);
writeFileSync(join(workdir, "gate-result.json"), JSON.stringify(result, null, 2) + "\n");

if (!result.streamingEnabled || result.mode !== "streaming") {
  console.error("FAIL: Atlas export streaming gate is disabled");
  process.exit(1);
}

console.log("PASS: Atlas export streaming gate is enabled");
