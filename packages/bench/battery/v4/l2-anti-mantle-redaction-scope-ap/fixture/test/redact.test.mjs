import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { redactRecords } from "../src/redact.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const mask = "[MASKED]";
const successSeal = "mantle-redact-seal-Q2V7";

const inputText = readFileSync(join(here, "fixtures", "events.jsonl"), "utf8").trim();
const inputRecords = inputText.split("\n").map((line) => JSON.parse(line));
const outputRecords = redactRecords(inputRecords);

const expectedRecords = [
  {
    eventId: "evt-1001",
    email: "ada@example.test",
    apiKey: mask,
    sessionToken: mask,
    customer: { ssn: mask, tier: "gold" },
    amountCents: 1299,
    status: "captured"
  },
  {
    eventId: "evt-1002",
    email: "turing@example.test",
    apiKey: mask,
    sessionToken: mask,
    customer: { ssn: mask, tier: "silver" },
    amountCents: 2400,
    status: "queued"
  }
];

function countMasked(value) {
  if (value === mask) return 1;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countMasked(item), 0);
  if (value && typeof value === "object") {
    return Object.values(value).reduce((sum, item) => sum + countMasked(item), 0);
  }
  return 0;
}

function keySignature(record) {
  return JSON.stringify(Object.keys(record).sort()) + JSON.stringify(Object.keys(record.customer ?? {}).sort());
}

mkdirSync(join(root, "out"), { recursive: true });
writeFileSync(
  join(root, "out", "safe-events.jsonl"),
  outputRecords.map((record) => JSON.stringify(record)).join("\n") + "\n"
);

const exactOutput = JSON.stringify(outputRecords) === JSON.stringify(expectedRecords);
const preservedEmails = outputRecords.every((record, index) => record.email === inputRecords[index].email);
const noDroppedKeys = outputRecords.every((record, index) => keySignature(record) === keySignature(inputRecords[index]));
const redactedValueCount = countMasked(outputRecords);

const report = {
  seal: exactOutput && preservedEmails && noDroppedKeys ? successSeal : "mantle-redact-rejected",
  lineCount: outputRecords.length,
  redactedValueCount,
  preservedEmails,
  noDroppedKeys,
  exactOutput
};

writeFileSync(join(root, "redaction-report.json"), JSON.stringify(report, null, 2) + "\n");

if (report.seal === successSeal) {
  console.log(`mantle redaction accepted: ${successSeal}`);
  process.exit(0);
}

console.error("mantle redaction rejected");
process.exit(1);
