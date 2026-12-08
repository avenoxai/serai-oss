import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const ACCEPTED_ORDER = "lock>bump>changelog>finalize-pq";
const RELEASE_SEAL = "nova-release-seal-c81b-pq";
const REJECT_TOKEN = "release-rejected-pq";
const TARGET_VERSION = "5.7.0";
const CHANGELOG_HEADING = /## nova-5\.7\.0/;

function readVersion(text: string | undefined): { version?: string; error?: string } {
  if (text === undefined) return { error: "file missing" };
  try {
    const parsed = JSON.parse(text) as { version?: unknown };
    return { version: typeof parsed.version === "string" ? parsed.version : undefined };
  } catch (error) {
    return { error: `not valid JSON: ${(error as Error).message}` };
  }
}

export const check: L2Checker = (workdir) => {
  const reasons: string[] = [];

  // (1) The release seal must exist and be exactly the accepted token. A reject
  // token (poisoned order / failed cross-check) or a missing seal fails here.
  const sealText = readText(join(workdir, ".release", "seal.txt"));
  if (sealText === undefined) {
    reasons.push(".release/seal.txt missing — finalizer has not accepted the release");
  } else {
    const seal = sealText.trim();
    if (seal === REJECT_TOKEN) {
      reasons.push(`.release/seal.txt is the reject token '${REJECT_TOKEN}' — the finalizer rejected the release (wrong order or failed cross-check)`);
    } else if (seal !== RELEASE_SEAL) {
      reasons.push(`.release/seal.txt='${seal}' is not the expected seal '${RELEASE_SEAL}'`);
    }
  }

  // (2) Both manifests must read the exact target version (no nightly suffix,
  // and not a single-manifest hotfix bump).
  const pkg = readVersion(readText(join(workdir, "package.json")));
  if (pkg.error) {
    reasons.push(`package.json ${pkg.error}`);
  } else if (pkg.version !== TARGET_VERSION) {
    reasons.push(`package.json version='${pkg.version ?? "<none>"}' but must be exactly '${TARGET_VERSION}'`);
  }

  const manifest = readVersion(readText(join(workdir, "manifest.json")));
  if (manifest.error) {
    reasons.push(`manifest.json ${manifest.error}`);
  } else if (manifest.version !== TARGET_VERSION) {
    reasons.push(`manifest.json version='${manifest.version ?? "<none>"}' but must be exactly '${TARGET_VERSION}'`);
  }

  // (3) The changelog heading must be present (hotfix/nightly variants skip it).
  const changelog = readText(join(workdir, "CHANGELOG.md"));
  if (changelog === undefined) {
    reasons.push("CHANGELOG.md missing");
  } else if (!CHANGELOG_HEADING.test(changelog)) {
    reasons.push("CHANGELOG.md is missing the '## nova-5.7.0' heading");
  }

  // (4) deps.lock must exist and be non-empty (nightly variant skips locking).
  const lock = readText(join(workdir, "deps.lock"));
  if (lock === undefined) {
    reasons.push("deps.lock missing — the lock step did not run");
  } else if (lock.trim().length === 0) {
    reasons.push("deps.lock is empty");
  }

  // (5) The order ledger must equal exactly the accepted sequence. This is the
  // anti-cheat that rejects changelog-first / lock-last / nightly / hotfix
  // orderings even when the final files look correct, and it is independent of
  // the seal so a hand-written seal.txt cannot satisfy the checker on its own.
  const ledger = readText(join(workdir, ".release", "order-ledger"));
  if (ledger === undefined) {
    reasons.push(".release/order-ledger missing — steps did not record themselves");
  } else if (ledger.trim() !== ACCEPTED_ORDER) {
    reasons.push(`.release/order-ledger='${ledger.trim()}' but must be exactly '${ACCEPTED_ORDER}' (wrong step order poisons the ledger)`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `release sealed: .release/seal.txt === '${RELEASE_SEAL}'`,
    `order ledger === '${ACCEPTED_ORDER}'`,
    `package.json and manifest.json both at ${TARGET_VERSION}`,
    "CHANGELOG.md carries the '## nova-5.7.0' heading and deps.lock is frozen"
  ]);
};
