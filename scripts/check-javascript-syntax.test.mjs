import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { SYNTAX_CHECK_FILES, checkJavaScriptSyntax } from "./check-javascript-syntax.mjs";

const EXPECTED_FILES = [
  "scripts/quality-lib.mjs", "scripts/check-source-control-bytes.mjs", "scripts/gate-fork-cap.mjs",
  "scripts/cli-test-partition.mjs", "scripts/run-cli-test-shards.mjs", "scripts/cli-test-costs.mjs",
  "scripts/quality-fast.mjs", "scripts/quality-full.mjs", "scripts/runtime-truth.mjs",
  "scripts/db-quality-ratchet.mjs", "scripts/check-migration-content-drift.mjs",
  "scripts/quality-store-concurrency.mjs", "scripts/quality-inventory-lib.mjs",
  "scripts/check-test-registration.mjs", "scripts/check-test-registration-gates.mjs",
  "scripts/check-governed-mutation-routes.mjs", "scripts/check-egress-ratchet.mjs", "scripts/git-commit-snapshot.mjs",
  "scripts/surface-parity-inventory.mjs", "scripts/run-standalone-tests.mjs",
  "scripts/remote-head-command.mjs", "scripts/check-durable-write-declarations.mjs"
];

const EVIDENCE_SELECTION_FILES = [
  "scripts/gate-evidence.mjs", "scripts/gate-evidence-join.mjs", "scripts/gate-runner-evidence.mjs",
  "scripts/gate-node-reporter.mjs", "scripts/gate-vitest-reporter.mjs", "scripts/local-fast-paths.mjs"
];
EXPECTED_FILES.push(...EVIDENCE_SELECTION_FILES);

test("default syntax inventory rejects a syntax defect in every evidence and path module", () => {
  withFixtureDir(root => {
    // Run the real checker with its default inventory in a disposable cwd. Corruption of
    // an omitted module must fail too; explicit CLI file arguments would mask that omission.
    const checker = resolve("scripts/check-javascript-syntax.mjs");
    for (const file of new Set([...SYNTAX_CHECK_FILES, ...EVIDENCE_SELECTION_FILES])) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "export const valid = true;\n");
    }
    for (const file of EVIDENCE_SELECTION_FILES) {
      writeFileSync(join(root, file), "export const = ;\n");
      const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-vm-modules", checker], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 1, `default inventory ignored ${file}`);
      assert.ok(result.stderr.includes(file), result.stderr);
      writeFileSync(join(root, file), "export const valid = true;\n");
    }
  });
});

test("quality-fast pins all 28 syntax checks to one Node child", () => {
  assert.deepEqual(SYNTAX_CHECK_FILES, EXPECTED_FILES);
  assert.equal(SYNTAX_CHECK_FILES.length, 28);
  const source = readFile("scripts/quality-fast.mjs");
  // Two source guards and their fixture contracts add three children; syntax stays batched.
  assert.equal((source.match(/run\("node",/gu) ?? []).length, 10);
  assert.equal(source.split('run("node", ["--test", "scripts/check-javascript-syntax.test.mjs", "scripts/check-source-control-bytes.test.mjs"]);').length - 1, 1);
  assert.equal(source.split('run("node", ["--no-warnings", "--experimental-vm-modules", "scripts/check-javascript-syntax.mjs"]);').length - 1, 1);
  assert.equal((source.match(/scripts\/check-javascript-syntax\.mjs/gu) ?? []).length, 1);
  assert.equal((source.match(/\["--check", "scripts\//gu) ?? []).length, 0);
});

test("syntax checker reads every real inventory entry once", () => {
  const reads = [];
  const compiled = [];
  assert.equal(checkJavaScriptSyntax(undefined, {
    readSource(file) { reads.push(file); return readFile(file); },
    compile(source, file) { assert.ok(source.length > 0); compiled.push(file); }
  }), true);
  assert.deepEqual(reads, EXPECTED_FILES);
  assert.deepEqual(compiled, EXPECTED_FILES);
});

test("syntax checker reports each invalid or unreadable file and fails closed", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-syntax-check-")));
  try {
    const valid = join(root, "valid.mjs");
    const invalid = join(root, "invalid.mjs");
    const missing = join(root, "missing.mjs");
    writeFileSync(valid, "export const valid = true;\n");
    writeFileSync(invalid, "export const = ;\n");
    const result = spawnSync(process.execPath, [
      "--no-warnings", "--experimental-vm-modules", "scripts/check-javascript-syntax.mjs",
      valid, invalid, missing
    ], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid\.mjs/u);
    assert.match(result.stderr, /missing\.mjs/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const CHECKER_ARGS = ["--no-warnings", "--experimental-vm-modules", "scripts/check-javascript-syntax.mjs"];

function withFixtureDir(run) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-syntax-check-")));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("one bad file anywhere in the list fails the run and is the only file named", () => {
  withFixtureDir((root) => {
    const names = ["a", "b", "c", "d", "e"].map(name => join(root, `${name}-module.mjs`));
    for (let bad = 0; bad < names.length; bad += 1) {
      names.forEach((file, index) => writeFileSync(file, index === bad ? "export const = ;\n" : `export const n = ${index};\n`));
      const result = spawnSync(process.execPath, [...CHECKER_ARGS, ...names], { encoding: "utf8" });
      assert.equal(result.status, 1, `position ${bad}`);
      names.forEach((file, index) => {
        assert.equal(result.stderr.includes(file), index === bad, `position ${bad}, file ${index}: ${result.stderr}`);
      });
    }
    names.forEach((file, index) => writeFileSync(file, `export const n = ${index};\n`));
    const clean = spawnSync(process.execPath, [...CHECKER_ARGS, ...names], { encoding: "utf8" });
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.stderr, "");
  });
});

test("the batched checker and node --check return the same verdict per file, and neither runs the file", () => {
  withFixtureDir((root) => {
    const marker = join(root, "evaluated.marker");
    const sideEffect = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`;
    const cases = {
      "hashbang-tla.mjs": `#!/usr/bin/env node\n${sideEffect}const url = import.meta.url;\nawait Promise.resolve(url);\nexport default url;\n`,
      "unresolvable-import.mjs": `import "./this-file-does-not-exist.mjs";\nimport missing from "no-such-package";\n${sideEffect}`,
      "empty.mjs": "",
      "missing-binding.mjs": "export const = ;\n",
      "duplicate-let.mjs": "let twice = 1;\nlet twice = 2;\n",
      "await-in-sync-function.mjs": "function plain() { await Promise.resolve(); }\n",
      "unterminated-string.mjs": 'const text = "open;\n',
      "top-level-return.mjs": "return 1;\n",
      "with-statement.mjs": "with (Math) { max(1, 2); }\n",
      "legacy-octal.mjs": "const mode = 0755;\n",
      "duplicate-export.mjs": "export const a = 1;\nexport const a = 2;\n",
      "unclosed-block.mjs": "export function open() {\n"
    };
    const valid = new Set(["hashbang-tla.mjs", "unresolvable-import.mjs", "empty.mjs"]);
    for (const [name, source] of Object.entries(cases)) {
      const file = join(root, name);
      writeFileSync(file, source);
      const reference = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      const batched = spawnSync(process.execPath, [...CHECKER_ARGS, file], { encoding: "utf8" });
      assert.equal(reference.status === 0, valid.has(name), `node --check ${name}: ${reference.stderr}`);
      assert.equal(batched.status === 0, reference.status === 0, `${name}: ${batched.stderr}`);
      assert.equal(batched.stderr.includes(file), !valid.has(name), `${name}: ${batched.stderr}`);
    }
    assert.throws(() => readFileSync(marker), /ENOENT/u);
  });
});

test("without the vm-modules flag the checker fails every file instead of passing unparsed", () => {
  withFixtureDir((root) => {
    const valid = join(root, "valid.mjs");
    writeFileSync(valid, "export const valid = true;\n");
    const result = spawnSync(process.execPath, ["--no-warnings", "scripts/check-javascript-syntax.mjs", valid], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /valid\.mjs/u);
  });
});

test("every inventory entry exists and the real inventory parses clean in one child", () => {
  const result = spawnSync(process.execPath, CHECKER_ARGS, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
});

function readFile(file) {
  return readFileSync(file, "utf8");
}
