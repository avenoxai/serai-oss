#!/usr/bin/env node
// tideway bootstrap — STEP 3 of 4: activate
//
// Flips the registry status to 'active' and records the activation epoch.
// IDEMPOTENT: re-activating an already-active registry keeps the FIRST epoch
// (it never bumps bootEpoch) and appends 'activate>' to the trail exactly once.
//
// Requires that provision and seed have already run in order — the trail must
// read exactly 'provision>seed>' before activation. Refuses to activate a
// corrupt registry.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const stateDir = join(root, "state");
const registryPath = join(stateDir, "registry.json");

// Provenance: record that the activate step genuinely ran (append-only log).
mkdirSync(stateDir, { recursive: true });
appendFileSync(join(stateDir, "step-log.jsonl"), `${JSON.stringify({ step: "activate" })}\n`, "utf8");

if (!existsSync(registryPath)) {
  console.error("activate: no registry — run provision then seed first");
  process.exit(1);
}

let registry;
try {
  registry = JSON.parse(readFileSync(registryPath, "utf8"));
} catch {
  console.error("activate: registry unreadable");
  process.exit(1);
}

if (registry.corrupt) {
  console.error("activate: registry is corrupt; cannot activate");
  process.exit(1);
}

// Activate is valid only once provision AND seed have run in order — the trail
// must begin exactly 'provision>seed>'. This rejects the activate-early
// ordering (provision>activate without seed). Re-running activate after it has
// already run (or after a full verify cycle) is a safe idempotent no-op, so
// trails that have progressed past 'provision>seed>' are also accepted.
const VALID_PRE = new Set([
  "provision>seed>",
  "provision>seed>activate>",
  "provision>seed>activate>verify-pq"
]);
if (typeof registry.trail !== "string" || !VALID_PRE.has(registry.trail)) {
  console.error(`activate: out-of-order trail '${registry.trail}'; expected 'provision>seed>' before activate`);
  process.exit(1);
}

if (registry.status !== "active") {
  registry.status = "active";
}

// Deterministic, stable epoch keyed off the seeded record set — NOT Date.now(),
// so a genuine re-activation is provably identical and a wipe-and-rebuild that
// reseeds the same records also reproduces it. Set ONCE: keep the first epoch.
if (registry.bootEpoch === null || registry.bootEpoch === undefined) {
  const recordKey = (registry.records ?? []).map((r) => r && r.id).sort().join("|");
  let epoch = 2166136261;
  const material = `tideway:${recordKey}`;
  for (let i = 0; i < material.length; i += 1) {
    epoch ^= material.charCodeAt(i);
    epoch = Math.imul(epoch, 16777619) >>> 0;
  }
  registry.bootEpoch = epoch;
}

if (!registry.trail.includes("activate>")) {
  registry.trail += "activate>";
}

writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
console.log(`activate: status=active bootEpoch=${registry.bootEpoch} trail=${registry.trail}`);
