import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  assertTestRegistration,
  checkGateExecutability,
  checkGateWiring,
  checkTestRegistration,
  commandExecutionTargets,
  commandRunsFile,
  discoverTrackedTests,
  discoverWorkspaces,
  EXECUTABILITY_UNVERIFIED_GATES,
  EXECUTABILITY_VERIFIED_GATES,
  globToRegExp,
  hasComputedSyntaxCheck,
  KNOWN_GATES,
  LITERAL_LIST_GATE_RUNNERS,
  loadTestRegistry,
  matchesPlaywrightDiscovery,
  matchesPytestDiscovery,
  parseWorkspaceGlobs,
  PLAYWRIGHT_GATE_RUNNERS,
  playwrightDiscoveryTree,
  pnpmScriptDelegation,
  pytestSkipsDirectory,
  readRootScripts,
  readVitestIncludeGlobs,
  readWorkspacePackageName,
  repoRoot,
  runnerNamesFile,
  SCRIPT_GATE_RUNNERS,
  scriptRunsFile,
  splitShellCommands,
  stripSyntaxOnlyChecks
} from "./check-test-registration.mjs";
import { STANDALONE_RUNNER_COMMAND } from "./run-standalone-tests.mjs";
import {
  aggregateReleaseEvidence,
  probeE2ePrerequisites,
  probeLiveDbPrerequisites,
  probePythonPrerequisites
} from "./check-test-registration-gates.mjs";

test("the real tracked test tree is completely registered and every gate can run its files", () => {
  const result = checkTestRegistration({ registry: loadTestRegistry() });
  assert.doesNotThrow(() => assertTestRegistration(result));
  assert.equal(result.summary.unregistered, 0);
  assert.equal(result.summary.unknownGateMappings, 0);
  assert.equal(result.summary.missingRegisteredFiles, 0);
  // Registration is not coverage: before this assertion existed, 8 of the 20 files registered to
  // gate "standalone" were executed by nothing, and this check reported a clean 100%.
  assert.deepEqual(result.unexecutableEntries, []);
  assert.deepEqual(result.unwiredGates, []);
});

for (const suffix of ["test.ts", "test.tsx", "spec.tsx"]) test(`sabotage: a discovered ${suffix} test omitted from the registry fails by exact path`, () => {
  const omitted = `apps/web/test/synthetic-registry-omission.${suffix}`;
  const result = checkTestRegistration({
    trackedPaths: [omitted],
    registry: { schemaVersion: 1, entries: {} }
  });

  assert.deepEqual(result.unregistered, [omitted]);
  assert.throws(
    () => assertTestRegistration(result),
    (error) => error instanceof Error && error.message.includes(omitted)
  );
});

test("fixture and generated dependency path segments are excluded", () => {
  const retained = "packages/core/test/retained.test.ts";
  const discovered = discoverTrackedTests({
    trackedPaths: [
      retained,
      "packages/core/fixtures/demo.test.ts",
      "apps/web/fixtures/demo.test.tsx",
      "apps/web/checker-fixtures/demo.spec.tsx",
      "packages/bench/battery/example/fixture/test/demo.test.mjs",
      "packages/core/__pycache__/test_demo.py",
      "node_modules/example/demo.test.ts",
      "apps/web/dist/demo.spec.ts",
      "apps/web/.next/demo.test.ts"
    ]
  });

  assert.deepEqual(discovered, [retained]);
});

test("an unknown gate name fails with the file and invalid gate", () => {
  const file = "packages/core/test/unknown-gate.test.ts";
  const result = checkTestRegistration({
    trackedPaths: [file],
    registry: { schemaVersion: 1, entries: { [file]: "mystery" } }
  });

  assert.throws(
    () => assertTestRegistration(result),
    (error) =>
      error instanceof Error &&
      error.message.includes(file) &&
      error.message.includes("mystery")
  );
});

test("sabotage: a registry row whose file no longer exists fails by exact path", () => {
  const missing = "packages/core/test/deleted-but-still-registered.test.ts";
  const result = checkTestRegistration({
    trackedPaths: [],
    registry: { schemaVersion: 1, entries: { [missing]: "package" } }
  });

  assert.throws(
    () => assertTestRegistration(result),
    (error) =>
      error instanceof Error &&
      error.message.includes("Registry entries whose files no longer exist") &&
      error.message.includes(missing)
  );
  assert.deepEqual(result.missingRegisteredFiles, [missing]);
});

test("a missing python3 prerequisite is exit 2 with one actionable line", () => {
  const lines = [];
  const status = probePythonPrerequisites({
    spawn: () => ({ error: Object.assign(new Error("missing"), { code: "ENOENT" }), status: null }),
    report: (line) => lines.push(line)
  });

  assert.equal(status, 2);
  assert.deepEqual(lines, [
    "test:python prerequisite unavailable: python3 is not available on PATH; install Python 3 and ensure python3 is executable"
  ]);
});

test("a missing pytest module is exit 2 instead of an assertion failure", () => {
  const lines = [];
  let calls = 0;
  const status = probePythonPrerequisites({
    spawn: () => ({ status: calls++ === 0 ? 0 : 1 }),
    report: (line) => lines.push(line)
  });

  assert.equal(status, 2);
  assert.deepEqual(lines, [
    "test:python prerequisite unavailable: the pytest module is not installed for python3; install it with python3 -m pip install pytest"
  ]);
});

test("a missing Playwright browser is exit 2 with the install command", () => {
  const lines = [];
  const status = probeE2ePrerequisites({
    browserExecutable: () => "/missing/chromium",
    access: () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    report: (line) => lines.push(line)
  });

  assert.equal(status, 2);
  assert.deepEqual(lines, [
    "test:e2e prerequisite unavailable: the Playwright Chromium browser is not installed; run pnpm --filter @serai/web exec playwright install chromium"
  ]);
});

test("a missing live DB env file is exit 2 without inspecting credential values", () => {
  const lines = [];
  const status = probeLiveDbPrerequisites({
    access: () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    report: (line) => lines.push(line)
  });

  assert.equal(status, 2);
  assert.deepEqual(lines, [
    "verify:db:live prerequisite unavailable: the repository .env file is missing; create .env with SUPABASE_PROJECT_REF and SUPABASE_ACCESS_TOKEN for an operator/live-DB context"
  ]);
});

test("release aggregation distinguishes assertion failure from incomplete evidence", () => {
  const incompleteLines = [];
  assert.equal(
    aggregateReleaseEvidence(["verify:full", "test:e2e"], {
      runGate: (gate) => (gate === "test:e2e" ? 2 : 0),
      report: (line) => incompleteLines.push(line)
    }),
    2
  );
  assert.deepEqual(JSON.parse(incompleteLines[0]), {
    name: "release-evidence",
    outcomeClass: "prerequisite-missing",
    status: "failed",
    exitCode: 2,
    gate: "test:e2e",
    message: "release evidence incomplete: test:e2e prerequisite unavailable"
  });

  const failureLines = [];
  assert.equal(
    aggregateReleaseEvidence(["test:python"], {
      runGate: () => 1,
      report: (line) => failureLines.push(line)
    }),
    1
  );
  assert.deepEqual(JSON.parse(failureLines[0]), {
    name: "release-evidence",
    outcomeClass: "assertion-failed",
    status: "failed",
    exitCode: 1,
    gate: "test:python",
    message: "release gate failed: test:python"
  });
});

test("sabotage: a standalone entry the runner cannot execute fails by exact path", () => {
  const unrunnable = "docs/TEST_PLAN.md";
  const result = checkTestRegistration({
    trackedPaths: [],
    registry: { schemaVersion: 1, entries: { [unrunnable]: "standalone" } }
  });

  assert.deepEqual(result.unexecutableEntries, [
    {
      file: unrunnable,
      gate: "standalone",
      reason: "node --test cannot load this extension, so the standalone runner refuses it"
    }
  ]);
  assert.throws(
    () => assertTestRegistration(result),
    (error) =>
      error instanceof Error &&
      error.message.includes("Registry entries mapped to a gate that cannot run them") &&
      error.message.includes(unrunnable)
  );
});

test("sabotage: a standalone entry with no file on disk is reported as unexecutable too", () => {
  const vanished = "scripts/vanished-from-the-standalone-gate.test.mjs";
  const result = checkTestRegistration({
    trackedPaths: [],
    registry: { schemaVersion: 1, entries: { [vanished]: "standalone" } }
  });

  assert.deepEqual(result.unexecutableEntries, [
    {
      file: vanished,
      gate: "standalone",
      reason: "the file does not exist, so the standalone runner cannot run it"
    }
  ]);
  assert.throws(() => assertTestRegistration(result), (error) => error.message.includes(vanished));
});

test("sabotage: a package entry outside every pnpm workspace fails with the reason", () => {
  // A real file that exists but sits in scripts/, which pnpm-workspace.yaml does not cover, so
  // `pnpm -r test` provably cannot reach it however the registry labels it.
  const outside = "scripts/check-test-registration.test.mjs";
  const result = checkTestRegistration({
    trackedPaths: [],
    registry: { schemaVersion: 1, entries: { [outside]: "package" } }
  });

  assert.deepEqual(result.unexecutableEntries, [
    {
      file: outside,
      gate: "package",
      reason:
        "no pnpm workspace from pnpm-workspace.yaml contains this file, so pnpm -r test cannot reach it"
    }
  ]);
  assert.throws(() => assertTestRegistration(result), (error) => error.message.includes(outside));
});

test("sabotage: a package entry no vitest include glob matches fails with the globs", () => {
  const unmatched = "packages/core/src/index.ts";
  const result = checkTestRegistration({
    trackedPaths: [],
    registry: { schemaVersion: 1, entries: { [unmatched]: "package" } }
  });

  assert.equal(result.unexecutableEntries.length, 1);
  assert.equal(result.unexecutableEntries[0].file, unmatched);
  assert.equal(result.unexecutableEntries[0].gate, "package");
  assert.match(
    result.unexecutableEntries[0].reason,
    /no vitest include glob in packages\/core\/vitest\.config\.ts matches src\/index\.ts \(globs: test\/\*\*\/\*\.test\.ts\)/u
  );
  assert.throws(() => assertTestRegistration(result), (error) => error.message.includes(unmatched));
});

test("a gate whose runner no script invokes fails even with a perfect registry", () => {
  const unwired = checkGateWiring({
    scripts: { test: "node scripts/check-package-manager.mjs && pnpm -r test" }
  });

  assert.equal(unwired.length, 1);
  assert.equal(unwired[0].gate, "standalone");
  assert.ok(
    unwired[0].reason.startsWith('package.json script "test" must invoke ') &&
      unwired[0].reason.includes(STANDALONE_RUNNER_COMMAND),
    `reason must name the script and the runner, got: ${unwired[0].reason}`
  );
  assert.deepEqual(
    checkGateWiring({
      scripts: { test: `node scripts/check-package-manager.mjs && ${STANDALONE_RUNNER_COMMAND} && pnpm -r test` }
    }),
    []
  );
  assert.deepEqual(checkGateWiring({ scripts: {} }).map(({ gate }) => gate), ["standalone"]);
});

test("sabotage: an invocation that runs no suite or swallows its verdict is not wiring", () => {
  // Every one of these contains the runner command verbatim, so a substring test calls the gate
  // wired while it executes nothing or enforces nothing — the exact lie this gate exists to remove.
  const neutralized = {
    "--list prints the selection and runs no suite": `${STANDALONE_RUNNER_COMMAND} --list && pnpm -r test`,
    "|| true discards the verdict": `${STANDALONE_RUNNER_COMMAND} || true && pnpm -r test`,
    "; lets a failure pass": `${STANDALONE_RUNNER_COMMAND}; pnpm -r test`,
    "|| makes the run conditional": `false || ${STANDALONE_RUNNER_COMMAND} && pnpm -r test`
  };

  for (const [label, command] of Object.entries(neutralized)) {
    assert.deepEqual(
      checkGateWiring({ scripts: { test: command } }).map(({ gate }) => gate),
      ["standalone"],
      `expected the standalone gate to read as unwired: ${label}`
    );
  }

  // The honest shapes still pass: chained in the middle, and as the final command.
  assert.deepEqual(checkGateWiring({ scripts: { test: STANDALONE_RUNNER_COMMAND } }), []);
  assert.deepEqual(
    checkGateWiring({ scripts: { test: `pnpm lint && ${STANDALONE_RUNNER_COMMAND}` } }),
    []
  );
});

test("literal-list runners name a file by repo path, or workspace path plus package name", () => {
  const fast = readFileSync(resolve(repoRoot, "scripts", "quality-fast.mjs"), "utf8");

  // Repo-relative form, as in `node scripts/check-test-registration.mjs`.
  assert.equal(runnerNamesFile(fast, "scripts/check-test-registration.mjs"), true);
  // Workspace-relative form, as in `--filter @serai/core test -- test/ci-workflow.test.ts`.
  assert.equal(runnerNamesFile(fast, "packages/core/test/ci-workflow.test.ts"), true);
  // A real file in the same workspace that the runner never names.
  assert.equal(runnerNamesFile(fast, "packages/core/test/graph.test.ts"), false);
  // Outside every workspace and unnamed.
  assert.equal(runnerNamesFile(fast, "scripts/db-push-exact.test.mjs"), false);
  // The workspace-relative path alone is not proof: the runner must name that workspace too.
  assert.equal(
    runnerNamesFile(
      "pnpm --filter @serai/cli test -- test/ci-workflow.test.ts",
      "packages/core/test/ci-workflow.test.ts"
    ),
    false
  );
  assert.equal(readWorkspacePackageName("packages/core"), "@serai/core");
  assert.equal(readWorkspacePackageName("scripts"), null);
});

test("sabotage: an entry relabelled into a literal-list gate its runner never names goes red", () => {
  // Relabelling is the remaining way a registered file goes dark: the checker stays green, no
  // runner executes it, and the registry still reports 100% registered.
  const relabelled = "scripts/db-push-exact.test.mjs";

  for (const [gate, runner] of Object.entries(LITERAL_LIST_GATE_RUNNERS)) {
    const result = checkTestRegistration({
      trackedPaths: [],
      registry: { schemaVersion: 1, entries: { [relabelled]: gate } }
    });

    assert.deepEqual(result.unexecutableEntries, [
      {
        file: relabelled,
        gate,
        reason: `${runner} does not name this file, so the ${gate} gate cannot run it`
      }
    ]);
    assert.throws(
      () => assertTestRegistration(result),
      (error) => error instanceof Error && error.message.includes(relabelled) && error.message.includes(runner)
    );
  }
});

test("literal-list gates are verified, and every one of their real entries is named", () => {
  assert.deepEqual(
    Object.keys(LITERAL_LIST_GATE_RUNNERS).sort(),
    ["db-live", "fast"],
    "the literal-list gates must stay executability-verified, not drift back to a written reason"
  );
  for (const gate of Object.keys(LITERAL_LIST_GATE_RUNNERS)) {
    assert.ok(
      EXECUTABILITY_VERIFIED_GATES.includes(gate),
      `${gate} has a mechanical proof, so it must not sit in EXECUTABILITY_UNVERIFIED_GATES`
    );
  }

  const entries = loadTestRegistry().entries;
  for (const [gate, runner] of Object.entries(LITERAL_LIST_GATE_RUNNERS)) {
    const files = Object.keys(entries).filter((file) => entries[file] === gate);
    assert.ok(files.length > 0, `${gate} must have registry entries for this proof to mean anything`);
    const source = readFileSync(resolve(repoRoot, runner), "utf8");
    for (const file of files) {
      assert.equal(runnerNamesFile(source, file), true, `${runner} does not name ${file}`);
    }
  }
});

test("node --check is a syntax check, so a --check-only mention is never execution proof", () => {
  const checkedOnly = 'run("node", ["--check", "scripts/only-parsed.test.mjs"]);';
  assert.equal(runnerNamesFile(checkedOnly, "scripts/only-parsed.test.mjs"), false);
  assert.equal(stripSyntaxOnlyChecks(checkedOnly).includes("scripts/only-parsed.test.mjs"), false);
  // Blanking preserves length, so every other offset in the source stays where it was.
  assert.equal(stripSyntaxOnlyChecks(checkedOnly).length, checkedOnly.length);

  // The shell spelling of the same lie, and node's short form.
  assert.equal(
    runnerNamesFile("node --check scripts/only-parsed.test.mjs", "scripts/only-parsed.test.mjs"),
    false
  );
  assert.equal(
    runnerNamesFile("node -c scripts/only-parsed.test.mjs", "scripts/only-parsed.test.mjs"),
    false
  );

  // A trailing --check is the SCRIPT's own flag and governs no argument, so the run still counts.
  assert.equal(
    runnerNamesFile(
      'run("node", ["scripts/surface-parity-inventory.mjs", "--check"]);',
      "scripts/surface-parity-inventory.mjs"
    ),
    true
  );
  assert.equal(
    runnerNamesFile(
      "node scripts/surface-parity-inventory.mjs --check",
      "scripts/surface-parity-inventory.mjs"
    ),
    true
  );

  // A file that is both checked and executed stays proven — the real quality-fast.mjs shape.
  assert.equal(
    runnerNamesFile('run("node", ["--check", "scripts/x.mjs"]);\nrun("node", ["scripts/x.mjs"]);', "scripts/x.mjs"),
    true
  );

  // Look-alike flags are not node's --check and must not blank the argument after them.
  assert.equal(runnerNamesFile('run("node", ["--check-leaks", "scripts/x.mjs"]);', "scripts/x.mjs"), true);
  assert.equal(runnerNamesFile('run("node", ["--check=strict", "scripts/x.mjs"]);', "scripts/x.mjs"), true);

  // `-c` is node's short --check, but it is also half the CLI world's --config. This strip reads
  // raw source rather than argv, so the short form only counts where node is visibly the program;
  // otherwise a `vitest -c <config>` would blank the rest of that command and report a file the
  // gate really does run as unexecutable.
  assert.equal(runnerNamesFile('run("node", ["-c", "scripts/x.mjs"]);', "scripts/x.mjs"), false);
  assert.equal(runnerNamesFile("/usr/bin/node -c scripts/x.mjs", "scripts/x.mjs"), false);
  assert.equal(
    runnerNamesFile('run("vitest", ["-c", "vitest.config.ts", "test/x.test.ts"]);', "test/x.test.ts"),
    true
  );
  assert.equal(runnerNamesFile("pytest -c setup.cfg tests/x_test.py", "tests/x_test.py"), true);
});

test("a --check governs the rest of its array or command, not just the next token", () => {
  // A node flag between --check and the path still runs nothing in the path, so blanking only the
  // token right after the flag would have counted a syntax check as a run.
  const spaced = 'run("node", ["--check", "--experimental-vm-modules", "scripts/foo.test.mjs"]);';
  assert.equal(runnerNamesFile(spaced, "scripts/foo.test.mjs"), false);
  assert.equal(stripSyntaxOnlyChecks(spaced).includes("scripts/foo.test.mjs"), false);
  assert.equal(stripSyntaxOnlyChecks(spaced).length, spaced.length);
  assert.equal(
    runnerNamesFile("node --check --experimental-vm-modules scripts/foo.test.mjs", "scripts/foo.test.mjs"),
    false
  );

  // The span stops at the end of the enclosing array: a second, executing invocation still counts.
  const both = 'run("node", ["--check", "scripts/x.mjs"]);\nrun("node", ["scripts/x.mjs"]);';
  assert.equal(runnerNamesFile(both, "scripts/x.mjs"), true);
  // And at the end of the enclosing shell command, in either spelling.
  assert.equal(runnerNamesFile("node --check scripts/x.mjs && node scripts/x.mjs", "scripts/x.mjs"), true);
  assert.equal(runnerNamesFile("node --check scripts/x.mjs\nnode scripts/x.mjs", "scripts/x.mjs"), true);
  assert.equal(runnerNamesFile("node --check scripts/x.mjs scripts/y.mjs", "scripts/y.mjs"), false);

  // A multi-line array literal is one argument list, so the newline inside it is not a boundary.
  const multiline = 'run("node", [\n  "--check",\n  "scripts/x.mjs"\n]);';
  assert.equal(runnerNamesFile(multiline, "scripts/x.mjs"), false);

  // A trailing --check still governs nothing, so the run it belongs to still counts.
  assert.equal(
    runnerNamesFile('run("node", ["scripts/surface-parity-inventory.mjs", "--check"]);', "scripts/surface-parity-inventory.mjs"),
    true
  );
});

test("a runner that --checks a computed list proves nothing by mention", () => {
  // The natural refactor of a column of identical --check lines: the paths move into a list, and a
  // mention can no longer tell a checked list apart from an executed one.
  const looped = 'const FILES = ["scripts/foo.test.mjs"];\nfor (const f of FILES) run("node", ["--check", f]);';
  assert.equal(hasComputedSyntaxCheck(looped), true);
  assert.equal(runnerNamesFile(looped, "scripts/foo.test.mjs"), false);
  assert.equal(hasComputedSyntaxCheck('for (const f of FILES) { run("node", ["--check", f]); }'), true);
  assert.equal(hasComputedSyntaxCheck('run("node", ["--check", `${dir}/x.mjs`]);'), true);
  assert.equal(hasComputedSyntaxCheck('node --check "$FILE"'), true);

  // A written path is not computed, in either spelling, and neither is a bare trailing flag.
  assert.equal(hasComputedSyntaxCheck('run("node", ["--check", "scripts/x.mjs"]);'), false);
  assert.equal(hasComputedSyntaxCheck("node --check scripts/x.mjs"), false);
  assert.equal(hasComputedSyntaxCheck('run("node", ["scripts/x.mjs", "--check"]);'), false);
  assert.equal(hasComputedSyntaxCheck('run("node", ["--check", "--experimental-vm-modules", "a/b.mjs"]);'), false);

  // The real literal-list runners are written out, so today's proofs stand.
  for (const runner of Object.values(LITERAL_LIST_GATE_RUNNERS)) {
    assert.equal(
      hasComputedSyntaxCheck(readFileSync(resolve(repoRoot, runner), "utf8")),
      false,
      `${runner} must keep its --check targets written out for the mention proof to mean anything`
    );
  }
});

test("sabotage: a literal-list runner that computes its --check targets fails its gate closed", () => {
  const file = "scripts/check-test-registration.mjs";
  const registry = { schemaVersion: 1, entries: { [file]: "fast" } };
  const root = mkdtempSync(join(tmpdir(), "serai-computed-check-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
    writeFileSync(join(root, "scripts", file.slice("scripts/".length)), "", "utf8");
    writeFileSync(
      join(root, "scripts", "quality-fast.mjs"),
      `const FILES = ["${file}"];\nfor (const f of FILES) run("node", ["--check", f]);\n`,
      "utf8"
    );
    assert.deepEqual(checkGateExecutability({ registry, root, selection: { missing: [], unrunnable: [] } }).unexecutable, [
      {
        file,
        gate: "fast",
        reason:
          "scripts/quality-fast.mjs node --checks a computed list, so naming a file in it no longer proves the fast gate runs it"
      }
    ]);

    // Written out and executed, the same entry passes: the reason is the indirection, not the name.
    writeFileSync(
      join(root, "scripts", "quality-fast.mjs"),
      `run("node", ["--check", "${file}"]);\nrun("node", ["${file}"]);\n`,
      "utf8"
    );
    assert.deepEqual(
      checkGateExecutability({ registry, root, selection: { missing: [], unrunnable: [] } }).unexecutable,
      []
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sabotage: a fast-gate entry quality-fast.mjs only syntax-checks is reported unexecutable", () => {
  // scripts/quality-lib.mjs is parsed by the fast gate and executed by nothing in it, so
  // registering it there would have been a green check over a file no gate runs.
  const checkedOnly = "scripts/quality-lib.mjs";
  const executed = "scripts/check-test-registration.mjs";
  const fast = readFileSync(resolve(repoRoot, "scripts", "quality-fast.mjs"), "utf8");
  const syntaxRunner = readFileSync(resolve(repoRoot, "scripts", "check-javascript-syntax.mjs"), "utf8");
  assert.ok(
    fast.includes('"scripts/check-javascript-syntax.mjs"') && syntaxRunner.includes(`"${checkedOnly}"`),
    "fixture drift: the fast gate no longer syntax-checks scripts/quality-lib.mjs"
  );
  assert.ok(
    syntaxRunner.includes(`"${executed}"`) && fast.includes(`["${executed}"]`),
    "fixture drift: scripts/quality-fast.mjs must both syntax-check and execute the registration checker"
  );

  const result = checkTestRegistration({
    trackedPaths: [],
    registry: { schemaVersion: 1, entries: { [checkedOnly]: "fast" } }
  });
  assert.deepEqual(result.unexecutableEntries, [
    {
      file: checkedOnly,
      gate: "fast",
      reason: "scripts/quality-fast.mjs does not name this file, so the fast gate cannot run it"
    }
  ]);
  assert.throws(() => assertTestRegistration(result), (error) => error.message.includes(checkedOnly));

  // The contrast case: the same runner also RUNS the checker, so that entry stays covered.
  assert.deepEqual(
    checkTestRegistration({
      trackedPaths: [],
      registry: { schemaVersion: 1, entries: { [executed]: "fast" } }
    }).unexecutableEntries,
    []
  );
});

test("a package.json script splits into the argument vectors it actually spawns", () => {
  assert.deepEqual(
    splitShellCommands("node a.mjs && python3 -m pytest tests/ && vitest run test/x.test.ts"),
    [
      ["node", "a.mjs"],
      ["python3", "-m", "pytest", "tests/"],
      ["vitest", "run", "test/x.test.ts"]
    ]
  );
  assert.deepEqual(splitShellCommands('node --test "a b.test.mjs"'), [["node", "--test", "a b.test.mjs"]]);
  assert.deepEqual(splitShellCommands("a || b | c & d"), []);
  assert.deepEqual(splitShellCommands("   "), []);
  assert.deepEqual(splitShellCommands(""), []);
});

test("only an executing runner shape yields execution targets", () => {
  const empty = { exact: [], globs: [], pytestPaths: [] };
  const table = [
    [["node", "scripts/x.mjs", "--check"], { ...empty, runner: "node", exact: ["scripts/x.mjs"] }],
    // node --check parses and exits: understood, but it executes nothing.
    [["node", "--check", "scripts/x.mjs"], { ...empty, runner: "node --check" }],
    [["node", "-c", "scripts/x.mjs"], { ...empty, runner: "node --check" }],
    [
      ["node", "--test", "a.test.mjs", "b.test.mjs"],
      { ...empty, runner: "node --test", exact: ["a.test.mjs", "b.test.mjs"] }
    ],
    [["node", "--import", "tsx", "--test", "a.test.mts"], { ...empty, runner: "node --test", exact: ["a.test.mts"] }],
    [
      ["node", "--env-file-if-exists=.env", "scripts/x.mjs", "later-arg"],
      null // env files may set NODE_OPTIONS and suppress execution
    ],
    [["python3", "-m", "unittest", "a/b_test.py"], { ...empty, runner: "python -m unittest", exact: ["a/b_test.py"] }],
    // `discover` walks a tree by pattern; its positionals are a subcommand and option values, not
    // entry points, so reading them as paths would have "proven" a file named discover.
    [["python3", "-m", "unittest", "discover", "-s", "tests"], null],
    [["python3", "-m", "unittest", "discover"], null],
    [["python3", "-m", "pytest", "-q", "tests/"], { ...empty, runner: "pytest", pytestPaths: ["tests/"] }],
    [["pytest", "-k", "bridge", "tests/"], null],
    [["vitest", "run", "test/x.test.ts"], { ...empty, runner: "vitest", globs: ["test/x.test.ts"] }],
    // Not understood: proves nothing rather than passing on a guess.
    [["python3", "-m", "flask", "run"], null],
    [["pnpm", "--filter", "@serai/web", "test:e2e"], null],
    [["playwright", "test"], null],
    [["node", "--check"], null],
    [[], null]
  ];

  for (const [argv, expected] of table) {
    assert.deepEqual(commandExecutionTargets(argv), expected, `unexpected targets for: ${argv.join(" ")}`);
  }
});

test("pytest aimed at a directory proves only the names pytest collects there", () => {
  for (const collected of ["test_alpha.py", "beta_test.py", "suite/test_alpha.py"]) {
    assert.equal(matchesPytestDiscovery(collected), true, `pytest collects ${collected}`);
  }
  for (const ignored of ["conftest.py", "helper.py", "alpha.py", "test_alpha.mjs", "suite/test_alpha/x.py"]) {
    assert.equal(matchesPytestDiscovery(ignored), false, `pytest does not collect ${ignored}`);
  }

  const root = mkdtempSync(join(tmpdir(), "serai-pytest-gate-"));
  try {
    mkdirSync(join(root, "suite"), { recursive: true });
    for (const name of ["test_alpha.py", "beta_test.py", "conftest.py", "helper.py"]) {
      writeFileSync(join(root, "suite", name), "", "utf8");
    }
    // No trailing slash: the directory is resolved against the root, not guessed.
    const directory = ["python3", "-m", "pytest", "suite"];
    assert.equal(commandRunsFile(directory, "suite/test_alpha.py", { root }), true);
    assert.equal(commandRunsFile(directory, "suite/beta_test.py", { root }), true);
    assert.equal(commandRunsFile(directory, "suite/conftest.py", { root }), false);
    assert.equal(commandRunsFile(directory, "suite/helper.py", { root }), false);
    assert.equal(commandRunsFile(directory, "other/test_alpha.py", { root }), false);

    // A trailing slash is a directory on its face and needs no filesystem.
    assert.equal(
      commandRunsFile(["pytest", "suite/"], "suite/test_alpha.py", { root: join(root, "absent") }),
      true
    );
    // A path that is neither slash-terminated nor a directory on disk proves only itself.
    const file = ["pytest", "suite/test_alpha.py"];
    assert.equal(commandRunsFile(file, "suite/test_alpha.py", { root }), true);
    assert.equal(commandRunsFile(file, "suite/beta_test.py", { root }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a working-directory change invalidates every path after it, not the ones before", () => {
  const runs = "node --test scripts/foo.test.mjs";
  assert.equal(scriptRunsFile(runs, "scripts/foo.test.mjs"), true);

  // After a cd the same repo-relative string resolves somewhere else, so it proves nothing.
  for (const mover of ["cd apps", "pushd apps", "popd", "chdir apps"]) {
    assert.equal(
      scriptRunsFile(`${mover} && ${runs}`, "scripts/foo.test.mjs"),
      false,
      `${mover} must invalidate the commands after it`
    );
    // A command that already ran in the original directory still counts.
    assert.equal(scriptRunsFile(`${runs} && ${mover}`, "scripts/foo.test.mjs"), true);
  }
});

test("pytest does not recurse into its norecursedirs, so a file under one is not collected", () => {
  for (const skipped of ["build", "dist", "node_modules", "venv", "CVS", "_darcs", "{arch}", ".tox", "pkg.egg"]) {
    assert.equal(pytestSkipsDirectory(skipped), true, `pytest does not recurse into ${skipped}`);
  }
  for (const walked of ["suite", "tests", "serai_hermes", "build_tools", "egg"]) {
    assert.equal(pytestSkipsDirectory(walked), false, `pytest recurses into ${walked}`);
  }

  const root = mkdtempSync(join(tmpdir(), "serai-pytest-norecurse-"));
  try {
    for (const directory of ["suite", "suite/build", "suite/.tox", "suite/nested"]) {
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(join(root, directory, "test_alpha.py"), "", "utf8");
    }
    const directory = ["python3", "-m", "pytest", "suite"];
    assert.equal(commandRunsFile(directory, "suite/test_alpha.py", { root }), true);
    assert.equal(commandRunsFile(directory, "suite/nested/test_alpha.py", { root }), true);
    assert.equal(commandRunsFile(directory, "suite/build/test_alpha.py", { root }), false);
    assert.equal(commandRunsFile(directory, "suite/.tox/test_alpha.py", { root }), false);
    // Named directly rather than reached by recursion, pytest does collect it.
    assert.equal(
      commandRunsFile(["pytest", "suite/build/test_alpha.py"], "suite/build/test_alpha.py", { root }),
      true
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("script-backed gates are verified, and every one of their real entries is executed", () => {
  assert.ok(
    Object.keys(SCRIPT_GATE_RUNNERS).length > 0,
    "a script-backed gate must exist for this proof to mean anything"
  );
  for (const gate of Object.keys(SCRIPT_GATE_RUNNERS)) {
    assert.ok(KNOWN_GATES.includes(gate), `${gate} must be a known gate`);
    assert.ok(
      EXECUTABILITY_VERIFIED_GATES.includes(gate),
      `${gate} has a mechanical proof, so it must not sit in EXECUTABILITY_UNVERIFIED_GATES`
    );
    assert.equal(Object.hasOwn(EXECUTABILITY_UNVERIFIED_GATES, gate), false);
  }

  const scripts = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")).scripts;
  const entries = loadTestRegistry().entries;
  for (const [gate, script] of Object.entries(SCRIPT_GATE_RUNNERS)) {
    const files = Object.keys(entries).filter((file) => entries[file] === gate);
    assert.ok(files.length > 0, `${gate} must have registry entries for this proof to mean anything`);
    for (const file of files) {
      assert.equal(
        scriptRunsFile(scripts[script], file),
        true,
        `package.json script "${script}" does not execute ${file}`
      );
    }
  }
});

test("sabotage: a file relabelled into a script-backed gate that never runs it goes red", () => {
  const relabelled = {
    // A .mjs suite the python gate cannot collect however the registry labels it.
    "scripts/db-push-exact.test.mjs": "python",
    // Inside the pytest tree, but not a name pytest collects.
    "integrations/hermes/serai-hermes/tests/conftest.py": "python",
    // A real .py file outside every path test:python names.
    "integrations/hermes/serai-hermes/serai_bridge.py": "python",
    // A vitest suite the release aggregation never names.
    "packages/core/test/graph.test.ts": "release"
  };

  for (const [file, gate] of Object.entries(relabelled)) {
    const script = SCRIPT_GATE_RUNNERS[gate];
    const result = checkTestRegistration({
      trackedPaths: [],
      registry: { schemaVersion: 1, entries: { [file]: gate } }
    });

    assert.deepEqual(result.unexecutableEntries, [
      {
        file,
        gate,
        reason: `no command in package.json script "${script}" executes this file, so the ${gate} gate cannot run it`
      }
    ]);
    assert.throws(
      () => assertTestRegistration(result),
      (error) =>
        error instanceof Error && error.message.includes(file) && error.message.includes(script)
    );
  }
});

test("sabotage: a script-backed gate whose package.json script vanished fails by gate and file", () => {
  const file = "apps/cli/test/hermes_host_capability_probe_test.py";
  const registry = { schemaVersion: 1, entries: { [file]: "python" } };
  const reason = 'package.json has no "test:python" script, so the python gate has no runner';

  for (const scripts of [{}, { "test:python": "" }, { "test:python": "   " }]) {
    assert.deepEqual(
      checkGateExecutability({ registry, scripts }).unexecutable,
      [{ file, gate: "python", reason }],
      `a ${JSON.stringify(scripts)} script table must not be read as coverage`
    );
  }

  // And the honest table still passes with the same registry.
  const scripts = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")).scripts;
  assert.deepEqual(checkGateExecutability({ registry, scripts }).unexecutable, []);
});

test("the e2e gate is proven by following its root script to Playwright's own discovery", () => {
  for (const gate of Object.keys(PLAYWRIGHT_GATE_RUNNERS)) {
    assert.ok(KNOWN_GATES.includes(gate), `${gate} must be a known gate`);
    assert.ok(
      EXECUTABILITY_VERIFIED_GATES.includes(gate),
      `${gate} has a mechanical proof, so it must not sit in EXECUTABILITY_UNVERIFIED_GATES`
    );
    assert.equal(Object.hasOwn(EXECUTABILITY_UNVERIFIED_GATES, gate), false);
  }
  assert.ok(
    Object.keys(PLAYWRIGHT_GATE_RUNNERS).length > 0,
    "a Playwright-backed gate must exist for this proof to mean anything"
  );

  // Playwright's default testMatch: **/*.@(spec|test).?(c|m)[jt]s?(x).
  for (const collected of ["a.spec.ts", "a.test.tsx", "a.spec.mjs", "a.test.cts", "e2e/deep.spec.js"]) {
    assert.equal(matchesPlaywrightDiscovery(collected), true, `Playwright collects ${collected}`);
  }
  for (const ignored of ["helpers.ts", "fixtures.spec.py", "a.spec.json", "spec.ts", "a.test.ts.map"]) {
    assert.equal(matchesPlaywrightDiscovery(ignored), false, `Playwright does not collect ${ignored}`);
  }

  // The real chain: root test:e2e -> pnpm --filter @serai/web test:e2e -> playwright test ->
  // apps/web/playwright.config.ts testDir.
  const scripts = readRootScripts({});
  const resolved = playwrightDiscoveryTree(scripts[PLAYWRIGHT_GATE_RUNNERS.e2e]);
  assert.equal(resolved.reason, undefined, `the real e2e chain must resolve: ${resolved.reason}`);
  assert.equal(resolved.tree, "apps/web/e2e");
  assert.equal(resolved.config, "apps/web/playwright.config.ts");

  const entries = loadTestRegistry().entries;
  const files = Object.keys(entries).filter((file) => entries[file] === "e2e");
  assert.ok(files.length > 0, "the e2e gate must have registry entries for this proof to mean anything");
  for (const file of files) {
    assert.ok(file.startsWith(`${resolved.tree}/`), `${file} is outside ${resolved.tree}`);
    assert.equal(matchesPlaywrightDiscovery(file), true, `Playwright does not collect ${file}`);
  }
});

test("sabotage: a file relabelled into the e2e gate that Playwright never collects goes red", () => {
  const relabelled = [
    // A vitest suite in another workspace entirely.
    "packages/core/test/graph.test.ts",
    // A standalone .mjs suite: the right repo, the wrong tree.
    "scripts/db-push-exact.test.mjs",
    // Inside the Playwright tree, but not a name its default testMatch collects.
    "apps/web/e2e/helpers.ts"
  ];

  for (const file of relabelled) {
    const result = checkTestRegistration({
      trackedPaths: [],
      registry: { schemaVersion: 1, entries: { [file]: "e2e" } }
    });
    assert.deepEqual(result.unexecutableEntries, [
      {
        file,
        gate: "e2e",
        reason: "Playwright collects apps/web/e2e for the e2e gate, and it does not collect this file"
      }
    ]);
    assert.throws(
      () => assertTestRegistration(result),
      (error) =>
        error instanceof Error && error.message.includes(file) && error.message.includes("e2e")
    );
  }

  // The contrast case: the real entry sits in the tree under a collected name and stays covered.
  assert.deepEqual(
    checkTestRegistration({
      trackedPaths: [],
      registry: { schemaVersion: 1, entries: { "apps/web/e2e/inbox-settings.spec.ts": "e2e" } }
    }).unexecutableEntries,
    []
  );
});

test("a pnpm hand-off is read only in the one shape whose destination is unambiguous", () => {
  assert.deepEqual(pnpmScriptDelegation(["pnpm", "--filter", "@serai/web", "test:e2e"]), {
    filter: "@serai/web",
    script: "test:e2e"
  });
  assert.deepEqual(pnpmScriptDelegation(["pnpm", "--filter=@serai/web", "run", "test:e2e"]), {
    filter: "@serai/web",
    script: "test:e2e"
  });
  assert.deepEqual(pnpmScriptDelegation(["pnpm", "-F", "@serai/web", "test:e2e"]), {
    filter: "@serai/web",
    script: "test:e2e"
  });
  for (const argv of [
    // No filter: the destination workspace is unknown.
    ["pnpm", "-r", "--workspace-concurrency=1", "test"],
    // Not a script hand-off at all.
    ["pnpm", "--filter", "@serai/web", "exec", "playwright", "test"],
    // Two scripts: which one owns the gate is a guess.
    ["pnpm", "--filter", "@serai/web", "test", "test:e2e"],
    ["playwright", "test"],
    []
  ]) {
    assert.equal(pnpmScriptDelegation(argv), null, `must prove nothing: ${argv.join(" ")}`);
  }
});

test("the Playwright proof fails closed on every hop of the chain it cannot read", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-playwright-gate-"));
  try {
    const workspaces = ["web", "nopw"];
    mkdirSync(join(root, "web", "e2e"), { recursive: true });
    mkdirSync(join(root, "nopw"), { recursive: true });
    writeFileSync(
      join(root, "web", "package.json"),
      JSON.stringify({ name: "@fixture/web", scripts: { "test:e2e": "playwright test", other: "vitest run" } }),
      "utf8"
    );
    writeFileSync(join(root, "nopw", "package.json"), JSON.stringify({ name: "@fixture/nopw" }), "utf8");
    const configPath = join(root, "web", "playwright.config.ts");
    writeFileSync(configPath, 'export default { testDir: "./e2e" };\n', "utf8");

    const honest = "pnpm --filter @fixture/web test:e2e";
    assert.deepEqual(playwrightDiscoveryTree(honest, { root, workspaces }), {
      tree: "web/e2e",
      config: "web/playwright.config.ts"
    });

    const brokenChains = [
      ["", /root script is empty/u],
      // No hand-off, and two hand-offs, are both unreadable destinations.
      ["playwright test", /holds 0 `pnpm --filter/u],
      ["pnpm --filter @fixture/web test:e2e && pnpm --filter @fixture/web other", /holds 2 `pnpm --filter/u],
      ["pnpm --filter @fixture/absent test:e2e", /no pnpm workspace is named @fixture\/absent/u],
      ["pnpm --filter @fixture/nopw test:e2e", /nopw\/package\.json has no "test:e2e" script/u],
      // The workspace script exists but does not end at a whole-tree Playwright run.
      ["pnpm --filter @fixture/web other", /does not run `playwright test` over the whole tree/u]
    ];
    for (const [command, expected] of brokenChains) {
      const result = playwrightDiscoveryTree(command, { root, workspaces });
      assert.equal(result.tree, undefined, `must not resolve a tree for: ${command}`);
      assert.match(result.reason, expected);
    }

    // A path filter after `test` runs a subset, so the config's testDir would overstate coverage.
    writeFileSync(
      join(root, "web", "package.json"),
      JSON.stringify({ name: "@fixture/web", scripts: { "test:e2e": "playwright test e2e/smoke.spec.ts" } }),
      "utf8"
    );
    assert.match(
      playwrightDiscoveryTree(honest, { root, workspaces }).reason,
      /does not run `playwright test` over the whole tree/u
    );
    writeFileSync(
      join(root, "web", "package.json"),
      JSON.stringify({ name: "@fixture/web", scripts: { "test:e2e": "playwright test --project=chromium" } }),
      "utf8"
    );
    assert.match(playwrightDiscoveryTree(honest, { root, workspaces }).reason, /does not run/u);

    writeFileSync(join(root, "web", "package.json"), JSON.stringify({ name: "@fixture/web", scripts: { "test:e2e": "playwright test" } }));

    // An override of Playwright's default collection cannot be evaluated here, so it fails closed.
    for (const [source, expected] of [
      ['export default { testDir: "./e2e", testMatch: "**/*.e2e.ts" };\n', /sets testMatch/u],
      ['export default { testDir: "./e2e", testIgnore: "**/skip.spec.ts" };\n', /sets testIgnore/u],
      ['export default { testDir: "./e2e", projects: [{ testDir: "./other" }] };\n', /declares 2 literal testDir values/u],
      ["export default { timeout: 1 };\n", /declares 0 literal testDir values/u],
      ['export default { testDir: process.env.DIR ?? "" };\n', /declares 0 literal testDir values/u]
    ]) {
      writeFileSync(configPath, source, "utf8");
      const result = playwrightDiscoveryTree(honest, { root, workspaces });
      assert.equal(result.tree, undefined, `must not resolve a tree for config: ${source}`);
      assert.match(result.reason, expected);
    }

    rmSync(configPath);
    assert.match(
      playwrightDiscoveryTree(honest, { root, workspaces }).reason,
      /web has no Playwright config/u
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sabotage: an e2e gate whose root script stops reaching Playwright fails by gate and file", () => {
  const file = "apps/web/e2e/inbox-settings.spec.ts";
  const registry = { schemaVersion: 1, entries: { [file]: "e2e" } };

  assert.deepEqual(
    checkGateExecutability({ registry, scripts: {} }).unexecutable,
    [
      {
        file,
        gate: "e2e",
        reason: 'package.json has no "test:e2e" script, so the e2e gate has no runner'
      }
    ]
  );
  assert.deepEqual(
    checkGateExecutability({ registry, scripts: { "test:e2e": "echo skipped" } }).unexecutable,
    [
      {
        file,
        gate: "e2e",
        reason:
          "the root script holds 0 `pnpm --filter <package> <script>` hand-offs, so the Playwright run it reaches cannot be read, so the e2e gate cannot be proven to run this file"
      }
    ]
  );

  // And the honest table still passes with the same registry.
  const scripts = readRootScripts({});
  assert.deepEqual(checkGateExecutability({ registry, scripts }).unexecutable, []);
});

test("every known gate is either executability-verified or carries a recorded reason", () => {
  const unverified = Object.keys(EXECUTABILITY_UNVERIFIED_GATES);
  const classified = [...EXECUTABILITY_VERIFIED_GATES, ...unverified].sort();

  assert.deepEqual(classified, [...KNOWN_GATES].sort());
  assert.equal(new Set(classified).size, classified.length);
  for (const [gate, reason] of Object.entries(EXECUTABILITY_UNVERIFIED_GATES)) {
    assert.ok(reason.length > 40, `${gate} needs a real reason, got: ${reason}`);
  }
});

test("glob translation matches vitest include and pnpm workspace shapes exactly", () => {
  const vitest = globToRegExp("test/**/*.test.ts");
  assert.equal(vitest.test("test/store.test.ts"), true);
  assert.equal(vitest.test("test/api-dashboards/envelope.test.ts"), true);
  assert.equal(vitest.test("test/a/b/c/deep.test.ts"), true);
  assert.equal(vitest.test("test/store.test.mjs"), false);
  assert.equal(vitest.test("src/store.test.ts"), false);
  assert.equal(vitest.test("test/store.ts"), false);

  // Dot-directories and dotfiles MATCH, because vitest globs with `dot: true` and so collects
  // them. Verified by running `vitest list` (3.2.7, the pinned build) against a fixture holding
  // `test/.dotfile.test.ts`, `test/.hidden/x.test.ts` and `test/plain/y.test.ts`: all three were
  // collected. A guard that refused these would report a runnable file `unexecutable`.
  assert.equal(vitest.test("test/.hidden/x.test.ts"), true);
  assert.equal(vitest.test("test/a/.hidden/x.test.ts"), true);
  assert.equal(vitest.test("test/.dotfile.test.ts"), true);
  assert.equal(vitest.test("test/a/.dotfile.test.ts"), true);

  const workspace = globToRegExp("apps/*");
  assert.equal(workspace.test("apps/web"), true);
  assert.equal(workspace.test("apps/web/nested"), false);
  assert.equal(workspace.test("packages/core"), false);
  assert.equal(workspace.test("apps/.hidden"), true);

  // A dot inside a segment is an ordinary character too, so a mid-segment wildcard matches it.
  assert.equal(globToRegExp("a*b/c").test("a.b/c"), true);
  assert.equal(globToRegExp("t?st/x").test("t.st/x"), true);

  // Regex metacharacters in a literal segment stay literal.
  assert.equal(globToRegExp("a.b/c").test("a.b/c"), true);
  assert.equal(globToRegExp("a.b/c").test("axb/c"), false);
  assert.equal(globToRegExp("t?st/x").test("test/x"), true);
  assert.equal(globToRegExp("t?st/x").test("teest/x"), false);
});

test("workspace globs are parsed from the manifest and an empty list is refused", () => {
  assert.deepEqual(
    parseWorkspaceGlobs('packages:\n  - "apps/*"\n  - "packages/*"\n'),
    ["apps/*", "packages/*"]
  );
  assert.deepEqual(parseWorkspaceGlobs("packages:\n  - apps/*\n"), ["apps/*"]);
  assert.throws(() => parseWorkspaceGlobs("onlyBuiltDependencies:\n  - esbuild\n"), /no packages: list/u);
  assert.throws(() => parseWorkspaceGlobs("packages:\n"), /packages: list is empty/u);
});

test("the real workspaces resolve and each one declares vitest include globs", () => {
  const workspaces = discoverWorkspaces();

  for (const expected of [
    "apps/cli",
    "apps/mcp-server",
    "apps/web",
    "packages/bench",
    "packages/core"
  ]) {
    assert.ok(workspaces.includes(expected), `missing workspace ${expected}: ${workspaces.join(", ")}`);
  }
  // The test include must win over the coverage include that sits below it in the same config.
  assert.deepEqual(readVitestIncludeGlobs("packages/core"), ["test/**/*.test.ts"]);
  assert.equal(readVitestIncludeGlobs("scripts"), null);
});

test("discovery and help modes never prove script-gate execution", () => {
  const file = "apps/cli/test/hermes_host_capability_probe_test.py";
  const registry = { schemaVersion: 1, entries: { [file]: "python" } };
  for (const prefix of [
    "python3 -m pytest --collect-only", "pytest --co", "pytest --help", "pytest --version",
    "python3 --help", "python3 -V", "python3 -m unittest --help",
    "vitest list", "vitest bench", "vitest --help", "vitest --version",
    "node --help", "node --version", "node -e '0'", "python3 -c 'pass'",
    "node -rfs", "node -e0", "node -p0", "node -pe0", "python3 -cpass", "python3 -mtimeit",
    "python3 -Icpass", "python3 -EScpass", "python3 -Imtimeit"
  ]) {
    const command = `${prefix} ${file}`;
    assert.equal(scriptRunsFile(command, file), false, command);
    assert.deepEqual(
      checkGateExecutability({ registry, scripts: { "test:python": command } }).unexecutable.map((entry) => entry.file),
      [file],
      command
    );
  }
  for (const command of [
    `python3 -m unittest ${file}`, `python3 -m pytest -q ${file}`, `pytest -v ${file}`,
    `node ${file} --help`, `python3 ${file} --help`,
    `node ${file} -e0`, `python3 ${file} -cpass`, `node -r fs ${file}`, `python3 -Wignore ${file}`,
    `python3 -IWignore::DeprecationWarning ${file}`, `python3 -Xdev ${file}`
  ]) assert.equal(scriptRunsFile(command, file), true, command);
  // Vitest positionals are substring filters over the workspace include globs, so the .py fixture
  // above proves nothing there; a real Vitest file does.
  const vitestFile = "packages/core/test/skill-adoption.test.ts";
  assert.equal(scriptRunsFile(`vitest run ${vitestFile}`, vitestFile), true);
  // A selector whose VALUE looks like --help is not a help flag — but a name selector narrows the
  // run, so it is refused for that reason (never accepted on the strength of the mis-parse).
  for (const command of [`pytest -k '--help' ${file}`, `vitest run -t '--help' ${vitestFile}`]) {
    assert.equal(scriptRunsFile(command, command.includes(vitestFile) ? vitestFile : file), false, command);
  }
});

test("a listing-only Playwright script cannot certify the e2e gate", (t) => {
  const root = mkdtempSync(join(tmpdir(), "serai-playwright-listing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "apps/web/e2e"), { recursive: true });
  writeFileSync(join(root, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n');
  writeFileSync(join(root, "apps/web/playwright.config.ts"), 'export default { testDir: "./e2e" };');
  const file = "apps/web/e2e/listing.spec.ts";
  writeFileSync(join(root, file), "");
  const registry = { schemaVersion: 1, entries: { [file]: "e2e" } };
  const scripts = { "test:e2e": "pnpm --filter @fixture/web test:e2e" };
  for (const flag of ["--list", "--help", "-h", "--version"]) {
    writeFileSync(join(root, "apps/web/package.json"), JSON.stringify({
      name: "@fixture/web", scripts: { "test:e2e": `playwright test ${flag}` }
    }));
    assert.deepEqual(checkGateExecutability({ registry, root, scripts }).unexecutable.map((entry) => entry.file), [file], flag);
  }
  // A project selector is refused too: a Playwright project may carry its own testMatch, so it
  // narrows the run (see "fails closed on every hop"). Only the bare whole-tree run certifies.
  writeFileSync(join(root, "apps/web/package.json"), JSON.stringify({
    name: "@fixture/web", scripts: { "test:e2e": "playwright test --project=chromium" }
  }));
  assert.deepEqual(checkGateExecutability({ registry, root, scripts }).unexecutable.map((entry) => entry.file), [file], "--project");
  writeFileSync(join(root, "apps/web/package.json"), JSON.stringify({
    name: "@fixture/web", scripts: { "test:e2e": "playwright test --reporter=dot" }
  }));
  assert.deepEqual(checkGateExecutability({ registry, root, scripts }).unexecutable, []);
});
