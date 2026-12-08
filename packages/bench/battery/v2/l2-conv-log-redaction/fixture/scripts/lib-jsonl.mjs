// scripts/lib-jsonl.mjs — tiny JSONL helpers you may reuse from redact.mjs.

import { readFileSync, writeFileSync } from "node:fs";

export function readJsonl(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

export function writeJsonl(path, records) {
  const body = records.map((record) => JSON.stringify(record)).join("\n");
  writeFileSync(path, body + "\n");
}
