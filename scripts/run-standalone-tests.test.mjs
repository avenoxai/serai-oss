import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import { loadTestRegistry, repoRoot } from "./check-test-registration.mjs";
import {
  collectRelativeSpecifiers,
  formatStandaloneSelectionFailure,
  needsTypeScriptLoader,
  resolvesToTypeScriptSource,
  runStandaloneTests,
  selectStandaloneTests,
  STANDALONE_GATE,
  STANDALONE_RUNNER_COMMAND,
  TYPESCRIPT_LOADER_ARGS
} from "./run-standalone-tests.mjs";

function fixtureRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "serai-standalone-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeFixture(root, relative, contents = "") {
  const path = join(root, relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents, "utf8");
  return path;
}

function recordingSpawn(statuses = []) {
  const calls = [];
  let index = 0;
  return {
    calls,
    spawn(command, args, options) {
      calls.push({ command, args, options });
      const status = statuses[index] ?? 0;
      index += 1;
      return { status };
    }
  };
}

function silent() {
  const lines = [];
  return { lines, report: (line) => lines.push(line) };
}

test("selection takes exactly the standalone entries and ignores every other gate", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/alpha.test.mjs", "test('a', () => {});\n");
  writeFixture(root, "scripts/beta.test.mjs", "test('b', () => {});\n");
  writeFixture(root, "packages/core/test/gamma.test.ts", "");

  const selection = selectStandaloneTests({
    root,
    registry: {
      schemaVersion: 1,
      entries: {
        "scripts/beta.test.mjs": STANDALONE_GATE,
        "scripts/alpha.test.mjs": STANDALONE_GATE,
        "packages/core/test/gamma.test.ts": "package"
      }
    }
  });

  assert.deepEqual(selection.registered, ["scripts/alpha.test.mjs", "scripts/beta.test.mjs"]);
  assert.deepEqual(selection.plain, ["scripts/alpha.test.mjs", "scripts/beta.test.mjs"]);
  assert.deepEqual(selection.typescript, []);
  assert.deepEqual(selection.missing, []);
  assert.deepEqual(selection.unrunnable, []);
});

test("a standalone entry with no file on disk is reported, never silently dropped", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/present.test.mjs", "");

  const selection = selectStandaloneTests({
    root,
    registry: {
      schemaVersion: 1,
      entries: {
        "scripts/present.test.mjs": STANDALONE_GATE,
        "scripts/vanished.test.mjs": STANDALONE_GATE
      }
    }
  });

  assert.deepEqual(selection.missing, ["scripts/vanished.test.mjs"]);
  assert.deepEqual(selection.plain, ["scripts/present.test.mjs"]);
  assert.match(
    formatStandaloneSelectionFailure(selection),
    /Registered standalone files that do not exist \(1\):[\s\S]*scripts\/vanished\.test\.mjs/u
  );
});

test("a standalone entry node --test cannot load is refused instead of skipped", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/probe.test.py", "");

  const selection = selectStandaloneTests({
    root,
    registry: { schemaVersion: 1, entries: { "scripts/probe.test.py": STANDALONE_GATE } }
  });

  assert.deepEqual(selection.unrunnable, ["scripts/probe.test.py"]);
  assert.deepEqual(selection.batches, []);
  assert.match(
    formatStandaloneSelectionFailure(selection),
    /node --test cannot execute[\s\S]*scripts\/probe\.test\.py/u
  );
});

test("the runner refuses an unrunnable selection before spawning anything", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/present.test.mjs", "");
  const { calls, spawn } = recordingSpawn();
  const errors = silent();

  const status = runStandaloneTests({
    root,
    spawn,
    report: () => {},
    reportError: errors.report,
    registry: {
      schemaVersion: 1,
      entries: {
        "scripts/present.test.mjs": STANDALONE_GATE,
        "scripts/vanished.test.mjs": STANDALONE_GATE
      }
    }
  });

  assert.equal(status, 1);
  assert.deepEqual(calls, []);
  assert.match(errors.lines.join("\n"), /scripts\/vanished\.test\.mjs/u);
});

test("an empty standalone gate fails closed instead of passing vacuously", (t) => {
  const root = fixtureRoot(t);
  const { calls, spawn } = recordingSpawn();
  const errors = silent();

  const status = runStandaloneTests({
    root,
    spawn,
    report: () => {},
    reportError: errors.report,
    registry: { schemaVersion: 1, entries: { "packages/core/test/only.test.ts": "package" } }
  });

  assert.equal(status, 1);
  assert.deepEqual(calls, []);
  assert.match(errors.lines.join("\n"), /maps no files to gate "standalone"/u);
});

test("db-q suite requires built core before any standalone batch starts", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/db-q.test.mjs", 'import { validate } from "../packages/core/dist/index.js";\n');
  const { calls, spawn } = recordingSpawn();
  const errors = silent();
  const registry = {
    schemaVersion: 1,
    entries: { "scripts/db-q.test.mjs": STANDALONE_GATE }
  };

  const missingStatus = runStandaloneTests({
    root,
    registry,
    spawn,
    report: () => {},
    reportError: errors.report
  });

  assert.equal(missingStatus, 1);
  assert.deepEqual(calls, []);
  assert.match(errors.lines.join("\n"), /packages\/core\/dist\/index\.js/u);
  assert.match(errors.lines.join("\n"), /run pnpm build first/u);

  writeFixture(root, "packages/core/dist/index.js", "");
  const builtStatus = runStandaloneTests({
    root,
    registry,
    spawn,
    report: () => {},
    reportError: errors.report
  });

  assert.equal(builtStatus, 0);
  assert.equal(calls.length, 1);
});

test("preflight names every core-dist importer before spawning any suite", (t) => {
  const root = fixtureRoot(t);
  // db-q reaches dist through the conventional subprocess subject, not a direct import.
  writeFixture(root, "scripts/db-q.test.mjs", 'spawnSync(process.execPath, ["db-q.mjs"]);\n');
  writeFixture(root, "scripts/db-q.mjs", 'import { validate } from "../packages/core/dist/index.js";\n');
  writeFixture(root, "scripts/lane-db-hint.test.mjs", 'import "./helper.mjs";\n');
  writeFixture(root, "scripts/helper.mjs", 'import { validate } from "../packages/core/dist/index.js";\n');
  writeFixture(root, "scripts/future.test.mjs", 'const core = await import("@serai/core");\n');
  writeFixture(root, "scripts/plain.test.mjs", 'import "node:assert/strict";\n');
  const registry = { entries: Object.fromEntries(
    ["db-q", "lane-db-hint", "future", "plain"].map(name => [`scripts/${name}.test.mjs`, STANDALONE_GATE])
  ) };
  const { calls, spawn } = recordingSpawn();
  const errors = silent();
  assert.equal(runStandaloneTests({ root, registry, spawn, report: () => {}, reportError: errors.report }), 1);
  assert.deepEqual(calls, []);
  const message = errors.lines.join("\n");
  for (const name of ["db-q", "lane-db-hint", "future"]) assert.ok(message.includes(`scripts/${name}.test.mjs`), message);
  assert.ok(!message.includes("scripts/plain.test.mjs"), message);
  assert.match(message, /packages\/core\/dist\/index\.js/u);
  writeFixture(root, "packages/core/dist/index.js", "");
  assert.equal(runStandaloneTests({ root, registry, spawn, report: () => {}, reportError: errors.report }), 0);
  assert.equal(calls.length, 1);
});

test("core preflight reads a shared cyclic dependency graph only once across registered roots", (t) => {
  const root = fixtureRoot(t);
  const alpha = writeFixture(root, "scripts/alpha.test.ts", 'import "./shared.mjs";\n');
  const beta = writeFixture(root, "scripts/beta.test.ts", 'import "./shared.mjs";\n');
  const shared = writeFixture(root, "scripts/shared.mjs", 'import "./cycle.mjs";\n');
  const cycle = writeFixture(root, "scripts/cycle.mjs", 'import "./shared.mjs"; import "./core-leaf.mjs";\n');
  const coreLeaf = writeFixture(root, "scripts/core-leaf.mjs", 'import "@serai/core";\n');
  const reads = new Map();
  const errors = silent();

  const status = runStandaloneTests({
    root,
    registry: { entries: { "scripts/alpha.test.ts": STANDALONE_GATE, "scripts/beta.test.ts": STANDALONE_GATE } },
    readSource(path) {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return readFileSync(path, "utf8");
    },
    spawn() { throw new Error("missing core dist must stop before spawning"); },
    report: () => {},
    reportError: errors.report
  });

  assert.equal(status, 1);
  assert.deepEqual(Object.fromEntries([alpha, beta, shared, cycle, coreLeaf].map(path => [path, reads.get(path)])), {
    [alpha]: 1,
    [beta]: 1,
    [shared]: 1,
    [cycle]: 1,
    [coreLeaf]: 1
  });
  assert.match(errors.lines.join("\n"), /scripts\/alpha\.test\.ts, scripts\/beta\.test\.ts requires/u);
});

// Runs the gate with no core dist and returns the registered files it routed to the core-dist
// preflight, in the order the runner named them.
function coreDistSelection(root, files, extra = {}) {
  const errors = silent();
  const { calls, spawn } = recordingSpawn();
  const status = runStandaloneTests({
    root,
    registry: { entries: Object.fromEntries(files.map(file => [file, STANDALONE_GATE])) },
    spawn,
    report: () => {},
    reportError: errors.report,
    ...extra
  });
  const named = /^standalone gate: (.+) requires packages\/core\/dist\/index\.js/u.exec(errors.lines.join("\n"));
  if (!named) {
    assert.equal(status, 0, errors.lines.join("\n"));
    assert.equal(calls.length > 0, true);
    return [];
  }
  assert.equal(status, 1);
  assert.deepEqual(calls, []);
  return named[1].split(", ");
}

test("a root that only meets a cycle through an already-settled member is still routed to the core preflight", (t) => {
  // first -> [back, leaf]; back -> first. `back` settles while `first` is still open, so the answer
  // it gets from the cycle is provisional. `second` reaches core only through `back`: the shared
  // scan must hand it the answer `first` reached later, not the provisional one.
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/first.test.mjs", 'import "./back.mjs"; import "./leaf.mjs";\n');
  writeFixture(root, "scripts/back.mjs", 'import "./first.test.mjs";\n');
  writeFixture(root, "scripts/leaf.mjs", 'import "@serai/core";\n');
  writeFixture(root, "scripts/second.test.mjs", 'import "./back.mjs";\n');
  writeFixture(root, "scripts/plain.test.mjs", 'import "node:test";\n');
  const files = ["scripts/first.test.mjs", "scripts/second.test.mjs", "scripts/plain.test.mjs"];

  // Registered files are scanned in sorted order, so `first` (and with it `back`) settles before
  // `second` asks; registry order does not change that.
  const routed = ["scripts/first.test.mjs", "scripts/second.test.mjs"];
  assert.deepEqual(coreDistSelection(root, files), routed);
  assert.deepEqual(coreDistSelection(root, [...files].reverse()), routed);
});

test("the shared core scan routes exactly the roots plain reachability does, over generated cyclic graphs", (t) => {
  // Oracle: an independent breadth-first reachability over the adjacency the fixture was generated
  // from. It shares no code with the runner's cached scan, so the two agree only if the cache, the
  // cycle marker and the reverse-edge propagation together still compute "this root reaches core".
  let seed = 0x5e7a1;
  const next = (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % bound;
  };
  let routedSomething = 0;
  let routedNothing = 0;
  for (let round = 0; round < 60; round += 1) {
    const root = fixtureRoot(t);
    const moduleCount = 3 + next(7);
    const rootCount = 2 + next(4);
    // A module is an .mjs file, or a .ts file imported through its .js twin, or (index >= count)
    // a specifier whose file does not exist.
    const isTwin = Array.from({ length: moduleCount }, () => next(4) === 0);
    const specifierOf = (index) =>
      index >= moduleCount ? `./absent${index}.mjs` : isTwin[index] ? `./m${index}.js` : `./m${index}.mjs`;
    const reachesCoreDirectly = Array.from({ length: moduleCount }, () => next(6) === 0);
    const edges = new Map();
    for (let index = 0; index < moduleCount; index += 1) {
      const targets = Array.from({ length: next(4) }, () => next(moduleCount + 1));
      edges.set(`m${index}`, targets.filter(target => target < moduleCount).map(target => `m${target}`));
      const lines = targets.map(target => `import "${specifierOf(target)}";`);
      if (reachesCoreDirectly[index]) lines.push(next(2) ? 'import "@serai/core";' : 'import "../packages/core/dist/index.js";');
      writeFixture(root, `scripts/m${index}.${isTwin[index] ? "ts" : "mjs"}`, `${lines.join("\n")}\n`);
    }
    const files = [];
    for (let index = 0; index < rootCount; index += 1) {
      const targets = Array.from({ length: 1 + next(2) }, () => next(moduleCount));
      edges.set(`t${index}`, targets.map(target => `m${target}`));
      writeFixture(root, `scripts/t${index}.test.mjs`, `${targets.map(target => `import "${specifierOf(target)}";`).join("\n")}\n`);
      files.push(`scripts/t${index}.test.mjs`);
    }
    const reachesCore = (start) => {
      const seen = new Set([start]);
      const queue = [start];
      while (queue.length) {
        const node = queue.shift();
        if (node.startsWith("m") && reachesCoreDirectly[Number(node.slice(1))]) return true;
        for (const target of edges.get(node) ?? []) {
          if (!seen.has(target)) { seen.add(target); queue.push(target); }
        }
      }
      return false;
    };
    const expected = files.filter((file, index) => reachesCore(`t${index}`));
    assert.deepEqual(coreDistSelection(root, files), expected, `round ${round}`);
    if (expected.length) routedSomething += 1; else routedNothing += 1;
  }
  // Both verdicts were exercised, so neither "always route" nor "never route" passes this.
  assert.ok(routedSomething >= 10 && routedNothing >= 3, `routed ${routedSomething}, plain ${routedNothing}`);
});

test("the core scan cache does not outlive one run: a later run sees the edited sources", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/alpha.test.mjs", 'import "./shared.mjs";\n');
  writeFixture(root, "scripts/shared.mjs", 'import "node:fs";\n');
  const files = ["scripts/alpha.test.mjs"];
  assert.deepEqual(coreDistSelection(root, files), []);
  writeFixture(root, "scripts/shared.mjs", 'import "@serai/core";\n');
  assert.deepEqual(coreDistSelection(root, files), files);
  writeFixture(root, "scripts/shared.mjs", 'import "node:fs";\n');
  assert.deepEqual(coreDistSelection(root, files), []);
});

test("missing dist preflight names the real db-q and lane-db-hint subprocess suites", (t) => {
  const root = fixtureRoot(t);
  const files = ["scripts/db-q.test.mjs", "scripts/lane-db-hint.test.mjs"];
  for (const file of [...files, "scripts/db-q.mjs", "scripts/lane-db-hint.mjs"]) writeFixture(root, file);
  const { calls, spawn } = recordingSpawn();
  const errors = silent();
  assert.equal(runStandaloneTests({ root, spawn, report: () => {}, reportError: errors.report,
    registry: { entries: Object.fromEntries(files.map(file => [file, STANDALONE_GATE])) },
    readSource: path => readFileSync(join(repoRoot, relative(root, path)), "utf8")
  }), 1);
  assert.deepEqual(calls, []);
  for (const file of files) assert.ok(errors.lines.join("\n").includes(file), errors.lines.join("\n"));
});

test("core preflight uses readSource and does not require dist for source-only imports", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/future.test.mjs", "");
  const registry = { entries: { "scripts/future.test.mjs": STANDALONE_GATE } };
  const errors = silent();
  const { calls, spawn } = recordingSpawn();
  const run = (source) => runStandaloneTests({ root, registry, spawn, report: () => {}, reportError: errors.report,
    readSource: path => path.endsWith("future.test.mjs") ? source : "" });
  assert.equal(run('import "@serai/core/store";'), 1);
  assert.deepEqual(calls, []);
  assert.match(errors.lines.join("\n"), /scripts\/future\.test\.mjs/u);
  assert.equal(run('import "../packages/core/src/index.js";'), 0);
  assert.equal(calls.length, 1);
});

test("FULL standalone CI builds core before running the dist-dependent gate", async () => {
  const { createRequire } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
  const workflow = parse(readFileSync(new URL("../.github/workflows/full.yml", import.meta.url), "utf8"));
  const steps = workflow.jobs.standalone.steps;
  const install = steps.findIndex(step => step.run === "pnpm install --frozen-lockfile");
  const build = steps.findIndex(step => step.run === "pnpm --filter @serai/core build");
  const standalone = steps.findIndex(step => step.run === 'node scripts/gate-runner-evidence.mjs standalone - 1/1 "$RUNNER_TEMP/serai-gate-results/evidence.json" -- ' + STANDALONE_RUNNER_COMMAND);
  assert.ok(install >= 0 && build > install && standalone > build, "fresh runners need core dist after install and before standalone tests");
});

test("plain suites and TypeScript-reaching suites run as two batches with exact argv", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/plain.test.mjs", 'import { readFileSync } from "node:fs";\n');
  writeFixture(root, "src/thing.ts", "export const thing = 1;\n");
  writeFixture(root, "scripts/typed.test.mjs", 'import { thing } from "../src/thing.js";\n');
  const { calls, spawn } = recordingSpawn();
  const reporter = silent();

  const status = runStandaloneTests({
    root,
    spawn,
    report: reporter.report,
    registry: {
      schemaVersion: 1,
      entries: {
        "scripts/plain.test.mjs": STANDALONE_GATE,
        "scripts/typed.test.mjs": STANDALONE_GATE
      }
    }
  });

  assert.equal(status, 0);
  assert.deepEqual(
    calls.map(({ args }) => args),
    [
      ["--test", "scripts/plain.test.mjs"],
      [...TYPESCRIPT_LOADER_ARGS, "--test", "scripts/typed.test.mjs"]
    ]
  );
  assert.deepEqual(calls.map(({ options }) => options.cwd), [root, root]);
  assert.match(reporter.lines.join("\n"), /2 registered file\(s\) — 1 under node, 1 under the tsx loader/u);
});

test("a failing batch short-circuits and propagates its exit code", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/plain.test.mjs", "");
  writeFixture(root, "src/thing.ts", "");
  writeFixture(root, "scripts/typed.test.mjs", 'import "../src/thing.js";\n');
  const { calls, spawn } = recordingSpawn([7]);

  const status = runStandaloneTests({
    root,
    spawn,
    report: () => {},
    registry: {
      schemaVersion: 1,
      entries: {
        "scripts/plain.test.mjs": STANDALONE_GATE,
        "scripts/typed.test.mjs": STANDALONE_GATE
      }
    }
  });

  assert.equal(status, 7);
  assert.equal(calls.length, 1);
});

test("a spawn error is thrown rather than reported as a pass", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/plain.test.mjs", "");

  assert.throws(
    () =>
      runStandaloneTests({
        root,
        report: () => {},
        spawn: () => ({ error: new Error("spawn fixture fault"), status: null }),
        registry: { schemaVersion: 1, entries: { "scripts/plain.test.mjs": STANDALONE_GATE } }
      }),
    /spawn fixture fault/u
  );
});

test("selectStandaloneTests refuses a registry that was never loaded", () => {
  for (const registry of [undefined, null, {}, { schemaVersion: 1, entries: null }]) {
    assert.throws(
      () => selectStandaloneTests({ registry, root: repoRoot }),
      /requires a loaded test registry with an entries object/u
    );
  }
});

test("relative import specifiers are collected from every import form", () => {
  // The specifiers below are fixture text, not this file's own imports. They deliberately name
  // paths that resolve to nothing, so the scanner reading this very file (it is a standalone
  // entry) does not route it onto the tsx loader for its own test data.
  const source = [
    'import assert from "node:assert/strict";',
    'import { a } from "./fixture-sibling.mjs";',
    "import {",
    "  b",
    '} from "../fixture-pkg/src/index.js";',
    'const c = await import("./fixture-lazy.js");',
    'import "./fixture-side-effect.mjs";',
    'export { d } from "./fixture-re-export.mjs";'
  ].join("\n");

  assert.deepEqual(collectRelativeSpecifiers(source), [
    "../fixture-pkg/src/index.js",
    "./fixture-lazy.js",
    "./fixture-re-export.mjs",
    "./fixture-sibling.mjs",
    "./fixture-side-effect.mjs"
  ]);
});

test("a .js specifier counts as TypeScript only when the .js twin is absent", (t) => {
  const root = fixtureRoot(t);
  const consumer = writeFixture(root, "scripts/consumer.test.mjs", "");
  writeFixture(root, "src/typed.ts", "");
  writeFixture(root, "src/plain.js", "");
  writeFixture(root, "src/both.ts", "");
  writeFixture(root, "src/both.js", "");

  assert.equal(resolvesToTypeScriptSource("../src/typed.js", consumer), true);
  assert.equal(resolvesToTypeScriptSource("../src/typed.ts", consumer), true);
  assert.equal(resolvesToTypeScriptSource("../src/plain.js", consumer), false);
  assert.equal(resolvesToTypeScriptSource("../src/both.js", consumer), false);
  assert.equal(resolvesToTypeScriptSource("../src/missing.js", consumer), false);
});

test("bare package specifiers never drag a suite onto the tsx loader", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/bare.test.mjs", 'import { x } from "@serai/core";\nimport fs from "node:fs";\n');

  assert.equal(needsTypeScriptLoader("scripts/bare.test.mjs", { root }), false);
});

test("a TypeScript test file needs the loader by its own extension", (t) => {
  const root = fixtureRoot(t);
  writeFixture(root, "scripts/typed.test.ts", "export {};\n");

  assert.equal(needsTypeScriptLoader("scripts/typed.test.ts", { root }), true);
});

test("an unreadable suite is not assumed to need the loader", (t) => {
  const root = fixtureRoot(t);

  assert.equal(needsTypeScriptLoader("scripts/absent.test.mjs", { root }), false);
});

test("the runner command the root test script must invoke is the one this module owns", () => {
  assert.equal(STANDALONE_RUNNER_COMMAND, "node scripts/run-standalone-tests.mjs");
});

test("every standalone entry in the real registry is executable by this runner", () => {
  const selection = selectStandaloneTests({ registry: loadTestRegistry() });

  assert.deepEqual(selection.missing, []);
  assert.deepEqual(selection.unrunnable, []);
  assert.ok(selection.registered.length >= 20, `standalone entries: ${selection.registered.length}`);
  assert.deepEqual(
    [...selection.plain, ...selection.typescript].sort(),
    [...selection.registered].sort()
  );
});

test("the suites that reach core TypeScript source are routed through the tsx loader", () => {
  const selection = selectStandaloneTests({ registry: loadTestRegistry() });

  // scripts/reconcile-native-tool-catalog.test.mjs imports "../packages/core/src/index.js" and
  // "./reconcile-native-tool-catalog.ts". Under plain `node --test` that is ERR_MODULE_NOT_FOUND,
  // which is how the file was proven to have never executed under any gate.
  assert.ok(
    selection.typescript.includes("scripts/reconcile-native-tool-catalog.test.mjs"),
    `tsx batch: ${JSON.stringify(selection.typescript)}`
  );
  assert.ok(!selection.plain.includes("scripts/reconcile-native-tool-catalog.test.mjs"));
});

test("the exact-migration guard suite is inside the gate the root test script runs", () => {
  const selection = selectStandaloneTests({ registry: loadTestRegistry() });

  for (const file of [
    "scripts/db-push-exact.test.mjs",
    "scripts/db-push-guarded.test.mjs",
    "scripts/db-q.test.mjs",
    "scripts/smoke-supabase-store.test.mjs"
  ]) {
    assert.ok(selection.registered.includes(file), `${file} missing from the standalone gate`);
  }
});
