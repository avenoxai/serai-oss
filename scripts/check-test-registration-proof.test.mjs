import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { repoRoot, scriptRunsFile, playwrightDiscoveryTree, checkGateWiring, checkTestRegistration, readRootScripts, loadTestRegistry, hasRegistrationFailure } from "./check-test-registration.mjs";

const nodeFile = "scripts/check-test-registration.test.mjs";
const vitestFile = "packages/core/test/receipt.test.ts";
const cases = [
  [true, `node --test ${nodeFile}`, nodeFile],
  [true, `node scripts/check-package-manager.mjs && node --test ${nodeFile}`, nodeFile],
  [true, `vitest run ${vitestFile}`, vitestFile],
  [false, `exit 0 && node --test ${nodeFile}`, nodeFile],
  [false, `exec true && node --test ${nodeFile}`, nodeFile],
  [false, `true || node --test ${nodeFile}`, nodeFile],
  [false, `node --test ${nodeFile} || true`, nodeFile],
  [false, `node --test ${nodeFile}; true`, nodeFile],
  [false, `node --test ${nodeFile} | cat`, nodeFile],
  [false, `node --test ${nodeFile} &`, nodeFile],
  [false, `node --test ${nodeFile} > /dev/null`, nodeFile],
  [false, `node --test "${nodeFile}`, nodeFile],
  [false, `node --test ${nodeFile} &&`, nodeFile],
  [false, `vitest run "packages/core/test/*.test.ts"`, vitestFile],
  [false, `vitest run ${vitestFile} --grep=NeverMatches`, vitestFile],
  [false, `vitest run ${vitestFile} --testNamePattern NeverMatches`, vitestFile],
  [false, `vitest run ${vitestFile} -t=NeverMatches`, vitestFile],
  [false, `vitest run ${vitestFile} --exclude '**/*'`, vitestFile],
  [false, `vitest run ${vitestFile} --project=absent`, vitestFile],
  [false, `vitest run ${vitestFile} --passWithNoTests`, vitestFile],
  [false, `vitest list ${vitestFile}`, vitestFile],
  [false, `vitest related ${vitestFile}`, vitestFile],
  [false, `node ${vitestFile}`, vitestFile],
  [false, `node --test ${vitestFile}`, vitestFile],
  [false, `node --test --test-name-pattern=NeverMatches ${nodeFile}`, nodeFile],
  [false, `node --test --test-only ${nodeFile}`, nodeFile],
  [false, `node -eprocess.exit(0) ${nodeFile}`, nodeFile],
  [false, `pytest --collect-only tests/x_test.py`, "tests/x_test.py"],
  [false, `pytest -k NeverMatches tests/x_test.py`, "tests/x_test.py"],
  [false, `pytest -kNeverMatches tests/x_test.py`, "tests/x_test.py"],
  [false, `python3 -m unittest -k NeverMatches tests/x_test.py`, "tests/x_test.py"],
  [false, `node --eval 'process.exit(0)' ${nodeFile}`, nodeFile],
];
for (const [accepted, command, file] of cases) {
  test(`proof ${accepted ? "accepts" : "refuses"}: ${command}`, () => {
    assert.equal(scriptRunsFile(command, file), accepted);
  });
}
for (const command of [
  "true || pnpm --filter @serai/web test:e2e",
  "pnpm --filter @serai/web test:e2e --grep=NeverMatches",
  "pnpm --filter @serai/web --filter @serai/cli test:e2e",
  "pnpm --filter @serai/web test:e2e || true",
]) {
  test(`Playwright refuses unreachable/neutralized delegation: ${command}`, () => {
    assert.ok(playwrightDiscoveryTree(command).reason);
  });
}

test("a .test.mjs extension does not make a Vitest file executable by Node", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-proof-vitest-"));
  try {
    writeFileSync(join(root, "x.test.mjs"), 'import { test, expect } from "vitest"; test("x", () => expect(1).toBe(1));');
    for (const runner of ["node", "node --test"]) assert.equal(scriptRunsFile(`${runner} x.test.mjs`, "x.test.mjs", { root }), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const command of [
  "true || node scripts/run-standalone-tests.mjs",
  "node scripts/run-standalone-tests.mjs && true || true",
  "node scripts/run-standalone-tests.mjs && pnpm -r test || true",
]) {
  test(`standalone wiring refuses a neutralized verdict: ${command}`, () => {
    assert.equal(checkGateWiring({ scripts: { test: command } }).length, 1);
  });
}

// Exercise actual shell/interpreter behavior as well as proof results. The sentinel's failure
// makes a green command without its marker observable, without executing any real release gate.
for (const [prefix, file, executes, accepted] of [
  ['node', 'x.test.mjs', true, true],
  ['node --no-warnings', 'x.test.mjs', true, true],
  ['node -rfs', 'x.test.mjs', false, false],
  ['node -r=fs', 'x.test.mjs', false, false],
  ['node -r fs', 'x.test.mjs', true, true],
  ['node --require node:fs --trace-warnings', 'x.test.mjs', true, true],
  ['node --test --test-reporter=spec', 'x.test.mjs', true, true],
  ['node --test --test-reporter spec', 'x.test.mjs', true, true],
  ['node --', 'x.test.mjs', true, true],
  ['node --v8-options', 'x.test.mjs', false, false],
  ['node --unknown-proof-option', 'x.test.mjs', false, false],
  ['command exit 0 && node', 'x.test.mjs', false, false],
  ['true || node', 'x.test.mjs', false, false],
  ['python3', 'x_test.py', true, true],
  ['python3 -IWignore::DeprecationWarning', 'x_test.py', true, true],
  ['python3 -Xdev', 'x_test.py', true, true],
  ['python3 -c pass', 'x_test.py', false, false],
  ['python3 -Icpass', 'x_test.py', false, false],
  ['python3 -EScpass', 'x_test.py', false, false],
  ['python3 -m unittest --help', 'x_test.py', false, false],
  ['python3 -m unittest -q', 'x_test.py', true, true],
  ['python3 -m unittest --unknown-proof-option', 'x_test.py', false, false],
]) {
  test(`runtime proof: ${prefix}`, async () => {
    const { spawnSync } = await import('node:child_process');
    const root = mkdtempSync(join(tmpdir(), 'serai-proof-runtime-'));
    try {
      writeFileSync(join(root, 'x.test.mjs'), 'console.log("SENTINEL_EXECUTED"); process.exit(13);');
      writeFileSync(join(root, 'x_test.py'), 'print("SENTINEL_EXECUTED", flush=True)\nraise SystemExit(13)\n');
      const command = `${prefix} ${file}`;
      const result = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
      assert.ifError(result.error);
      assert.equal(result.stdout.includes('SENTINEL_EXECUTED'), executes, result.stderr);
      if (executes) assert.notEqual(result.status, 0, command);
      assert.equal(scriptRunsFile(command, file, { root }), accepted, command);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for (const command of [
  "echo ' && node scripts/run-standalone-tests.mjs && '",
  'command exit 0 && node scripts/run-standalone-tests.mjs',
  'true || node scripts/run-standalone-tests.mjs',
]) {
  test(`whole-registry wiring sabotage: ${command}`, async () => {
    const { spawnSync } = await import('node:child_process');
    const { mkdirSync } = await import('node:fs');
    const { checkTestRegistration, readRootScripts, hasRegistrationFailure } = await import('./check-test-registration.mjs');
    const root = mkdtempSync(join(tmpdir(), 'serai-proof-wiring-'));
    try {
      mkdirSync(join(root, 'scripts'));
      writeFileSync(join(root, 'scripts/run-standalone-tests.mjs'), 'console.log("SENTINEL_EXECUTED"); process.exit(13);');
      const result = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.includes('SENTINEL_EXECUTED'), false);
      assert.equal(checkGateWiring({ scripts: { test: command } }).length, 1);
      const proof = checkTestRegistration({ scripts: { ...readRootScripts(), test: command } });
      assert.equal(proof.summary.unwiredGates, 1);
      assert.equal(hasRegistrationFailure(proof), true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('whole-registry release sabotage refuses Node VM option listing', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdirSync } = await import('node:fs');
  const { checkTestRegistration, readRootScripts, hasRegistrationFailure } = await import('./check-test-registration.mjs');
  const command = 'node --v8-options scripts/check-test-registration-gates.mjs';
  const root = mkdtempSync(join(tmpdir(), 'serai-proof-release-'));
  try {
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts/check-test-registration-gates.mjs'), 'console.log("SENTINEL_EXECUTED"); process.exit(13);');
    const actual = spawnSync('/bin/sh', ['-c', command], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stdout.includes('SENTINEL_EXECUTED'), false);
    const control = spawnSync(process.execPath, ['scripts/check-test-registration-gates.mjs'], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
    assert.equal(control.status, 13);
    assert.equal(control.stdout.includes('SENTINEL_EXECUTED'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const proof = checkTestRegistration({ scripts: { ...readRootScripts(), 'verify:release': command } });
  assert.ok(proof.unexecutableEntries.some(entry => entry.gate === 'release'));
  assert.equal(hasRegistrationFailure(proof), true);
});

for (const prefix of [
  'command exit 0 && node', 'builtin exit 0 && node', 'unknown-wrapper && node',
  'node --unknown-proof-option', 'node --v8-options', 'node --test --test-only',
  'node --env-file-if-exists=fixture.env', 'node --import ./exit-zero.mjs',
  'node --require ./exit-zero.cjs', 'node --test --test-reporter=./exit-zero.mjs',
  'python3 -O', 'python3 -OO', 'python3 --unknown-proof-option', 'python3 -Xpresite=exit_zero',
  'python3 -m unittest --list', 'python3 -m unittest --unknown-proof-option',
  'pytest --unknown-proof-option', 'pytest -o python_files=absent.py', 'pytest --lf',
]) {
  test(`unsupported execution grammar: ${prefix}`, () => {
    assert.equal(scriptRunsFile(`${prefix} x.test.mjs`, 'x.test.mjs'), false);
  });
}

test('standalone wiring uses exact parsed argv and rejects suffixes', () => {
  for (const command of ['node "scripts/run-standalone-tests.mjs"', "node 'scripts/run-standalone-tests.mjs' && pnpm -r test"]) {
    assert.deepEqual(checkGateWiring({ scripts: { test: command } }), [], command);
  }
  for (const command of ['node scripts/run-standalone-tests.mjs --list', 'node scripts/run-standalone-tests.mjs extra', 'cd scripts && node scripts/run-standalone-tests.mjs']) {
    assert.equal(checkGateWiring({ scripts: { test: command } }).length, 1, command);
  }
});


test('argument-consuming options cannot smuggle a claimed test file into proof targets', async () => {
  const { commandExecutionTargets } = await import('./check-test-registration.mjs');
  for (const argv of [
    ['node', '--test', '--test-reporter'], ['node', '--require'],
    ['node', '--test', '--test-reporter', 'x.test.mjs'],
    ['python3', '-W'], ['python3', '-X'],
    ['python3', '-m', 'pytest', '--junitxml', 'x_test.py'],
  ]) {
    const targets = commandExecutionTargets(argv);
    assert.equal(targets?.exact.includes('x.test.mjs') ?? false, false);
    assert.equal(targets?.pytestPaths.includes('x_test.py') ?? false, false);
  }
});


test('Node test mode refuses option-shaped paths after the first file', () => {
  for (const option of ['--test-only', '--unknown-proof-option', '--test-name-pattern=missing']) {
    assert.equal(scriptRunsFile(`node --test x.test.mjs ${option}`, 'x.test.mjs'), false);
  }
  // A regular script owns its trailing arguments and still executes.
  assert.equal(scriptRunsFile('node x.test.mjs --test-only', 'x.test.mjs'), true);
});

// These names come from the installed runners' builtin reporter contracts, independently of
// the checker's allowlists. A disk marker works even for silent/file-only reporters.
const vitestReporters = ['default', 'basic', 'blob', 'verbose', 'dot', 'json', 'tap', 'tap-flat', 'junit', 'hanging-process', 'github-actions'];
const playwrightReporters = ['list', 'line', 'dot', 'json', 'junit', 'null', 'github', 'html', 'blob'];
const require = createRequire(join(repoRoot, 'package.json'));
const vitestDirectory = dirname(require.resolve('vitest/package.json'));
const playwrightDirectory = dirname(require.resolve('@playwright/test/package.json', { paths: [join(repoRoot, 'apps/web')] }));

function reporterFixture(runner) {
  const root = mkdtempSync(join(tmpdir(), `serai-proof-${runner}-reporter-`));
  const cwd = runner === 'vitest' ? root : join(root, 'apps/web');
  mkdirSync(join(cwd, 'node_modules/@playwright'), { recursive: true });
  symlinkSync(vitestDirectory, join(cwd, 'node_modules/vitest'), 'dir');
  symlinkSync(playwrightDirectory, join(cwd, 'node_modules/@playwright/test'), 'dir');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  const file = runner === 'vitest' ? 'packages/core/test/sentinel.test.ts' : 'e2e/sentinel.spec.ts';
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), `import { test } from '${runner === 'vitest' ? 'vitest' : '@playwright/test'}';
import { writeFileSync } from 'node:fs';
test('failing sentinel', () => { writeFileSync('test-body.marker', 'executed'); throw new Error('SENTINEL_FAILURE'); });`);
  writeFileSync(join(cwd, 'exit-zero.mjs'), 'console.log("REPORTER_IMPORT"); process.exit(0); export default class Reporter {}');
  if (runner === 'vitest') {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    writeFileSync(join(root, 'packages/core/package.json'), JSON.stringify({ name: '@fixture/core' }));
    writeFileSync(join(root, 'packages/core/vitest.config.ts'), "export default { test: { include: ['test/**/*.test.ts'] } };");
    writeFileSync(join(cwd, 'vitest.config.mjs'), 'export default { test: { maxWorkers: 1, minWorkers: 1 } };');
  } else {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
    writeFileSync(join(cwd, 'playwright.config.ts'), "export default { testDir: './e2e', workers: 1 };");
  }
  return { root, cwd, file };
}

function reporterProof(runner, fixture, options) {
  if (runner === 'vitest') return scriptRunsFile(`vitest run ${fixture.file} ${options.join(' ')}`, fixture.file, { root: fixture.root });
  writeFileSync(join(fixture.cwd, 'package.json'), JSON.stringify({ name: '@fixture/web', scripts: { 'test:e2e': `playwright test ${options.join(' ')}` } }));
  return !playwrightDiscoveryTree('pnpm --filter @fixture/web test:e2e', { root: fixture.root }).reason;
}

function runReporter(runner, fixture, options) {
  rmSync(join(fixture.cwd, 'test-body.marker'), { force: true });
  const args = runner === 'vitest'
    ? [join(vitestDirectory, 'vitest.mjs'), 'run', fixture.file, ...options]
    : [join(playwrightDirectory, 'cli.js'), 'test', ...options];
  const result = spawnSync(process.execPath, args, {
    cwd: fixture.cwd, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: fixture.root, PLAYWRIGHT_HTML_OPEN: 'never' },
  });
  assert.ifError(result.error);
  return result;
}

for (const [runner, reporters] of [['vitest', vitestReporters], ['playwright', playwrightReporters]]) {
  for (const reporter of reporters) {
    for (const split of [false, true]) {
      test(`${runner} builtin reporter executes failing sentinel: ${reporter} (${split ? 'split' : 'attached'})`, () => {
        const fixture = reporterFixture(runner);
        try {
          const options = split ? ['--reporter', reporter] : [`--reporter=${reporter}`];
          const actual = runReporter(runner, fixture, options);
          assert.equal(actual.status, 1, actual.stdout + actual.stderr);
          assert.equal(existsSync(join(fixture.cwd, 'test-body.marker')), true, actual.stdout + actual.stderr);
          assert.equal(reporterProof(runner, fixture, options), true);
        } finally { rmSync(fixture.root, { recursive: true, force: true }); }
      });
    }
  }
  for (const split of [false, true]) {
    test(`${runner} refuses custom reporter that exits before test execution (${split ? 'split' : 'attached'})`, () => {
      const fixture = reporterFixture(runner);
      try {
        const options = split ? ['--reporter', './exit-zero.mjs'] : ['--reporter=./exit-zero.mjs'];
        const actual = runReporter(runner, fixture, options);
        assert.equal(actual.status, 0, actual.stdout + actual.stderr);
        assert.match(actual.stdout, /REPORTER_IMPORT/u);
        assert.equal(existsSync(join(fixture.cwd, 'test-body.marker')), false);
        assert.equal(reporterProof(runner, fixture, options), false);
      } finally { rmSync(fixture.root, { recursive: true, force: true }); }
    });
  }
  test(`${runner} reporter grammar refuses module names, paths, empty and unknown values`, () => {
    const fixture = reporterFixture(runner);
    try {
      for (const value of ['unknown-reporter', 'reporter-package', '@fixture/reporter', './exit-zero.mjs', '/tmp/exit-zero.mjs', 'file:///tmp/exit-zero.mjs', 'DEFAULT', '']) {
        for (const options of [[`--reporter=${value}`], ['--reporter', value]]) {
          assert.equal(reporterProof(runner, fixture, options), false, options.join(' '));
        }
      }
      assert.equal(reporterProof(runner, fixture, ['--reporter']), false);
      assert.equal(reporterProof(runner, fixture, ['--reporter=dot', '--reporter=./exit-zero.mjs']), false);
      // A report destination is still a path, never a module name.
      const output = runner === 'vitest' ? '--outputFile=./report.json' : '--output=./results';
      assert.equal(reporterProof(runner, fixture, ['--reporter=json', output]), true);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });
}

test('Playwright validates every comma-separated reporter name', () => {
  const fixture = reporterFixture('playwright');
  try {
    for (const value of ['line,json', 'line,./exit-zero.mjs', './exit-zero.mjs,line']) {
      const actual = runReporter('playwright', fixture, [`--reporter=${value}`]);
      const accepted = value === 'line,json';
      assert.equal(actual.status, accepted ? 1 : 0, actual.stdout + actual.stderr);
      assert.equal(existsSync(join(fixture.cwd, 'test-body.marker')), accepted);
      for (const options of [[`--reporter=${value}`], ['--reporter', value]]) {
        assert.equal(reporterProof('playwright', fixture, options), accepted, options.join(' '));
      }
    }
    for (const value of ['line,unknown', 'unknown,line', ',line', 'line,', 'line,,json', 'line,default']) {
      assert.equal(reporterProof('playwright', fixture, [`--reporter=${value}`]), false, value);
    }
  } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('whole-registry Playwright sabotage refuses custom reporter before any server starts', () => {
  const root = mkdtempSync(join(tmpdir(), 'serai-proof-registry-reporter-'));
  try {
    const inventory = spawnSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(inventory.status, 0, inventory.stderr);
    const trackedPaths = inventory.stdout.split('\0').filter(Boolean);
    // A read-only file view preserves the complete inventory. Files mutated below are private
    // copies, never symlink writes into the actual workspace manifest/config.
    for (const file of trackedPaths) {
      if (!existsSync(join(repoRoot, file)) || /(?:^|\/)\.env(?:\.|$)/u.test(file)) continue;
      mkdirSync(dirname(join(root, file)), { recursive: true });
      if (['package.json', 'apps/web/package.json', 'apps/web/playwright.config.ts'].includes(file)) {
        copyFileSync(join(repoRoot, file), join(root, file));
      } else symlinkSync(join(repoRoot, file), join(root, file));
    }
    const registry = loadTestRegistry();
    const baseline = checkTestRegistration({ root, registry, trackedPaths });
    assert.equal(hasRegistrationFailure(baseline), false, JSON.stringify(baseline.summary));
    assert.deepEqual(baseline.summary, checkTestRegistration({ registry, trackedPaths }).summary);
    const manifestPath = join(root, 'apps/web/package.json');
    const originalManifest = readFileSync(join(repoRoot, 'apps/web/package.json'), 'utf8');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.scripts['test:e2e'] = 'playwright test --reporter=./exit-zero.mjs';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    mkdirSync(join(root, 'apps/web/node_modules/@playwright'), { recursive: true });
    symlinkSync(playwrightDirectory, join(root, 'apps/web/node_modules/@playwright/test'), 'dir');
    writeFileSync(join(root, 'apps/web/exit-zero.mjs'), 'console.log("REPORTER_IMPORT"); process.exit(0); export default class Reporter {}');
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/pnpm'), '#!/bin/sh\n: > "$HOME/server-started.marker"\nexit 91\n', { mode: 0o755 });
    const actual = spawnSync(process.execPath, [join(playwrightDirectory, 'cli.js'), 'test', '--reporter=./exit-zero.mjs'], {
      cwd: join(root, 'apps/web'), encoding: 'utf8', timeout: 30_000,
      env: { HOME: root, PATH: join(root, 'bin'), CI: '1' },
    });
    assert.ifError(actual.error);
    assert.equal(actual.status, 0, actual.stdout + actual.stderr);
    assert.equal(actual.stdout.trim(), 'REPORTER_IMPORT');
    assert.equal(existsSync(join(root, 'server-started.marker')), false);
    const proof = checkTestRegistration({ root, registry, trackedPaths });
    assert.equal(proof.summary.discovered, baseline.summary.discovered);
    assert.equal(proof.summary.registered, baseline.summary.registered);
    assert.deepEqual(proof.missingRegisteredFiles, []);
    const e2eFiles = Object.entries(registry.entries).filter(([, gate]) => gate === 'e2e').map(([file]) => file).sort();
    assert.ok(e2eFiles.length > 0);
    assert.deepEqual(proof.unexecutableEntries.map(entry => entry.file).sort(), e2eFiles);
    assert.equal(hasRegistrationFailure(proof), true);
    assert.equal(readFileSync(join(repoRoot, 'apps/web/package.json'), 'utf8'), originalManifest);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const options of [
  ['-Wignore::exit_zero.Warning'], ['-W', 'ignore::exit_zero.Warning'],
  ['-BWignore::exit_zero.Warning'], ['-BW', 'ignore::exit_zero.Warning'],
]) {
  test(`Python warning import is refused with or without fixture PYTHONPATH: ${options.join(' ')}`, () => {
    const root = mkdtempSync(join(tmpdir(), 'serai-proof-warning-'));
    try {
      writeFileSync(join(root, 'x_test.py'), 'print("TEST_BODY", flush=True)\nraise SystemExit(13)\n');
      writeFileSync(join(root, 'exit_zero.py'), 'import os\nprint("WARNING_IMPORT", flush=True)\nos._exit(0)\n');
      for (const importable of [false, true]) {
        const actual = spawnSync('python3', [...options, 'x_test.py'], {
          cwd: root, encoding: 'utf8', timeout: 10_000,
          env: { PATH: process.env.PATH, HOME: root, ...(importable ? { PYTHONPATH: root } : {}) },
        });
        assert.ifError(actual.error);
        assert.equal(actual.status, importable ? 0 : 13, actual.stdout + actual.stderr);
        assert.equal(actual.stdout.includes('WARNING_IMPORT'), importable);
        assert.equal(actual.stdout.includes('TEST_BODY'), !importable);
      }
      const scripts = readRootScripts();
      scripts['test:python'] = scripts['test:python'].replaceAll('python3 ', `python3 ${options.join(' ')} `);
      const proof = checkTestRegistration({ scripts });
      const pythonFiles = Object.entries(loadTestRegistry().entries).filter(([, gate]) => gate === 'python').map(([file]) => file).sort();
      assert.ok(pythonFiles.length > 0);
      assert.deepEqual(proof.unexecutableEntries.map(entry => entry.file).sort(), pythonFiles);
      assert.equal(hasRegistrationFailure(proof), true);
      assert.equal(scriptRunsFile(`python3 ${options.join(' ')} x_test.py`, 'x_test.py', { root }), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('Python warning filters accept only exact actions and optional builtin categories', () => {
  const root = mkdtempSync(join(tmpdir(), 'serai-proof-safe-warning-'));
  const actions = ['default', 'error', 'ignore', 'always', 'module', 'once'];
  const categories = ['Warning', 'UserWarning', 'DeprecationWarning', 'PendingDeprecationWarning', 'SyntaxWarning', 'RuntimeWarning', 'FutureWarning', 'ImportWarning', 'UnicodeWarning', 'BytesWarning', 'ResourceWarning'];
  try {
    writeFileSync(join(root, 'x_test.py'), 'print("TEST_BODY", flush=True)\nraise SystemExit(13)\n');
    for (const value of [...actions, ...categories.map(category => `ignore::${category}`)]) {
      for (const options of [[`-W${value}`], ['-W', value], [`-BW${value}`], ['-BW', value]]) {
        const actual = spawnSync('python3', [...options, 'x_test.py'], { cwd: root, encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH, HOME: root, PYTHONPATH: root } });
        assert.ifError(actual.error);
        assert.equal(actual.status, 13, actual.stdout + actual.stderr);
        assert.match(actual.stdout, /TEST_BODY/u);
        assert.equal(actual.stderr, '');
        assert.equal(scriptRunsFile(`python3 ${options.join(' ')} x_test.py`, 'x_test.py', { root }), true);
      }
    }
    for (const value of ['ignore::builtins.Warning', 'ignore::exit_zero.Warning', 'ignore::UnknownWarning', 'i', 'Ignore', 'unknown', 'ignore:message:Warning', 'ignore::Warning:module', 'ignore::Warning::1', 'ignore::', 'ignore:']) {
      for (const option of [`-W${value}`, `-W ${value}`, `-BW${value}`, `-BW ${value}`]) {
        assert.equal(scriptRunsFile(`python3 ${option} x_test.py`, 'x_test.py', { root }), false, option);
      }
    }
    for (const option of ['-W', '-BW', '-W ""', '-BW ""']) {
      assert.equal(scriptRunsFile(`python3 ${option} x_test.py`, 'x_test.py', { root }), false, option);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
