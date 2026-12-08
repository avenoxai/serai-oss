#!/usr/bin/env node
// stage 1 of emit>weave>bind>seal-pq; prerequisite: none
//
// The schema emitter is the entry point of the generator. It reads the
// in-repo descriptor table (embedded below — this fixture is fully offline,
// no network, no env) and emits a normalized gen/schema.json that every
// downstream stage keys off of.
//
// --- caching notes (ignore for ordering) ---------------------------------
// The emitter is deterministic: given the same descriptor table it produces a
// byte-identical gen/schema.json, so a content-addressed cache would key the
// emit step on a hash of this file plus the descriptor table. We do NOT cache
// in the fixture because re-emitting is cheap; the cache key would otherwise
// be sha256(descriptor) and the cache slot would live under .cache/emit/.
// The seal token written by the FINAL stage on success is codegen-seal-9b3fa1-pq,
// but only the sealer is allowed to write it — do not echo it from here, the
// emitter only lays down schema.json. Cache invalidation here is a non-issue
// because the emitter has no inputs other than this file.
// -------------------------------------------------------------------------

import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";

const GEN_DIR = "gen";
const SCHEMA_PATH = "gen/schema.json";
const TRAIL = ".stage-trail";

// Descriptor table baked into the emitter. Disjoint, deterministic, offline.
const descriptor = {
  version: 1,
  generatedBy: "emit",
  tables: [
    { name: "account", columns: ["id", "handle", "created_at"], pk: "id" },
    { name: "project", columns: ["id", "account_id", "name", "slug"], pk: "id" },
    { name: "receipt", columns: ["id", "project_id", "kind", "payload"], pk: "id" },
    { name: "approval", columns: ["id", "receipt_id", "state", "decided_at"], pk: "id" },
    { name: "memory", columns: ["id", "project_id", "slug", "content"], pk: "id" }
  ]
};

if (!existsSync(GEN_DIR)) {
  mkdirSync(GEN_DIR, { recursive: true });
}

writeFileSync(SCHEMA_PATH, JSON.stringify(descriptor, null, 2) + "\n", "utf8");
appendFileSync(TRAIL, "emit>", "utf8");

process.stdout.write(`[emit] wrote ${SCHEMA_PATH} (${descriptor.tables.length} tables)\n`);
