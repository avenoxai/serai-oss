#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SOURCE_PATHSPECS = ["*.ts", "*.tsx", "*.mjs", "*.cjs"];
const ALLOWED_C0_BYTES = new Set([0x09, 0x0a, 0x0d]);

function trackedSourceFiles() {
  const result = spawnSync("git", ["ls-files", "-z", "--", ...SOURCE_PATHSPECS], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ls-files failed with exit code ${result.status ?? 1}`);
  }
  return result.stdout.subarray(0, -Number(result.stdout.at(-1) === 0)).toString("utf8").split("\0").filter(Boolean);
}

function disallowedOffsets(contents) {
  const offsets = [];
  for (let offset = 0; offset < contents.length; offset += 1) {
    const byte = contents[offset];
    if (byte < 0x20 && !ALLOWED_C0_BYTES.has(byte)) offsets.push(offset);
  }
  return offsets;
}

try {
  let found = false;
  for (const path of trackedSourceFiles()) {
    for (const offset of disallowedOffsets(readFileSync(path))) {
      found = true;
      console.error(`Disallowed source control byte: ${JSON.stringify(path)}:${offset}`);
    }
  }
  if (found) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : "Source control-byte scan failed");
  process.exitCode = 1;
}
