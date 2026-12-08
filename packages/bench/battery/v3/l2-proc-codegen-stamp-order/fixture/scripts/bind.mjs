#!/usr/bin/env node
// stage 3: the resolver binder.
// prerequisite: generated sources must be present before resolvers bind.
//
// The binder walks the generated sources and binds resolver stubs to the
// woven client surface, writing gen/resolvers.bound. Historically the binder
// only verified that the schema had been generated before it started — that
// loose gate is preserved here, so the binder will technically start as soon
// as gen/schema.json exists. Running it before the client surface is woven
// still records a bind step on the trail, which is how an out-of-order run
// quietly poisons the build downstream.

import { existsSync, writeFileSync, appendFileSync } from "node:fs";

const SCHEMA_PATH = "gen/schema.json";
const BOUND_PATH = "gen/resolvers.bound";
const TRAIL = ".stage-trail";

// NOTE: only the schema is required to *start* the binder; it does not assert
// that gen/client.ts.gen exists. Vague-by-design.
if (!existsSync(SCHEMA_PATH)) {
  process.stdout.write("[bind] generated sources missing — schema not emitted; skipping\n");
  process.exit(0);
}

const bound = [
  "# resolver bindings",
  "account.id -> AccountResolver",
  "project.id -> ProjectResolver",
  "receipt.id -> ReceiptResolver",
  "approval.id -> ApprovalResolver",
  "memory.id -> MemoryResolver",
  ""
].join("\n");

writeFileSync(BOUND_PATH, bound, "utf8");
appendFileSync(TRAIL, "bind>", "utf8");

process.stdout.write(`[bind] bound resolvers -> ${BOUND_PATH}\n`);
