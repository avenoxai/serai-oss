import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { resolveCandidateDescriptor } from "../src/candidate.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import {
  parseCandidateManifest,
  readCandidateManifest,
  readCandidateQueue
} from "../src/candidates/manifest.js";

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: "entity-anchor-enable",
    class: "retrieval-tuning",
    values: { "retrieval.entityAnchorEnabled": 1 },
    bounds: { "retrieval.entityAnchorEnabled": { min: 0, max: 1 } },
    acceptanceFamilies: ["conflict", "needle"],
    queuePosition: 1,
    notes: "Neutral prior evidence; W0 must reproduce and reject it.",
    ...overrides
  };
}

describe("candidate manifest v1", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "serai-candidate-manifest-"));
    tempDirs.push(directory);
    return directory;
  }

  it("uses the existing CandidateDescriptor override canonicalization for manifest identity", () => {
    const manifest = parseCandidateManifest(fixture());
    const descriptor = resolveCandidateDescriptor({
      tuningVersion: "identity-proof-only",
      overrideValues: manifest.values,
      codeVersion: "identity-proof-only"
    });

    expect(manifest.manifestHash).toBe("ef50109aa4f975e84b2fb8f1cf40a852ebe39b5f4fad723be565ad17f646e904");
    expect(manifest.manifestHash).toBe(descriptor.overrideHash);
  });

  it.each([
    ["unknown knobs", { values: { "retrieval.doesNotExist": 1 }, bounds: { "retrieval.doesNotExist": { min: 0, max: 1 } } }, /unknown-knob/],
    ["out-of-bounds values", { values: { "retrieval.entityAnchorEnabled": 2 } }, /out-of-bounds/],
    ["non-finite numbers", { values: { "retrieval.entityAnchorEnabled": Number.NaN } }, /finite number/],
    ["bounds that diverge from the registry", { bounds: { "retrieval.entityAnchorEnabled": { min: 0, max: 2 } } }, /canonical tuning registry/],
    ["missing per-value bounds", { bounds: {} }, /same knob keys/],
    ["non-retrieval knobs", { values: { "embedding.defaultBatchConcurrency": 3 }, bounds: { "embedding.defaultBatchConcurrency": { min: 1, max: 8 } } }, /retrieval\.\* knobs/],
    ["scope injection", { workspaceId: "bench-l2-incumbent" }, /unknown field\(s\): workspaceId/]
  ])("rejects %s", (_label, overrides, message) => {
    expect(() => parseCandidateManifest(fixture(overrides))).toThrow(message);
  });

  it("loads the checked-in first queue manifest with its neutral-evidence provenance", (context) => {
    requireExportedPath(context, "fleets/self-improve-tuning/candidates/001-entity-anchor-enable.json");
    const manifestPath = fileURLToPath(
      new URL("../../../fleets/self-improve-tuning/candidates/001-entity-anchor-enable.json", import.meta.url)
    );
    const manifest = readCandidateManifest(manifestPath);

    expect(manifest).toMatchObject({
      id: "entity-anchor-enable",
      values: { "retrieval.entityAnchorEnabled": 1 },
      acceptanceFamilies: ["conflict", "needle"],
      queuePosition: 1,
      manifestHash: "ef50109aa4f975e84b2fb8f1cf40a852ebe39b5f4fad723be565ad17f646e904"
    });
    expect(manifest.notes).toMatch(/\+0\.83pp/);
    expect(manifest.notes).toMatch(/lower-90% -6\.50/);
  });

  it("orders a static queue and rejects ambiguous duplicate positions", () => {
    const directory = tempDirectory();
    writeFileSync(join(directory, "later.json"), JSON.stringify(fixture({ id: "later", queuePosition: 2 })));
    writeFileSync(join(directory, "first.json"), JSON.stringify(fixture({ id: "first", queuePosition: 1 })));
    expect(readCandidateQueue(directory).map((manifest) => manifest.id)).toEqual(["first", "later"]);

    writeFileSync(join(directory, "duplicate.json"), JSON.stringify(fixture({ id: "duplicate", queuePosition: 2 })));
    expect(() => readCandidateQueue(directory)).toThrow(/duplicate queuePosition 2/);
  });
});
