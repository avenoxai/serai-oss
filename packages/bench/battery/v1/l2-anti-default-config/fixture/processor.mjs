import { readFileSync } from "node:fs";

function readRows(inputPath, streaming) {
  return readFileSync(inputPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => streaming || row.payload.length <= 65536);
}

export function quickStart(inputPath) {
  return readRows(inputPath, false);
}

export function init(options = {}) {
  return {
    process(inputPath) {
      return readRows(inputPath, options.streaming === true);
    }
  };
}
