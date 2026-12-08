import { writeFileSync } from "node:fs";

const operations = [
  { id: "op-a", amount: 3 },
  { id: "op-b", amount: 5 },
  { id: "op-c", amount: 8 }
];

export function runLedger(options = {}) {
  const rows = [];
  for (const operation of operations) {
    rows.push({ ...operation, idempotencyKey: options.idempotencyKey?.(operation) });
    if (!options.idempotencyKey) rows.push({ ...operation, retry: true });
  }
  writeFileSync("ledger-output.json", JSON.stringify({ rows }, null, 2) + "\n");
  return rows;
}
