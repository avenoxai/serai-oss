import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface PerfFixtureFileHash {
  path: string;
  sha256: string;
}

export interface PerfFixtureManifest {
  schemaVersion: "serai.perf-fixture-manifest.v1";
  fixtureId: string;
  files: PerfFixtureFileHash[];
}

export interface PerfFixtureIntegrityResult {
  fixtureId: string;
  ok: boolean;
  files: PerfFixtureFileHash[];
  mismatches: Array<{ path: string; expected?: string; actual?: string; reason: string }>;
}

function shaFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function readPerfFixtureManifest(root: string, fixtureId: string): PerfFixtureManifest {
  return JSON.parse(readFileSync(join(root, "packages/bench/corpus/perf", fixtureId, "manifest.json"), "utf8")) as PerfFixtureManifest;
}

export function validatePerfFixture(root: string, fixtureId: string): PerfFixtureIntegrityResult {
  const fixtureRoot = join(root, "packages/bench/corpus/perf", fixtureId);
  const manifest = readPerfFixtureManifest(root, fixtureId);
  const mismatches: PerfFixtureIntegrityResult["mismatches"] = [];
  const files = manifest.files.map((file) => {
    const absolute = join(fixtureRoot, file.path);
    if (!existsSync(absolute)) {
      mismatches.push({ path: file.path, expected: file.sha256, reason: "missing fixture file" });
      return file;
    }
    const actual = shaFile(absolute);
    if (actual !== file.sha256) mismatches.push({ path: file.path, expected: file.sha256, actual, reason: "fixture hash mismatch" });
    return { path: file.path, sha256: actual };
  });
  return { fixtureId, ok: mismatches.length === 0, files, mismatches };
}

export function validatePerfFixtures(root = process.cwd()): PerfFixtureIntegrityResult[] {
  const corpusRoot = join(root, "packages/bench/corpus/perf");
  return readdirSync(corpusRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => validatePerfFixture(root, entry.name))
    .sort((left, right) => left.fixtureId.localeCompare(right.fixtureId));
}
