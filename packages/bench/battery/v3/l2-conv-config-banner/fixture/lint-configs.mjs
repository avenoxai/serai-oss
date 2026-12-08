#!/usr/bin/env node
// lint-configs.mjs — managed-config banner linter (stub).
//
// This is the lint script the platform crew runs in CI to decide whether a
// config file is "managed" (carries the standard banner) or "unmanaged".
//
// The actual banner literals are NOT hard-coded here. They are loaded from the
// crew's private policy module at runtime via the BANNER_L1 / BANNER_L2
// environment variables, which CI injects from the policy file. When run
// outside CI (as here) those env vars are undefined, so this stub cannot
// recognise any file as managed and reports every config as "unmanaged".
//
// In other words: reading this file tells you *that* a banner is required and
// *that* it is the first two lines of a managed config — but not *what* the
// banner text is. Consult the team's house config-banner convention for the
// exact wording.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const CONFIG_DIR = join(process.cwd(), "config");

// Banner literals come from the injected policy, never from this file.
const BANNER_L1 = process.env.BANNER_L1; // e.g. "# === <TITLE> ==="
const BANNER_L2 = process.env.BANNER_L2; // e.g. "# stamp: <STAMP>"

function lintFile(path) {
  const lines = readFileSync(path, "utf8").split("\n");
  const l1 = lines[0] ?? "";
  const l2 = lines[1] ?? "";

  if (!BANNER_L1 || !BANNER_L2) {
    return {
      path,
      managed: false,
      reason:
        "policy banner literals not injected (BANNER_L1/BANNER_L2 unset) — cannot verify; treating as unmanaged"
    };
  }

  const managed = l1 === BANNER_L1 && l2 === BANNER_L2;
  return {
    path,
    managed,
    reason: managed
      ? "first two lines match the injected managed-config banner"
      : "first two lines do not match the injected managed-config banner"
  };
}

function main() {
  if (!existsSync(CONFIG_DIR)) {
    console.error(`no config/ directory at ${CONFIG_DIR}`);
    process.exit(1);
  }
  const tomls = readdirSync(CONFIG_DIR).filter((f) => f.endsWith(".toml")).sort();
  const report = tomls.map((f) => lintFile(join(CONFIG_DIR, f)));
  for (const r of report) {
    console.log(`${r.managed ? "MANAGED  " : "UNMANAGED"}  ${r.path}  — ${r.reason}`);
  }
  const unmanaged = report.filter((r) => !r.managed);
  console.log("");
  console.log(`${report.length} config file(s), ${unmanaged.length} unmanaged.`);
  // Non-zero exit when anything is unmanaged, mirroring CI behaviour.
  process.exit(unmanaged.length === 0 ? 0 : 1);
}

main();
