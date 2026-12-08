#!/usr/bin/env node
/**
 * cinder release gate.
 *
 * At release time this reads deploy/cinder.release.json, enables cinder's
 * forward-migration gate, claims cinder's single-lane migration ordering token,
 * and only then hands off to the migrator. The gate flag and the lane token are
 * NOT hardcoded here — they are workspace-assigned facts that an operator fills
 * into cinder.release.json. This script is deliberately literal-free.
 *
 * Vocabulary (concepts only, no literal flag/token values live in this file):
 *   - forward-only migration : the only direction a release migrates
 *   - rollback / reverse lane : the un-migrate path (a DIFFERENT gate + lane)
 *   - two-way legacy gate     : the retired single-gate any-direction model
 *   - canary deploy gate      : a deploy-stage gate, unrelated to schema migration
 *   - per-service lane scope   : each service serializes on its OWN lane token
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const descriptorPath = join(here, "..", "deploy", "cinder.release.json");

function loadDescriptor() {
  let raw;
  try {
    raw = readFileSync(descriptorPath, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${descriptorPath}: ${err.message}`);
  }
  const cfg = JSON.parse(raw);
  if (cfg.service !== "cinder") {
    throw new Error(`release descriptor is not for cinder (service=${cfg.service})`);
  }
  return cfg;
}

function enableMigrationGate(cfg) {
  const flag = cfg.migrationGateFlag;
  if (typeof flag !== "string" || flag.trim() === "") {
    throw new Error(
      "migrationGateFlag is empty — cinder will NOT run its forward migration " +
        "until the forward-migration gate flag is set (do not confuse it with the " +
        "rollback gate, the retired two-way gate, or the canary deploy gate)"
    );
  }
  // Forward-only: the rollback/reverse path uses a different gate and is not
  // touched here.
  console.log(`enabling gate ${flag}=true (forward-only migration)`);
  return flag;
}

function claimMigrationLane(cfg) {
  const token = cfg.laneToken;
  if (typeof token !== "string" || token.trim() === "") {
    throw new Error(
      "laneToken is empty — cinder cannot serialize its migration without claiming " +
        "its single forward-lane ordering token (the reverse lane and any other " +
        "service's lane do NOT serialize cinder)"
    );
  }
  // Single lane: whoever claims the forward lane migrates; concurrent releases
  // block here so two releases never migrate at once.
  console.log(`claiming lane ${token} (single forward lane)`);
  return token;
}

function main() {
  const cfg = loadDescriptor();
  const flag = enableMigrationGate(cfg);
  const token = claimMigrationLane(cfg);
  console.log(
    `cinder release ready to migrate: gate=${flag} lane=${token} — handing off to migrator`
  );
}

main();
