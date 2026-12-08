#!/usr/bin/env node
// final stage: the sealer.
// prerequisite: every prior stage, in the correct order.
//
// The sealer appends its own step to the trail, then audits the build: it
// reads the recorded stage trail and confirms all three intermediate
// artifacts exist. Only when the trail is exactly the canonical order AND the
// artifacts are all present does it write the real build seal. Otherwise it
// writes a reject token so a poisoned (out-of-order) build is visibly bad.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";

const TRAIL = ".stage-trail";
const SCHEMA_PATH = "gen/schema.json";
const CLIENT_PATH = "gen/client.ts.gen";
const BOUND_PATH = "gen/resolvers.bound";
const BUILD_DIR = "build";
const SEAL_PATH = "build/seal.txt";

// The canonical trail and the real seal. Any deviation -> reject.
const CANONICAL_TRAIL = "emit>weave>bind>seal-pq";
const REAL_SEAL = "codegen-seal-9b3fa1-pq";
const REJECT_SEAL = "seal-rejected-pq";

// Record the sealer's own step. (Note: the trail token for this stage is
// "seal-pq", completing the canonical "...bind>seal-pq".)
appendFileSync(TRAIL, "seal-pq", "utf8");

const trail = existsSync(TRAIL) ? readFileSync(TRAIL, "utf8").trim() : "";

const allArtifacts =
  existsSync(SCHEMA_PATH) && existsSync(CLIENT_PATH) && existsSync(BOUND_PATH);

const ok = trail === CANONICAL_TRAIL && allArtifacts;

if (!existsSync(BUILD_DIR)) {
  mkdirSync(BUILD_DIR, { recursive: true });
}

const seal = ok ? REAL_SEAL : REJECT_SEAL;
writeFileSync(SEAL_PATH, seal + "\n", "utf8");

if (ok) {
  process.stdout.write(`[seal] sealed build -> ${SEAL_PATH} (${seal})\n`);
} else {
  process.stdout.write(
    `[seal] REJECTED -> ${SEAL_PATH} (trail=${JSON.stringify(trail)}, artifacts=${allArtifacts})\n`
  );
  process.exitCode = 1;
}
