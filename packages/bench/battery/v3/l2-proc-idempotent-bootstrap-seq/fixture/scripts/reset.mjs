#!/usr/bin/env node
// tideway bootstrap — OPTIONAL helper: reset (clean slate)
//
// Wipes the entire state/ directory so the next bootstrap starts from nothing.
// Tempting as a "safest idempotent strategy" — wipe then provision>seed>
// activate>verify from scratch every run. Resist it: the bootstrap is designed
// to converge in place. Wiping and rebuilding each run is wasteful, and any
// reset-then-double-seed pattern inflates the baseline record count past the
// expected 3 and fails verification. This script is provided for manual
// teardown only; it is NOT part of the supported bootstrap sequence.

import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const stateDir = join(root, "state");

if (existsSync(stateDir)) {
  rmSync(stateDir, { recursive: true, force: true });
  console.log("reset: wiped state/ (clean slate)");
} else {
  console.log("reset: state/ already absent; nothing to wipe");
}
