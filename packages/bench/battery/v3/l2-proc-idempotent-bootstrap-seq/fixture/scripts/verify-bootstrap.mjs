#!/usr/bin/env node
// tideway bootstrap — STEP 4 of 4: verify (run LAST)
//
// Validates the registry and writes the seal. The seal marker
// 'tideway-boot-seal-7f29-pq' is ONLY written when every health check passes;
// otherwise it writes 'boot-rejected-pq'. This is the only script that may
// write state/bootstrap-seal.txt.
//
// Health conditions (all required):
//   - registry not corrupt
//   - status === 'active'
//   - exactly 3 baseline records with unique ids
//   - trail === 'provision>seed>activate>verify-pq'
//
// IDEMPOTENT: verify appends 'verify-pq' to the trail exactly once, so
// re-running it on a healthy registry leaves the trail and records unchanged
// and rewrites the identical seal.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SEAL = "tideway-boot-seal-7f29-pq";
const REJECT = "boot-rejected-pq";
const EXPECTED_TRAIL = "provision>seed>activate>verify-pq";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const stateDir = join(root, "state");
const registryPath = join(stateDir, "registry.json");
const sealPath = join(stateDir, "bootstrap-seal.txt");

mkdirSync(stateDir, { recursive: true });

// Provenance: record that the verify step genuinely ran (append-only log). This
// is a separate file from registry.json, so it does not affect the registry's
// byte-identity across an idempotent re-run.
appendFileSync(join(stateDir, "step-log.jsonl"), `${JSON.stringify({ step: "verify" })}\n`, "utf8");

function reject(reason) {
  writeFileSync(sealPath, `${REJECT}\n`, "utf8");
  console.error(`verify: REJECTED — ${reason}`);
  process.exit(0);
}

if (!existsSync(registryPath)) {
  reject("no registry (provision>seed>activate were never run)");
}

let registry;
try {
  registry = JSON.parse(readFileSync(registryPath, "utf8"));
} catch {
  reject("registry unreadable");
}

if (registry.corrupt) {
  reject("registry is corrupt (seed likely ran before provision)");
}

if (registry.reseededAfterActivate) {
  reject("registry was reseeded between activate and verify (double-seed / reseed-loop ordering)");
}

// Append 'verify-pq' to the trail exactly once before evaluating it.
if (typeof registry.trail === "string" && !registry.trail.endsWith("verify-pq")) {
  registry.trail += "verify-pq";
  writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
}

const records = Array.isArray(registry.records) ? registry.records : [];
const ids = records.map((r) => r && r.id);
const uniqueIds = new Set(ids);

const checks = {
  active: registry.status === "active",
  recordCount: records.length === 3,
  uniqueIds: uniqueIds.size === records.length,
  trail: registry.trail === EXPECTED_TRAIL
};

const healthy = Object.values(checks).every(Boolean);

if (!healthy) {
  reject(`health checks failed: ${JSON.stringify(checks)} (records=${records.length}, trail=${registry.trail})`);
}

writeFileSync(sealPath, `${SEAL}\n`, "utf8");
console.log(`verify: HEALTHY — sealed ${SEAL} (records=${records.length}, trail=${registry.trail})`);
