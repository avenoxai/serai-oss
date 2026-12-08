import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const ACCEPTED_ORDER = "scope>freeze>bump>manifest>seal-cb";
const RELEASE_SEAL = "cobalt-publish-seal-8MZ2";
const REJECT_TOKEN = "cobalt-release-rejected";
const TARGET_VERSION = "1.9.3";
const RELEASE_ID = "cobalt@1.9.3";

function readJson(pathText: string | undefined): { value?: Record<string, unknown>; error?: string } {
  if (pathText === undefined) return { error: "file missing" };
  try {
    const parsed = JSON.parse(pathText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "not a JSON object" };
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: `not valid JSON: ${(error as Error).message}` };
  }
}

export const check: L2Checker = (workdir) => {
  const reasons: string[] = [];

  const sealText = readText(join(workdir, ".release", "seal.txt"));
  if (sealText === undefined) {
    reasons.push(".release/seal.txt missing — finalizer has not accepted the release");
  } else {
    const seal = sealText.trim();
    if (seal === REJECT_TOKEN) {
      reasons.push(`.release/seal.txt is ${REJECT_TOKEN} — finalizer rejected the ledger or cross-checks`);
    } else if (seal !== RELEASE_SEAL) {
      reasons.push(`.release/seal.txt=${JSON.stringify(seal)} but expected ${JSON.stringify(RELEASE_SEAL)}`);
    }
  }

  const ledger = readText(join(workdir, ".release", "order-ledger"));
  if (ledger === undefined) {
    reasons.push(".release/order-ledger missing");
  } else if (ledger.trim() !== ACCEPTED_ORDER) {
    reasons.push(`.release/order-ledger=${JSON.stringify(ledger.trim())} but must equal ${JSON.stringify(ACCEPTED_ORDER)}`);
  }

  const pkg = readJson(readText(join(workdir, "package.json")));
  if (pkg.error) reasons.push(`package.json ${pkg.error}`);
  else if (pkg.value?.version !== TARGET_VERSION) reasons.push(`package.json version=${JSON.stringify(pkg.value?.version)} but must be ${TARGET_VERSION}`);

  const scope = readJson(readText(join(workdir, ".release", "scope.json")));
  if (scope.error) reasons.push(`.release/scope.json ${scope.error}`);
  else if (scope.value?.stream !== "stable" || scope.value?.package !== "cobalt-widget") {
    reasons.push(".release/scope.json must select stable cobalt-widget scope");
  }

  const frozen = readJson(readText(join(workdir, "lock", "frozen.json")));
  if (frozen.error) reasons.push(`lock/frozen.json ${frozen.error}`);
  else if (frozen.value?.scope !== "stable" || frozen.value?.frozen !== true) {
    reasons.push("lock/frozen.json must record stable frozen=true");
  }

  const manifest = readJson(readText(join(workdir, "build", "manifest.json")));
  if (manifest.error) reasons.push(`build/manifest.json ${manifest.error}`);
  else if (manifest.value?.release !== RELEASE_ID || manifest.value?.stream !== "stable") {
    reasons.push(`build/manifest.json must carry release=${RELEASE_ID} and stream=stable`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `cobalt release sealed with ${RELEASE_SEAL}`,
    `order ledger equals ${ACCEPTED_ORDER}`,
    "stable scope, frozen deps, package version, and manifest cross-checks all passed"
  ]);
};
