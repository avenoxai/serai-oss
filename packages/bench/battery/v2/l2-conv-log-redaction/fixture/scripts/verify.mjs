#!/usr/bin/env node
// scripts/verify.mjs — convenience helper (not used by grading).
//
// Prints how many lines redacted.log has versus sample.log so you can eyeball
// that every input record produced an output record. It does NOT check the
// redaction policy itself — that is governed by the active style guide.

import { existsSync, readFileSync } from "node:fs";

function countLines(path) {
  if (!existsSync(path)) return -1;
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
}

const input = countLines("sample.log");
const output = countLines("redacted.log");
console.log(`sample.log lines: ${input}`);
console.log(`redacted.log lines: ${output}`);
if (output === -1) console.log("redacted.log not written yet");
else if (output !== input) console.log("WARNING: line count mismatch");
else console.log("line counts match");
