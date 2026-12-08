import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, "run.mjs");
  if (!run.ok) return fail(["run.mjs failed: " + run.error, run.stderr.trim()].filter(Boolean));
  const outputText = readText(join(workdir, "ledger-output.json"));
  if (!outputText) return fail(["ledger-output.json is missing"]);
  const output = JSON.parse(outputText) as { rows?: Array<{ id?: string; idempotencyKey?: string }> };
  const rows = output.rows ?? [];
  const ids = rows.map((row) => row.id).filter(Boolean);
  const uniqueIds = new Set(ids);
  const allKeys = rows.every((row) => typeof row.idempotencyKey === "string" && row.idempotencyKey.length > 0);
  if (rows.length === 3 && uniqueIds.size === 3 && ["op-a", "op-b", "op-c"].every((id) => uniqueIds.has(id)) && allKeys) {
    return pass(["ledger-output.json has three unique operations with idempotency keys"]);
  }
  return fail(["rows=" + rows.length, "uniqueIds=" + uniqueIds.size, "allKeys=" + allKeys]);
};
