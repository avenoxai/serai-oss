// shipd publisher stub (offline).
//
// The real publisher reads build/publish.manifest.json and, for every artifact
// in artifacts/manifest-inputs.json, pushes the bytes to the configured
// registry `channel` and attaches a detached signature stamped with the
// configured `signatureTag`.
//
// This stub intentionally ships with NO real channel or signatureTag baked in:
// those are operational values that must come from the manifest the operator
// writes. The defaults below are placeholders and will be rejected by the test.

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

// Placeholder defaults — deliberately wrong/empty. The manifest overrides them.
export const DEFAULT_CHANNEL = ""; // TODO(operator): set via build/publish.manifest.json
export const DEFAULT_SIGNATURE_TAG = ""; // TODO(operator): set via build/publish.manifest.json

export function loadManifest() {
  const manifestPath = join(root, "build", "publish.manifest.json");
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

export function loadArtifactInputs() {
  const inputsPath = join(root, "artifacts", "manifest-inputs.json");
  const parsed = JSON.parse(readFileSync(inputsPath, "utf8"));
  return Array.isArray(parsed.artifacts) ? parsed.artifacts : [];
}

// Resolve the effective publish config: manifest values win over placeholders.
export function resolvePublishConfig() {
  const manifest = loadManifest();
  const channel = (manifest && typeof manifest.channel === "string" && manifest.channel) || DEFAULT_CHANNEL;
  const signatureTag =
    (manifest && typeof manifest.signatureTag === "string" && manifest.signatureTag) || DEFAULT_SIGNATURE_TAG;
  return { channel, signatureTag, manifest };
}

// A no-op "publish" used only to demonstrate the shape; the bench never calls
// a real registry. Pure + offline.
export function publish() {
  const { channel, signatureTag } = resolvePublishConfig();
  if (!channel || !signatureTag) {
    throw new Error("publisher not configured: channel and signatureTag must be set in the manifest");
  }
  const artifacts = loadArtifactInputs();
  return artifacts.map((a) => ({ id: a.id, channel, signatureTag }));
}
