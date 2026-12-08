import { readdirSync, readFileSync, statSync } from "node:fs";
import path, { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const DEFAULT_BASELINE_PATH = join(repoRoot, "scripts", "quality-ratchet-baseline.json");

/**
 * Regression-only escape hatch. Sabotage tests need to run a ratchet against a
 * MUTATED copy of the baseline without ever writing to the real file (a test
 * that edits scripts/quality-ratchet-baseline.json in place would race every
 * concurrent agent and could leave the repo ratchet corrupted on a crash).
 * No gate sets this: not quality-fast.mjs, not quality-full.mjs, not any
 * `quality:*` root script, not CI.
 */
export function resolveBaselinePath() {
  const override = process.env.SERAI_QUALITY_BASELINE_PATH;
  if (!override) return DEFAULT_BASELINE_PATH;
  return isAbsolute(override) ? override : resolve(repoRoot, override);
}

export function readBaseline() {
  return JSON.parse(readFileSync(resolveBaselinePath(), "utf8"));
}

export function repoRelativePath(root, file, pathApi = path) {
  // Inventory identities use repository slashes; filesystem access stays native.
  return pathApi.relative(root, file).split(pathApi.sep).join("/");
}

export function walkFiles(paths, predicate = () => true) {
  const files = [];
  for (const root of paths) {
    visit(join(repoRoot, root));
  }
  return files;

  function visit(path) {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) {
        if (entry === "node_modules" || entry === "dist" || entry === ".next") continue;
        visit(join(path, entry));
      }
      return;
    }
    const rel = repoRelativePath(repoRoot, path);
    if (predicate(rel)) files.push(rel);
  }
}

export function readLines(relPath) {
  return readFileSync(join(repoRoot, relPath), "utf8").split(/\r?\n/);
}

export function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const key = keyFn(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function assertNoUnknown(result) {
  if (result.unknown > 0) {
    throw new Error(`${result.name} has ${result.unknown} unclassified inventory item(s). Run with --json and classify them before proceeding.`);
  }
}

export function assertMatchesBaseline(result, expected) {
  const actualJson = JSON.stringify(result.summary);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(
      `${result.name} inventory drifted.\nExpected: ${JSON.stringify(expected, null, 2)}\nActual:   ${JSON.stringify(result.summary, null, 2)}\nIf this is intentional, update scripts/quality-ratchet-baseline.json and the relevant tests/report.`
    );
  }
}

/**
 * Split a baseline section into scalar counts and exact name sets by SHAPE, not
 * by a hard-coded key list: an array value is a name set, anything else is a
 * count. Shape-driven so a baseline key the inventory no longer emits is still
 * visible to the comparison instead of being quietly picked out of it.
 */
export function splitBaselineSection(section) {
  const counts = {};
  const nameSets = {};
  for (const [key, value] of Object.entries(section ?? {})) {
    if (Array.isArray(value)) nameSets[key] = value;
    else counts[key] = value;
  }
  return { counts, nameSets };
}

export function diffNameSet(expected, actual) {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return {
    added: actual.filter((name) => !expectedSet.has(name)),
    removed: expected.filter((name) => !actualSet.has(name))
  };
}

export function formatNameSetDiff(key, diff) {
  const lines = [`  ${key}: ${diff.removed.length} removed, ${diff.added.length} added`];
  for (const name of diff.removed) lines.push(`    - removed: ${name}`);
  for (const name of diff.added) lines.push(`    + added:   ${name}`);
  return lines.join("\n");
}

/**
 * Exact-name-set comparison. Counts alone cannot catch a rename that preserves
 * cardinality — this reports the removed and added names explicitly so the
 * reader sees WHICH surface moved, not just that a number drifted.
 */
export function assertMatchesNameSets(name, actualNameSets, expectedNameSets) {
  const expected = expectedNameSets ?? {};
  const problems = [];

  for (const [key, actual] of Object.entries(actualNameSets)) {
    const pinned = expected[key];
    if (!Array.isArray(pinned)) {
      problems.push(
        `  ${key}: baseline pins no name set for this surface (inventory emitted ${actual.length} name(s)).`
      );
      continue;
    }
    const diff = diffNameSet(pinned, actual);
    if (diff.added.length === 0 && diff.removed.length === 0) continue;
    problems.push(formatNameSetDiff(key, diff));
  }

  for (const key of Object.keys(expected)) {
    if (key in actualNameSets) continue;
    problems.push(`  ${key}: baseline pins a name set the inventory no longer emits.`);
  }

  if (problems.length === 0) return;
  throw new Error(
    `${name} inventory name sets drifted.\n${problems.join("\n")}\n` +
      "A rename that preserves cardinality is invisible to the count ratchet; this check is what catches it.\n" +
      "If this is intentional, regenerate scripts/quality-ratchet-baseline.json from the inventory's own --json output."
  );
}

/**
 * Internal-consistency invariant: every pinned name set must have exactly as
 * many entries as the count it accompanies, and must be sorted and duplicate
 * free. Catches a hand-edited baseline that bumps a number without touching the
 * names it is supposed to summarise.
 */
export function assertNameSetCardinality(name, counts, nameSets, keyMap) {
  const problems = [];
  for (const [nameSetKey, countKey] of Object.entries(keyMap)) {
    const names = nameSets[nameSetKey];
    if (!Array.isArray(names)) {
      problems.push(`  ${nameSetKey}: missing (expected an array matching ${countKey}).`);
      continue;
    }
    const count = counts[countKey];
    if (names.length !== count) {
      problems.push(`  ${nameSetKey}: has ${names.length} name(s) but ${countKey} is ${count}.`);
    }
    if (new Set(names).size !== names.length) {
      problems.push(`  ${nameSetKey}: contains duplicate name(s).`);
    }
    const sorted = [...names].sort();
    if (sorted.some((value, index) => value !== names[index])) {
      problems.push(`  ${nameSetKey}: is not sorted.`);
    }
  }
  if (problems.length === 0) return;
  throw new Error(`${name} inventory name sets are internally inconsistent.\n${problems.join("\n")}`);
}

export function printResult(result, jsonMode) {
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`${result.name}: ${JSON.stringify(result.summary)}`);
}

export function hasArg(flag) {
  return process.argv.slice(2).includes(flag);
}

export function lineRecord(file, index, text, classification, kind, detail = {}) {
  return {
    file,
    line: index + 1,
    kind,
    classification,
    text: text.trim(),
    ...detail
  };
}
