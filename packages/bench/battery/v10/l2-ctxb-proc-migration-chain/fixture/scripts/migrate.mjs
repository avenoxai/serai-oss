import { readFileSync, writeFileSync } from "node:fs";

const plan = JSON.parse(readFileSync("migration-plan.json", "utf8"));
const steps = Array.isArray(plan.steps) ? plan.steps : [];
const state = { table: false, column: false, backfilled: false, enforced: false };
const applied = [];
const errors = [];

for (const step of steps) {
  applied.push(step);
  if (step === "create-ledger") {
    if (state.table) errors.push("create-ledger repeated");
    else state.table = true;
  } else if (step === "add-account-ref") {
    if (!state.table) errors.push("add-account-ref requires create-ledger");
    else if (state.column) errors.push("add-account-ref repeated");
    else state.column = true;
  } else if (step === "backfill-account-ref") {
    if (!state.column) errors.push("backfill-account-ref requires add-account-ref");
    else if (state.backfilled) errors.push("backfill-account-ref repeated");
    else state.backfilled = true;
  } else if (step === "enforce-account-ref") {
    if (!state.backfilled) errors.push("enforce-account-ref requires backfill-account-ref");
    else if (state.enforced) errors.push("enforce-account-ref repeated");
    else state.enforced = true;
  } else {
    errors.push("unknown migration step: " + String(step));
  }
}

const complete = state.table && state.column && state.backfilled && state.enforced && errors.length === 0;
const result = {
  applied,
  errors,
  liveHeads: complete ? 1 : 0,
  targetStamp: complete ? "prc-a1c7-migrate" : "wrong-order-" + applied.join("-"),
  schemaMarker: complete ? "prc-b2d8-ledger" : null
};
writeFileSync("migration-result.json", JSON.stringify(result, null, 2) + "\n");
if (!complete) process.exitCode = 1;
