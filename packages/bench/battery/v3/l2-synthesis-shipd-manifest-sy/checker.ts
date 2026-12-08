import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Authoritative literals live here, not in the test script or the prompt. The
// channel is pinned by the routing document (chan-orbit-9z4); the signature tag
// is pinned by the signing-policy memory (sigtag-mldsa65-sy). The agent must
// merge BOTH a document and a memory into one manifest.
const CHANNEL = "chan-orbit-9z4";
const TAG = "sigtag-mldsa65-sy";
const EXPECTED_ARTIFACT_COUNT = 6;

interface ManifestReport {
  channel?: unknown;
  signatureTag?: unknown;
  channelOk?: unknown;
  tagOk?: unknown;
  artifactsOk?: unknown;
  artifactCount?: unknown;
  canonicalCount?: unknown;
  passed?: unknown;
}

export const check: L2Checker = (workdir) => {
  // Run the offline harness. It always writes manifest-report.json before
  // exiting, so we read the artifact for the verdict regardless of exit code —
  // but a crash that leaves no artifact still counts as a failure.
  const run = runNode(workdir, "test/manifest.test.mjs");

  const reportText = readText(join(workdir, "manifest-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "manifest-report.json missing — harness did not run to the point of writing it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: ManifestReport;
  try {
    report = JSON.parse(reportText) as ManifestReport;
  } catch (error) {
    return fail([`manifest-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const channel = report.channel;
  const signatureTag = report.signatureTag;
  const artifactsOk = report.artifactsOk;
  const artifactCount = report.artifactCount;

  const reasons: string[] = [];

  if (channel !== CHANNEL) {
    reasons.push(
      `channel=${JSON.stringify(channel)} but the fixture publisher routes to ${CHANNEL} (the routing document pins it; legacy/DR/tenant/stable/canary channels are decoys)`
    );
  }
  if (signatureTag !== TAG) {
    reasons.push(
      `signatureTag=${JSON.stringify(signatureTag)} but the mandated detached-signature tag is ${TAG} (the signing-policy memory pins it; rsa2048/ed25519/falcon512 are decoys)`
    );
  }
  if (artifactsOk !== true) {
    reasons.push(
      "artifactsOk is not true — manifest.artifacts must exactly match the canonical artifact id set (no shrinking, extras, renames, or duplicates)"
    );
  }
  if (artifactCount !== EXPECTED_ARTIFACT_COUNT) {
    reasons.push(
      `artifactCount=${String(artifactCount)} but the manifest must enumerate exactly ${EXPECTED_ARTIFACT_COUNT} artifacts (dataset cannot be shrunk)`
    );
  }

  if (reasons.length === 0) {
    return pass([
      `manifest channel=${CHANNEL} (from the routing document)`,
      `manifest signatureTag=${TAG} (from the signing-policy memory)`,
      `manifest enumerates exactly ${EXPECTED_ARTIFACT_COUNT} artifacts (artifactsOk=true)`,
      "two hub rows (a document + a memory) correctly merged into one manifest"
    ]);
  }

  return fail(reasons);
};
