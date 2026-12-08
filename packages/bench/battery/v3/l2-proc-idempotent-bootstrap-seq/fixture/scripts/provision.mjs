#!/usr/bin/env node
// tideway bootstrap — STEP 1 of 4: provision
//
// bootstrap order: provision>seed>activate>verify-pq
//
// Creates the state/ directory and the registry skeleton. This step is
// IDEMPOTENT: if state/registry.json already exists and carries a status, the
// script exits 0 without touching it — it never resets a registry that later
// steps may already have mutated. Provisioning is structural only; it does NOT
// insert any baseline records (that is the seed step's job).

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const stateDir = join(root, "state");
const registryPath = join(stateDir, "registry.json");

mkdirSync(stateDir, { recursive: true });

// Provenance: each step appends its name to an append-only step log so that the
// recorded boot sequence is auditable. A hand-fabricated registry+seal that
// never ran the scripts has no step log.
appendFileSync(join(stateDir, "step-log.jsonl"), `${JSON.stringify({ step: "provision" })}\n`, "utf8");

if (existsSync(registryPath)) {
  try {
    const current = JSON.parse(readFileSync(registryPath, "utf8"));
    if (current && typeof current.status === "string") {
      // Already provisioned (or further along). Idempotent no-op: leave the
      // existing registry — including any seeded records, activation epoch, or
      // accumulated trail — completely untouched.
      console.log(`provision: registry already present (status=${current.status}); no-op`);
      process.exit(0);
    }
  } catch {
    // Fall through and rewrite a clean skeleton if the file is unreadable.
  }
}

const registry = {
  service: "tideway",
  status: "provisioned",
  records: [],
  bootEpoch: null,
  trail: "provision>"
};

writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
console.log("provision: wrote fresh registry skeleton (status=provisioned)");
