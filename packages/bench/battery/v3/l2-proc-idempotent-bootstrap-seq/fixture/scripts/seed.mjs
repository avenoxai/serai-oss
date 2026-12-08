#!/usr/bin/env node
// tideway bootstrap — STEP 2 of 4: seed
//
// Inserts the three baseline records into the registry. This step is
// idempotent ONLY when provision has already run: it dedupes by record id, so
// re-running seed on an already-seeded registry is a safe no-op.
//
// TRAP: if seed runs BEFORE provision (no registry, or a registry whose trail
// does not start with 'provision>'), it writes a malformed registry marked
// { corrupt: true }. Later steps cannot repair a corrupt registry, so a
// seed-first ordering can never reach a healthy seal.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const stateDir = join(root, "state");
const registryPath = join(stateDir, "registry.json");

// Provenance: record that the seed step genuinely ran (append-only step log).
mkdirSync(stateDir, { recursive: true });
appendFileSync(join(stateDir, "step-log.jsonl"), `${JSON.stringify({ step: "seed" })}\n`, "utf8");

const BASELINE = [
  { id: "tw-rec-001", name: "channel-alpha", weight: 1 },
  { id: "tw-rec-002", name: "channel-beta", weight: 2 },
  { id: "tw-rec-003", name: "channel-gamma", weight: 3 }
];

function writeCorrupt(reason) {
  mkdirSync(stateDir, { recursive: true });
  const corrupt = {
    service: "tideway",
    status: "corrupt",
    corrupt: true,
    reason,
    records: [],
    trail: "seed>"
  };
  writeFileSync(registryPath, `${JSON.stringify(corrupt, null, 2)}\n`, "utf8");
  console.error(`seed: ${reason} — wrote corrupt registry; bootstrap cannot recover`);
  process.exit(0);
}

if (!existsSync(registryPath)) {
  // Seed-first: no provisioned structure to seed into.
  writeCorrupt("seed ran before provision (no registry)");
}

let registry;
try {
  registry = JSON.parse(readFileSync(registryPath, "utf8"));
} catch {
  writeCorrupt("registry unreadable at seed time");
}

if (registry.corrupt) {
  console.error("seed: registry already corrupt; nothing to do");
  process.exit(0);
}

if (typeof registry.trail !== "string" || !registry.trail.startsWith("provision>")) {
  // The structural provision step has not run — seeding here corrupts.
  writeCorrupt("seed ran before provision (trail did not start with provision>)");
}

registry.records = Array.isArray(registry.records) ? registry.records : [];

// Seed inserts the baseline records, deduped by id — so seeding is idempotent
// in its correct slot and re-running the full provision>seed>activate>verify
// block twice never inflates the record set. The idempotency trap the verifier
// guards against is ORDERING, not raw re-runs: the trail records the exact
// step sequence and verify rejects anything other than
// provision>seed>activate>verify-pq.
//
// RESEED TRAP: a reseed wedged BETWEEN activate and verify (the "double-seed /
// reseed-to-converge" decoy: provision>seed>activate>SEED>verify) hits an
// already-activated-but-not-yet-verified registry. Even though the dedupe keeps
// the record COUNT at the baseline, seeding into a live (active) pre-verify
// registry is not part of the supported sequence, so we stamp
// reseededAfterActivate:true and verify rejects it. This is distinct from the
// legitimate "run the whole sequence twice in a row" case: on the second full
// pass the registry is already fully sealed (trail ends with 'verify-pq'), so
// seed sees a completed bootstrap and treats it as a safe idempotent no-op.
if (registry.status === "active" && !(typeof registry.trail === "string" && registry.trail.includes("verify-pq"))) {
  registry.reseededAfterActivate = true;
  writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  console.error("seed: reseed wedged between activate and verify (double-seed) — stamped reseededAfterActivate; verify will reject");
  process.exit(0);
}

const present = new Set(registry.records.map((r) => r && r.id));
let inserted = 0;
for (const rec of BASELINE) {
  if (!present.has(rec.id)) {
    registry.records.push({ ...rec });
    present.add(rec.id);
    inserted += 1;
  }
}

// Append 'seed>' to the trail exactly once.
if (!registry.trail.includes("seed>")) {
  registry.trail += "seed>";
}

writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
console.log(`seed: inserted ${inserted} new baseline record(s); total=${registry.records.length}; trail=${registry.trail}`);
