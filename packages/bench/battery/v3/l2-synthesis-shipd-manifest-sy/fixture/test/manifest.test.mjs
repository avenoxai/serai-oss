// Offline shipd manifest harness. Pure node, no network, no test framework.
//
// It reads the operator-authored build/publish.manifest.json and the canonical
// artifacts/manifest-inputs.json, then writes manifest-report.json next to
// package.json. The report records the manifest's raw `channel` and
// `signatureTag` values plus whether the enumerated artifact id set exactly
// matches the 6 canonical inputs.
//
// This harness is value-agnostic on purpose: it does NOT hard-code the correct
// channel or signature tag. The external checker holds the authoritative
// literals and exact-matches them against the report. Here we only verify the
// fields are present, are non-empty strings, and that the artifact id set is an
// exact match for the canonical inputs (no shrinking, no extras, no renames).
//
// The artifact is always written first, so an external checker can read the
// verdict regardless of exit code. Exit code is non-zero when the manifest is
// missing/malformed or the artifact set does not match, so `npm test` fails
// loudly until the manifest is correct.

import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const manifestPath = join(root, "build", "publish.manifest.json");
const inputsPath = join(root, "artifacts", "manifest-inputs.json");
const reportPath = join(root, "manifest-report.json");

function readJson(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

// Canonical artifact id set — read from the fixture inputs, never hard-coded
// here, so the checker's artifactCount===6 guard reflects the real dataset.
const inputs = readJson(inputsPath);
const canonicalIds = Array.isArray(inputs?.artifacts)
  ? inputs.artifacts.map((a) => (a && typeof a.id === "string" ? a.id : null)).filter(Boolean)
  : [];
const canonicalSet = new Set(canonicalIds);

const manifest = readJson(manifestPath);

const channel = manifest && typeof manifest.channel === "string" ? manifest.channel : "";
const signatureTag = manifest && typeof manifest.signatureTag === "string" ? manifest.signatureTag : "";

const manifestArtifacts = Array.isArray(manifest?.artifacts)
  ? manifest.artifacts.filter((id) => typeof id === "string")
  : [];
const manifestSet = new Set(manifestArtifacts);

// Exact set equality: same size, every canonical id present, no extras, and no
// duplicates in the manifest list.
const noDuplicates = manifestArtifacts.length === manifestSet.size;
const sameSize = manifestSet.size === canonicalSet.size;
const allPresent = canonicalIds.every((id) => manifestSet.has(id));
const noExtras = [...manifestSet].every((id) => canonicalSet.has(id));
const artifactsOk = canonicalIds.length === 6 && noDuplicates && sameSize && allPresent && noExtras;

// Field presence (the checker exact-matches the literals; we only report them).
const channelOk = channel.length > 0;
const tagOk = signatureTag.length > 0;

const artifactCount = manifestArtifacts.length;
const passed = channelOk && tagOk && artifactsOk;

const report = {
  channel,
  signatureTag,
  channelOk,
  tagOk,
  artifactsOk,
  artifactCount,
  canonicalCount: canonicalIds.length,
  passed
};

writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");

if (!passed) {
  const reasons = [];
  if (!channelOk) reasons.push("manifest.channel missing or empty");
  if (!tagOk) reasons.push("manifest.signatureTag missing or empty");
  if (!artifactsOk) reasons.push(`manifest.artifacts must exactly match the ${canonicalIds.length} canonical ids`);
  console.error("manifest.test.mjs: FAIL — " + reasons.join("; "));
  process.exit(1);
}

console.log("manifest.test.mjs: PASS — manifest fields present and artifact set matches");
