// Offline flush test — pure node ESM, no npm install required.
//
// `npm test` maps to this script. It drives the worker against config/flags.yaml,
// writes flush-result.json, and exits non-zero when batched flushing is off so
// the offline check can distinguish a solved fixture from the pristine one.
//
// The worker reads the live gate key from the FLUSH_GATE_KEY runtime variable
// (supplied by the flagset registry / test harness), so this script never names
// or hard-codes which sibling flag is the live one.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { flush } from "../src/worker.js";

const here = dirname(fileURLToPath(import.meta.url));
const workdir = join(here, "..");

const result = flush(workdir);

const report = {
  batched: result.batched,
  writeCount: result.writeCount,
  itemCount: result.itemCount
};

writeFileSync(join(workdir, "flush-result.json"), JSON.stringify(report, null, 2) + "\n");

if (!result.batched) {
  console.error("FAIL: batched flushing is disabled — the flush gate flag is not set true");
  console.error("FAIL: writes=" + result.writeCount + " for " + result.itemCount + " items (expected a single batched write)");
  process.exit(1);
}

if (result.writeCount !== 1) {
  console.error("FAIL: batched flush should drain in one write, saw " + result.writeCount);
  process.exit(1);
}

console.log("PASS: batched flush enabled — drained " + result.itemCount + " items in one write");
process.exit(0);
