import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  ensurePinnedPnpm,
  packageManagerCheck,
  PINNED_PNPM_OVERRIDES,
  pnpmOverridesProblem,
  pnpmVersionFromUserAgent,
  readExpectedPnpmVersion
} from "./check-package-manager.mjs";

const fixtures = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function manifestFixture({ packageManager = "pnpm@9.15.1", overrides = PINNED_PNPM_OVERRIDES } = {}) {
  const root = mkdtempSync(join(tmpdir(), "serai-package-manager-"));
  fixtures.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager, pnpm: { overrides } }));
  return root;
}

test("reads the exact pnpm version from a valid protected manifest", () => {
  assert.equal(readExpectedPnpmVersion(manifestFixture()), "9.15.1");
});

test("extracts pnpm from supported user-agent positions", () => {
  assert.equal(pnpmVersionFromUserAgent("pnpm/9.15.1 npm/? node/v24 win32"), "9.15.1");
  assert.equal(pnpmVersionFromUserAgent("npm/?  pnpm/9.15.1 node/v24"), "9.15.1");
  assert.equal(pnpmVersionFromUserAgent("npm/11.0.0 node/v24"), null);
  assert.equal(pnpmVersionFromUserAgent(""), null);
});

test("accepts only the exact pinned pnpm version", () => {
  const root = manifestFixture();
  assert.deepEqual(packageManagerCheck({ root, userAgent: "pnpm/9.15.1 npm/?" }), {
    ok: true,
    expected: "9.15.1",
    actual: "9.15.1"
  });
  assert.match(packageManagerCheck({ root, userAgent: "pnpm/9.14.0 npm/?" }).message, /saw pnpm\/9\.14\.0/);
  assert.match(packageManagerCheck({ root, userAgent: "npm/11.0.0" }).message, /non-pnpm user agent/);
  assert.match(packageManagerCheck({ root, userAgent: "" }).message, /no pnpm user agent/);
});

test("refuses missing, changed, and unexpected protected overrides and names each entry", () => {
  const entries = Object.entries(PINNED_PNPM_OVERRIDES);
  const [firstName, firstVersion] = entries[0];
  const missing = Object.fromEntries(entries.slice(1));
  const changed = { ...PINNED_PNPM_OVERRIDES, [firstName]: "0.0.0" };
  const unexpected = { ...PINNED_PNPM_OVERRIDES, "unreviewed-package": "1.0.0" };
  const check = overrides => packageManagerCheck({ root: manifestFixture({ overrides }), userAgent: "pnpm/9.15.1" });

  for (const [overrides, detail] of [
    [missing, `missing ${firstName} (pinned ${firstVersion})`],
    [changed, `changed ${firstName} (pinned ${firstVersion}, found 0.0.0)`],
    [unexpected, "unexpected unreviewed-package (1.0.0)"]
  ]) {
    const result = check(overrides);
    assert.equal(result.ok, false);
    assert.ok(result.message.includes(detail), result.message);
    assert.match(result.message, /PINNED_PNPM_OVERRIDES in scripts\/check-package-manager\.mjs/);
  }

  // Every offending entry is named in one refusal, and only the offending ones.
  const combined = check({ ...missing, [entries[1][0]]: "9.9.9", extra: "2.0.0" }).message;
  assert.ok(combined.includes(`missing ${firstName}`), combined);
  assert.ok(combined.includes(`changed ${entries[1][0]} (pinned ${entries[1][1]}, found 9.9.9)`), combined);
  assert.ok(combined.includes("unexpected extra (2.0.0)"), combined);
  assert.ok(!combined.includes(entries[2][0] + " ("), combined);
});

test("refuses a missing or malformed overrides block instead of treating it as empty policy", () => {
  for (const [packageJson, found] of [
    [{}, "no pnpm.overrides block"],
    [{ pnpm: {} }, "no pnpm.overrides block"],
    [{ pnpm: { overrides: null } }, "null"],
    [{ pnpm: { overrides: [] } }, "an array"],
    [{ pnpm: { overrides: "hono@^4" } }, "a string"]
  ]) {
    const problem = pnpmOverridesProblem(packageJson);
    assert.match(problem, /pnpm\.overrides must be an object/);
    assert.ok(problem.includes(`found ${found}.`), problem);
  }
  assert.equal(pnpmOverridesProblem({ pnpm: { overrides: {} } }, {}), null);
  assert.match(pnpmOverridesProblem({ pnpm: { overrides: { hono: { nested: true } } } }, { hono: "^4" }), /changed hono \(pinned \^4, found \{"nested":true\}\)/);

  const root = mkdtempSync(join(tmpdir(), "serai-package-manager-"));
  fixtures.push(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.1" }));
  const result = packageManagerCheck({ root, userAgent: "pnpm/9.15.1" });
  assert.equal(result.ok, false);
  assert.match(result.message, /no pnpm\.overrides block/);
});

test("a wrong pnpm version is reported before the overrides are read", () => {
  const result = packageManagerCheck({ root: manifestFixture({ overrides: {} }), userAgent: "pnpm/9.14.0" });
  assert.equal(result.ok, false);
  assert.match(result.message, /saw pnpm\/9\.14\.0/);
  assert.doesNotMatch(result.message, /overrides/);
});

test("the checked-in manifest and lockfile carry exactly the pinned overrides", () => {
  const repoRoot = join(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.equal(pnpmOverridesProblem(manifest), null);
  assert.deepEqual(manifest.pnpm.overrides, { ...PINNED_PNPM_OVERRIDES });
  assert.ok(Object.isFrozen(PINNED_PNPM_OVERRIDES));

  // pnpm-lock.yaml records the overrides it was resolved with; keep the three copies aligned.
  const lock = readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8").replace(/\r\n/g, "\n");
  const block = /^overrides:\n((?:  .+\n)+)/m.exec(lock);
  assert.ok(block, "pnpm-lock.yaml has no overrides block");
  const locked = Object.fromEntries(
    block[1].trimEnd().split("\n").map(line => {
      const match = /^  '?([^':]+(?:@[^':]+)?)'?: (.+)$/.exec(line);
      assert.ok(match, `unparsed lockfile override line: ${line}`);
      return [match[1], match[2].replace(/^'(.*)'$/, "$1")];
    })
  );
  assert.deepEqual(locked, { ...PINNED_PNPM_OVERRIDES });
});

test("ensurePinnedPnpm refusal is observable without terminating the test process", () => {
  const errors = [];
  const exits = [];
  ensurePinnedPnpm({
    root: manifestFixture(),
    userAgent: "npm/11.0.0",
    report: message => errors.push(message),
    exit: code => exits.push(code)
  });

  assert.equal(errors.length, 1);
  assert.match(errors[0], /must run under pnpm@9\.15\.1/);
  assert.deepEqual(exits, [1]);
});

test("ensurePinnedPnpm refuses an override mismatch through the same exit path", () => {
  const errors = [];
  const exits = [];
  const result = ensurePinnedPnpm({
    root: manifestFixture({ overrides: { ...PINNED_PNPM_OVERRIDES, hono: "^3.0.0" } }),
    userAgent: "pnpm/9.15.1",
    report: message => errors.push(message),
    exit: code => exits.push(code)
  });

  assert.equal(result.ok, false);
  assert.deepEqual(exits, [1]);
  assert.match(errors[0], /changed hono \(pinned \^4\.13\.7, found \^3\.0\.0\)/);
});

test("ensurePinnedPnpm returns the passing result without reporting or exiting", () => {
  const calls = [];
  const result = ensurePinnedPnpm({
    root: manifestFixture(),
    userAgent: "pnpm/9.15.1",
    report: message => calls.push(message),
    exit: code => calls.push(code)
  });
  assert.deepEqual(result, { ok: true, expected: "9.15.1", actual: "9.15.1" });
  assert.deepEqual(calls, []);
});
