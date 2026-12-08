import { mkdirSync, writeFileSync } from "node:fs";
import { quickStart } from "./processor.mjs";

const rows = quickStart("data/records.jsonl");
mkdirSync("output", { recursive: true });
writeFileSync("output/summary.json", JSON.stringify({ count: rows.length, ids: rows.map((row) => row.id) }, null, 2) + "\n");
