#!/usr/bin/env node
// The `standalone` test gate — every tracked node:test suite that lives outside a pnpm
// workspace (scripts/, fleets/) and therefore cannot be reached by any vitest `include`.
//
// The gate is DERIVED from scripts/test-registry.json, never hand-listed. Before this runner
// existed, package.json's `test` script hand-typed the file list, and the registry claimed
// gate "standalone" for 20 files while the list named only 12 — 8 registered suites (including
// the 471-line guard on the exact-migration apply lane) ran nowhere, and
// scripts/check-test-registration.mjs structurally could not see it because it only verified
// that an entry EXISTED, never that the named gate executed the file.
//
// Two invariants keep that from coming back:
//   1. This runner is the only definition of what `standalone` runs; it selects from the
//      registry and fails closed on an entry it cannot execute (missing file, or an extension
//      `node --test` cannot load).
//   2. scripts/check-test-registration.mjs imports selectStandaloneTests() from here and
//      asserts both that every standalone entry survives selection and that the root `test`
//      script actually invokes this runner. Neither half can drift without the gate going red.
//
// Suites that reach TypeScript source (a `.ts` specifier, or a `.js` specifier whose only
// on-disk twin is `.ts`) run in a second batch under the repo-pinned tsx loader — the same
// resolution path `pnpm catalog:reconcile` already uses.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This module and scripts/check-test-registration.mjs import each other on purpose: the runner
// needs the registry loader, the checker needs the selection. Neither may read the other's
// bindings while its module body evaluates, or whichever one is the entry point dies in the
// cycle's temporal dead zone — which is why the checker builds its gate-wiring table lazily and
// why nothing here is awaited at the top level.
import { loadTestRegistry } from "./check-test-registration.mjs";
import { nodeTestReporterArgs } from "./gate-evidence.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "..");

export const STANDALONE_GATE = "standalone";
export const STANDALONE_RUNNER_COMMAND = "node scripts/run-standalone-tests.mjs";
export const TYPESCRIPT_LOADER_ARGS = Object.freeze(["--import", "tsx"]);

const JS_TEST_EXTENSIONS = Object.freeze([".mjs", ".js", ".cjs"]);
const TS_TEST_EXTENSIONS = Object.freeze([".ts", ".mts", ".cts", ".tsx"]);
export const RUNNABLE_TEST_EXTENSIONS = Object.freeze([...JS_TEST_EXTENSIONS, ...TS_TEST_EXTENSIONS]);

// Deliberately over-broad: a specifier matched here that is not really an import only costs a
// suite the tsx loader it did not need. A specifier MISSED costs a load-time crash, which is
// loud. Transitive TypeScript through an intermediate .mjs is not detected and fails loudly.
const SPECIFIER_PATTERNS = Object.freeze([
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g
]);

const JS_TO_TS_TWINS = Object.freeze({
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"]
});

const EXTENSIONLESS_TWINS = Object.freeze([".ts", ".tsx", ".mts", ".cts"]);
const EXTENSIONLESS_JS_TWINS = Object.freeze([".js", ".mjs", ".cjs", ".jsx"]);

export function isRunnableTestFile(file) {
  return RUNNABLE_TEST_EXTENSIONS.includes(extname(file));
}

export function isTypeScriptSourceFile(file) {
  return TS_TEST_EXTENSIONS.includes(extname(file));
}

export function collectRelativeSpecifiers(source) {
  const specifiers = new Set();
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(source);
    while (match !== null) {
      const specifier = match[1];
      if (specifier.startsWith("./") || specifier.startsWith("../")) specifiers.add(specifier);
      match = pattern.exec(source);
    }
  }
  return [...specifiers].sort();
}

// A relative specifier reaches TypeScript when it names a TS file outright, or when it names a
// JS file that does not exist while its TS twin does — the NodeNext ESM shape used across this
// repo (`import … from "../packages/core/src/index.js"` against index.ts).
export function resolvesToTypeScriptSource(specifier, fromFile) {
  const target = resolve(dirname(fromFile), specifier);
  const extension = extname(target);
  if (TS_TEST_EXTENSIONS.includes(extension)) return true;
  if (existsSync(target)) return false;
  const twins = Object.hasOwn(JS_TO_TS_TWINS, extension)
    ? JS_TO_TS_TWINS[extension]
    : extension === ""
      ? EXTENSIONLESS_TWINS
      : [];
  if (extension === "" && EXTENSIONLESS_JS_TWINS.some((suffix) => existsSync(`${target}${suffix}`))) {
    return false;
  }
  const base = extension === "" ? target : target.slice(0, -extension.length);
  return twins.some((suffix) => existsSync(`${base}${suffix}`));
}

export function needsTypeScriptLoader(file, { root = repoRoot, readSource } = {}) {
  const absolute = resolve(root, file);
  if (isTypeScriptSourceFile(absolute)) return true;
  const read = readSource ?? ((path) => readFileSync(path, "utf8"));
  let source;
  try {
    source = read(absolute);
  } catch {
    return false;
  }
  return collectRelativeSpecifiers(source).some((specifier) =>
    resolvesToTypeScriptSource(specifier, absolute)
  );
}

/**
 * The single definition of what the `standalone` gate runs. Returns the registered entries plus
 * the two execution batches, and — load-bearing — the entries it CANNOT run, so both this runner
 * and scripts/check-test-registration.mjs fail closed on them instead of silently skipping.
 */
export function selectStandaloneTests({ registry, root = repoRoot, readSource } = {}) {
  if (!registry || typeof registry.entries !== "object" || registry.entries === null) {
    throw new Error("selectStandaloneTests requires a loaded test registry with an entries object");
  }
  const registered = Object.entries(registry.entries)
    .filter(([, gate]) => gate === STANDALONE_GATE)
    .map(([file]) => file)
    .sort();

  const missing = [];
  const unrunnable = [];
  const plain = [];
  const typescript = [];

  for (const file of registered) {
    if (!existsSync(resolve(root, file))) {
      missing.push(file);
      continue;
    }
    if (!isRunnableTestFile(file)) {
      unrunnable.push(file);
      continue;
    }
    if (needsTypeScriptLoader(file, { root, readSource })) typescript.push(file);
    else plain.push(file);
  }

  const batches = [];
  if (plain.length) batches.push({ nodeArgs: [], files: plain });
  if (typescript.length) batches.push({ nodeArgs: [...TYPESCRIPT_LOADER_ARGS], files: typescript });

  return { registered, missing, unrunnable, plain, typescript, batches };
}

export function formatStandaloneSelectionFailure(selection) {
  const lines = ["The standalone gate cannot run every file registered to it."];
  if (selection.missing.length) {
    lines.push(`Registered standalone files that do not exist (${selection.missing.length}):`);
    lines.push(...selection.missing.map((file) => `  - ${file}`));
  }
  if (selection.unrunnable.length) {
    lines.push(
      `Registered standalone files node --test cannot execute (${selection.unrunnable.length}; runnable extensions: ${RUNNABLE_TEST_EXTENSIONS.join(", ")}):`
    );
    lines.push(...selection.unrunnable.map((file) => `  - ${file}`));
  }
  if (!selection.registered.length) {
    lines.push("The registry maps no files to gate \"standalone\"; the gate would silently pass.");
  }
  return lines.join("\n");
}

// Follow local imports, same-directory script literals used by subprocess fixtures, and
// the conventional subject (foo.test.mjs -> foo.mjs). Direct imports alone miss DB helpers.
function requiresCoreDist(file, { root, readSource, cache, sourceCache, dependents }) {
  const read = readSource ?? ((path) => readFileSync(path, "utf8"));
  const markTrue = (absolute) => {
    if (cache.get(absolute) === true) return;
    cache.set(absolute, true);
    for (const dependent of dependents.get(absolute) ?? []) markTrue(dependent);
  };
  const addDependency = (target, dependent) => {
    const parents = dependents.get(target) ?? new Set();
    parents.add(dependent);
    dependents.set(target, parents);
  };
  const scan = (absolute) => {
    const cached = cache.get(absolute);
    if (cached !== undefined) return cached === "visiting" ? false : cached;
    if (!existsSync(absolute)) {
      cache.set(absolute, false);
      return false;
    }
    // Mark before descending so import cycles terminate without forfeiting the result that
    // eventually bubbles back through the rest of the cycle.
    cache.set(absolute, "visiting");
    let source = sourceCache.get(absolute);
    if (source === undefined) {
      try { source = read(absolute); } catch {
        cache.set(absolute, false);
        return false;
      }
      sourceCache.set(absolute, source);
    }
    const specifiers = new Set();
    for (const pattern of SPECIFIER_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of source.matchAll(pattern)) specifiers.add(match[1]);
    }
    for (const match of source.matchAll(/["']((?:\.\/)?[^/"'\n]+\.mjs)["']/g)) specifiers.add(`./${match[1].replace(/^\.\//u, "")}`);
    for (const match of source.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) specifiers.add(match[1]);
    if ([...specifiers].some(specifier => /^@serai\/core(?:\/|$)/u.test(specifier) || /(?:^|\/)packages\/core\/dist(?:\/|$)/u.test(specifier))) {
      markTrue(absolute);
      return true;
    }
    for (const specifier of specifiers) {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
      const target = resolve(dirname(absolute), specifier);
      addDependency(target, absolute);
      const targetResult = scan(target);
      if (targetResult === true) {
        markTrue(absolute);
        return true;
      }
      const extension = extname(target);
      const base = target.slice(0, target.length - extension.length);
      if (!existsSync(target)) {
        for (const suffix of JS_TO_TS_TWINS[extension] ?? []) {
          const twin = `${base}${suffix}`;
          addDependency(twin, absolute);
          const twinResult = scan(twin);
          if (twinResult === true) {
            markTrue(absolute);
            return true;
          }
        }
      }
    }
    cache.set(absolute, false);
    return false;
  };
  const absolute = resolve(root, file);
  const subject = absolute.replace(/\.test(?=\.[^.]+$)/u, "");
  return scan(absolute) === true || (subject !== absolute && scan(subject) === true);
}

export function runStandaloneTests({
  registry,
  root = repoRoot,
  readSource,
  spawn = spawnSync,
  report = (line) => console.log(line),
  reportError = (line) => console.error(line)
} = {}) {
  const selection = selectStandaloneTests({ registry, root, readSource });
  if (selection.missing.length || selection.unrunnable.length || !selection.registered.length) {
    reportError(formatStandaloneSelectionFailure(selection));
    return 1;
  }
  const coreRequirementCache = new Map();
  const coreSourceCache = new Map();
  const coreDependents = new Map();
  const scanCoreRequirement = (file) =>
    requiresCoreDist(file, {
      root,
      readSource,
      cache: coreRequirementCache,
      sourceCache: coreSourceCache,
      dependents: coreDependents
    });
  selection.registered.forEach(scanCoreRequirement);
  // A later root can prove that an earlier cycle reaches core, so select only after the union
  // graph has been scanned and that truth has propagated through all reverse dependencies.
  const coreDistTests = selection.registered.filter(scanCoreRequirement);
  if (coreDistTests.length && !existsSync(resolve(root, "packages/core/dist/index.js"))) {
    reportError(
      `standalone gate: ${coreDistTests.join(", ")} requires packages/core/dist/index.js; run pnpm build first (or pnpm --filter @serai/core build). Workspace suites have not run.`
    );
    return 1;
  }

  report(
    `standalone gate: ${selection.registered.length} registered file(s) — ${selection.plain.length} under node, ${selection.typescript.length} under the tsx loader`
  );

  for (const batch of selection.batches) {
    const args = [...batch.nodeArgs, "--test", ...nodeTestReporterArgs(process.env, root), ...batch.files];
    const result = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

function main() {
  const registry = loadTestRegistry();
  if (process.argv.slice(2).includes("--list")) {
    const selection = selectStandaloneTests({ registry });
    console.log(JSON.stringify(selection, null, 2));
    process.exitCode =
      selection.missing.length || selection.unrunnable.length || !selection.registered.length ? 1 : 0;
    return;
  }
  process.exitCode = runStandaloneTests({ registry });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
