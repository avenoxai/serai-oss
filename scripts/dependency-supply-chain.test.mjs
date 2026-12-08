// Dependency supply-chain contract (FE-Q1 + FE-Q11, wave-vq-0924).
//
// Two pins, both read from the checked-in root manifest and pnpm-lock.yaml. No network, no
// install, no `pnpm audit` (advisory databases move; this gate must stay deterministic).
//
// 1. Install-script allowlist (FE-Q11). pnpm 9 runs every dependency's preinstall / install /
//    postinstall script unless the root manifest declares `pnpm.onlyBuiltDependencies`. Once it
//    is declared, only the named packages run theirs and pnpm prints the rest as "build scripts
//    that were ignored". Deleting the list silently hands every package in the tree install-time
//    code execution again, so it must stay declared. Every name on it must resolve in the
//    lockfile (a stale name pre-authorises whatever package later arrives under that name), and
//    every name must carry evidence in REQUIRED_INSTALL_SCRIPTS below.
//    To add a package, prove it breaks without its script: a fresh
//    `pnpm install --frozen-lockfile --config.side-effects-cache=false` with the package left off
//    the list, then load it. Deliberately NOT listed (checked the same way on 2026-09-24):
//    esbuild (its postinstall only re-validates and hardlinks the binary pnpm already installed
//    from the @esbuild/<platform> optional dependency; the JS API, the bin shim and tsx all work
//    without it) and sharp (0.35 ships no install script; prebuilt @img/sharp-* binaries).
//
// 2. Patched floors (FE-Q1 and the same wave's transitive bumps). Every locked version of each
//    package must sit at or above the first release that fixes the named advisories. Floors only
//    move up, so they do not rot; a package that leaves the tree passes, except where `required`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Packages allowed to run install scripts, each with the evidence that it needs to. */
export const REQUIRED_INSTALL_SCRIPTS = Object.freeze({
  "better-sqlite3":
    "install fetches (prebuild-install) or compiles (node-gyp) the native binding; without it require() throws " +
    '"Could not locate the bindings file" (core, cli and mcp-server SQLite store)'
});

/**
 * First patched release per advisory set. `sameMajor` scopes a floor to its own major line, for
 * transitive packages where another major can legitimately enter the tree with its own history.
 */
export const PATCHED_FLOORS = Object.freeze([
  {
    name: "next",
    major: 15,
    min: "15.5.24",
    required: true,
    advisories: [
      "GHSA-m99w-x7hq-7vfj",
      "GHSA-89xv-2m56-2m9x",
      "GHSA-68g3-v927-f742",
      "GHSA-4633-3j49-mh5q",
      "GHSA-4c39-4ccg-62r3",
      "GHSA-p9j2-gv94-2wf4",
      "GHSA-q8wf-6r8g-63ch",
      "GHSA-955p-x3mx-jcvp",
      "GHSA-2xp9-vwfh-vxw4",
      "GHSA-p293-qw3h-jr36"
    ]
  },
  { name: "sharp", min: "0.35.4", advisories: ["GHSA-f88m-g3jw-g9cj", "GHSA-rgj7-g3m4-5g8c"] },
  { name: "fast-uri", min: "3.1.6", sameMajor: true, advisories: ["GHSA-v2hh-gcrm-f6hx", "GHSA-7p8r-x3mc-p8w7", "GHSA-f65p-4m7j-42xc", "GHSA-fph4-wmhf-6fwf", "GHSA-jqff-g426-hqxp", "GHSA-4c8g-83qw-93j6"] },
  { name: "ip-address", min: "10.3.1", sameMajor: true, advisories: ["GHSA-mwp4-54f8-5fhr"] },
  { name: "postcss", min: "8.5.23", sameMajor: true, advisories: ["GHSA-r28c-9q8g-f849", "GHSA-fxqj-rqcc-2cmp"] },
  { name: "nanoid", min: "3.3.18", sameMajor: true, advisories: ["GHSA-28wg-ghj8-5hjv", "GHSA-2v37-7h3g-55p8"] },
  { name: "browserslist", min: "4.28.7", sameMajor: true, advisories: ["GHSA-c83g-rgw3-j3cx", "GHSA-73wf-gq98-2v4g"] },
  { name: "brace-expansion", min: "2.1.4", sameMajor: true, advisories: ["GHSA-3jxr-9vmj-r5cp", "GHSA-mh99-v99m-4gvg", "GHSA-rgw5-rvv9-x895"] },
  { name: "brace-expansion", min: "5.0.9", sameMajor: true, advisories: ["GHSA-3jxr-9vmj-r5cp", "GHSA-mh99-v99m-4gvg", "GHSA-rgw5-rvv9-x895"] },
  { name: "hono", min: "4.13.7", sameMajor: true, advisories: ["GHSA-8j4g-w8fx-2239", "GHSA-f23p-vx2j-j53r", "GHSA-79qm-7rj5-m7r9", "GHSA-54fx-42gc-7vw4", "GHSA-gqvv-2mrq-wpjv", "GHSA-g6gw-c38x-mqfc", "GHSA-crvj-82cr-hjcx", "GHSA-hxh3-vqpv-xpqv"] },
  { name: "qs", min: "6.16.0", sameMajor: true, advisories: ["GHSA-x5fp-wj9c-mxmx", "GHSA-4mjr-xmp4-gh2g"] },
  { name: "@hono/node-server", min: "1.19.15", sameMajor: true, advisories: ["GHSA-frvp-7c67-39w9"] },
  { name: "body-parser", min: "2.3.0", sameMajor: true, advisories: ["GHSA-v422-hmwv-36x6"] },
  { name: "postcss-selector-parser", min: "6.1.3", sameMajor: true, advisories: ["GHSA-w9m9-85wc-3x92"] }
]);

/** name -> sorted unique versions, from the lockfile's `packages:` section. */
export function parseLockedPackages(lockText) {
  const start = lockText.search(/^packages:\s*$/m);
  if (start < 0) throw new Error("lockfile has no packages: section");
  const rest = lockText.slice(start).split("\n").slice(1);
  const locked = new Map();
  for (const line of rest) {
    if (/^\S/.test(line)) break; // next top-level section (snapshots:)
    const match = /^ {2}(?:'([^']+)'|([^\s']+)):\s*$/.exec(line);
    if (!match) continue;
    const key = (match[1] ?? match[2]).replace(/\(.*$/, ""); // peer suffix, snapshot-style keys
    const at = key.lastIndexOf("@");
    if (at <= 0) throw new Error(`lockfile package key without a version: ${key}`);
    const name = key.slice(0, at);
    const version = key.slice(at + 1);
    const versions = locked.get(name) ?? new Set();
    versions.add(version);
    locked.set(name, versions);
  }
  return new Map([...locked].map(([name, versions]) => [name, [...versions].sort(compareVersions)]));
}

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error(`not a semver version: ${JSON.stringify(version)}`);
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] ?? null };
}

/** Numeric semver order; a prerelease sorts below its release. Prerelease tags compare as strings. */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

/** Human-readable offenders: locked versions below a floor, and required packages that are gone. */
export function floorOffenders(locked, floors) {
  const offenders = [];
  for (const floor of floors) {
    const versions = locked.get(floor.name) ?? [];
    if (versions.length === 0) {
      if (floor.required) offenders.push(`${floor.name} is not in the lockfile`);
      continue;
    }
    const floorMajor = parseVersion(floor.min).core[0];
    for (const version of versions) {
      const versionMajor = parseVersion(version).core[0];
      if (floor.major !== undefined && versionMajor !== floor.major) {
        const hasMajorFloor = floors.some((candidate) => candidate.name === floor.name && candidate.major === versionMajor);
        if (!hasMajorFloor && !offenders.some((problem) => problem.startsWith(`${floor.name}@${version} has no patched floor`))) {
          offenders.push(`${floor.name}@${version} has no patched floor for major ${versionMajor}`);
        }
        continue;
      }
      if (floor.sameMajor && parseVersion(version).core[0] !== floorMajor) continue;
      if (compareVersions(version, floor.min) < 0) {
        offenders.push(`${floor.name}@${version} < ${floor.min} (${floor.advisories.join(", ")})`);
      }
    }
  }
  return offenders;
}

/** Problems with the root manifest's install-script allowlist, checked against the lockfile. */
export function allowlistProblems(rootManifest, locked, requiredScripts = REQUIRED_INSTALL_SCRIPTS) {
  const pnpm = rootManifest?.pnpm ?? {};
  const problems = [];
  if (pnpm.neverBuiltDependencies !== undefined) {
    problems.push("pnpm.neverBuiltDependencies is set; pnpm ignores it once onlyBuiltDependencies exists, so it only misleads");
  }
  if (pnpm.onlyBuiltDependenciesFile !== undefined) {
    problems.push("pnpm.onlyBuiltDependenciesFile extends the allowlist from a second place; keep the list in package.json");
  }
  const allowlist = pnpm.onlyBuiltDependencies;
  if (allowlist === undefined) {
    problems.push("pnpm.onlyBuiltDependencies is not declared; every dependency may run install scripts");
    return problems;
  }
  if (!Array.isArray(allowlist) || allowlist.some((name) => typeof name !== "string" || name.length === 0)) {
    problems.push("pnpm.onlyBuiltDependencies must be an array of package names");
    return problems;
  }
  const seen = new Set();
  for (const name of allowlist) {
    if (seen.has(name)) problems.push(`${name} is listed twice`);
    seen.add(name);
    if (!locked.has(name)) problems.push(`${name} is allowed to run install scripts but is not in the lockfile`);
    if (!Object.hasOwn(requiredScripts, name)) problems.push(`${name} is allowed without recorded evidence in REQUIRED_INSTALL_SCRIPTS`);
  }
  for (const name of Object.keys(requiredScripts)) {
    if (locked.has(name) && !seen.has(name)) problems.push(`${name} needs its install script but is not allowed to run it`);
  }
  return problems;
}

function readRootManifest() {
  return JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
}

function readLockedPackages() {
  return parseLockedPackages(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
}

const SAMPLE_LOCK = [
  "lockfileVersion: '9.0'",
  "",
  "importers:",
  "",
  "  .:",
  "    dependencies:",
  "      next:",
  "        specifier: ^15.5.26",
  "        version: 15.5.26(react@19.2.6)",
  "",
  "packages:",
  "",
  "  '@img/sharp-darwin-arm64@0.35.4':",
  "    resolution: {integrity: sha512-FAKE}",
  "    engines: {node: '>=20.9.0'}",
  "",
  "  brace-expansion@2.1.7:",
  "    resolution: {integrity: sha512-FAKE}",
  "",
  "  brace-expansion@5.0.12:",
  "    resolution: {integrity: sha512-FAKE}",
  "",
  "  next@15.5.26:",
  "    resolution: {integrity: sha512-FAKE}",
  "",
  "snapshots:",
  "",
  "  next@15.5.18(react@19.2.6):",
  "    dependencies:",
  "      sharp: 0.34.5",
  ""
].join("\n");

describe("parseLockedPackages", () => {
  it("reads quoted scoped keys and plain keys, merging versions per name", () => {
    const locked = parseLockedPackages(SAMPLE_LOCK);
    assert.deepEqual(locked.get("@img/sharp-darwin-arm64"), ["0.35.4"]);
    assert.deepEqual(locked.get("brace-expansion"), ["2.1.7", "5.0.12"]);
  });

  it("stops at snapshots: so a snapshot key never counts as a locked package", () => {
    assert.deepEqual(parseLockedPackages(SAMPLE_LOCK).get("next"), ["15.5.26"]);
  });

  it("ignores importer specifiers and nested resolution lines", () => {
    const locked = parseLockedPackages(SAMPLE_LOCK);
    assert.equal(locked.has("resolution"), false);
    assert.equal(locked.has("specifier"), false);
    assert.equal(locked.size, 3);
  });

  it("strips a peer suffix and still reads a lockfile with no snapshots section", () => {
    const locked = parseLockedPackages("packages:\n\n  sharp@0.35.4(@types/node@22.19.19):\n    resolution: {}\n");
    assert.deepEqual(locked.get("sharp"), ["0.35.4"]);
  });

  it("fails closed when the packages section is missing", () => {
    assert.throws(() => parseLockedPackages("lockfileVersion: '9.0'\nimporters:\n"), /lockfile has no packages: section/);
  });

  it("fails closed on a package key without a version", () => {
    assert.throws(() => parseLockedPackages("packages:\n  sharp:\n"), /package key without a version: sharp/);
  });
});

describe("compareVersions", () => {
  for (const [left, right, expected] of [
    ["15.5.24", "15.5.24", 0],
    ["15.5.26", "15.5.24", 1],
    ["15.5.18", "15.5.24", -1],
    ["16.0.0", "15.5.24", 1],
    ["0.34.5", "0.35.4", -1],
    ["10.10.0", "10.3.1", 1],
    ["15.5.24-canary.1", "15.5.24", -1],
    ["15.5.24-canary.2", "15.5.24-canary.1", 1],
    ["1.2.3+build.9", "1.2.3", 0]
  ]) {
    it(`orders ${left} vs ${right} as ${expected}`, () => {
      assert.equal(compareVersions(left, right), expected);
      assert.equal(compareVersions(right, left), -expected || 0);
    });
  }

  it("refuses a dist-tag or range instead of guessing", () => {
    assert.throws(() => compareVersions("latest", "1.0.0"), /not a semver version: "latest"/);
    assert.throws(() => compareVersions("1.0.0", "^1.0.0"), /not a semver version: "\^1\.0\.0"/);
  });
});

describe("floorOffenders", () => {
  const floors = [
    { name: "next", major: 15, min: "15.5.24", required: true, advisories: ["GHSA-TEST-0001"] },
    { name: "brace-expansion", min: "2.1.4", sameMajor: true, advisories: ["GHSA-TEST-0002"] },
    { name: "brace-expansion", min: "5.0.9", sameMajor: true, advisories: ["GHSA-TEST-0002"] },
    { name: "fast-uri", min: "3.1.6", sameMajor: true, advisories: ["GHSA-TEST-0003"] }
  ];

  it("passes when every locked version is at or above its floor", () => {
    const locked = new Map([
      ["next", ["15.5.24"]],
      ["brace-expansion", ["2.1.7", "5.0.12"]]
    ]);
    assert.deepEqual(floorOffenders(locked, floors), []);
  });

  it("names each version below its floor with the advisories it still carries", () => {
    const locked = new Map([
      ["next", ["15.5.18"]],
      ["brace-expansion", ["2.1.0", "5.0.6"]]
    ]);
    assert.deepEqual(floorOffenders(locked, floors), [
      "next@15.5.18 < 15.5.24 (GHSA-TEST-0001)",
      "brace-expansion@2.1.0 < 2.1.4 (GHSA-TEST-0002)",
      "brace-expansion@5.0.6 < 5.0.9 (GHSA-TEST-0002)"
    ]);
  });

  it("fails closed when a package moves to a major line without a patched floor", () => {
    assert.deepEqual(floorOffenders(new Map([["next", ["16.0.0"]]]), floors), ["next@16.0.0 has no patched floor for major 16"]);
  });

  it("still flags a downgrade, below a major-scoped floor's line or an unscoped floor", () => {
    assert.deepEqual(floorOffenders(new Map([["next", ["14.2.35"]]]), floors), ["next@14.2.35 has no patched floor for major 14"]);
    const unscoped = [{ name: "sharp", min: "0.35.4", advisories: ["GHSA-TEST-0005"] }];
    assert.deepEqual(floorOffenders(new Map([["sharp", ["0.34.5"]]]), unscoped), ["sharp@0.34.5 < 0.35.4 (GHSA-TEST-0005)"]);
  });

  it("checks each locked major against its own line's floor once several lines are recorded", () => {
    const lines = [
      { name: "next", major: 15, min: "15.5.24", required: true, advisories: ["GHSA-TEST-0001"] },
      { name: "next", major: 16, min: "16.0.7", advisories: ["GHSA-TEST-0004"] }
    ];
    assert.deepEqual(floorOffenders(new Map([["next", ["15.5.24", "16.0.7"]]]), lines), []);
    assert.deepEqual(floorOffenders(new Map([["next", ["15.5.18", "16.0.6"]]]), lines), [
      "next@15.5.18 < 15.5.24 (GHSA-TEST-0001)",
      "next@16.0.6 < 16.0.7 (GHSA-TEST-0004)"
    ]);
    assert.deepEqual(floorOffenders(new Map([["next", ["17.0.0"]]]), lines), ["next@17.0.0 has no patched floor for major 17"]);
  });

  it("leaves another major alone when the floor is scoped to its own line", () => {
    const locked = new Map([
      ["next", ["15.5.24"]],
      ["brace-expansion", ["1.1.12"]],
      ["fast-uri", ["2.4.0"]]
    ]);
    assert.deepEqual(floorOffenders(locked, floors), []);
  });

  it("requires a required package to stay locked, and lets an optional one leave", () => {
    assert.deepEqual(floorOffenders(new Map(), floors), ["next is not in the lockfile"]);
  });
});

describe("allowlistProblems", () => {
  const locked = new Map([
    ["better-sqlite3", ["12.11.1"]],
    ["esbuild", ["0.28.1"]]
  ]);
  const evidence = { "better-sqlite3": "native binding" };

  it("accepts a declared list whose names are locked and evidenced", () => {
    assert.deepEqual(allowlistProblems({ pnpm: { onlyBuiltDependencies: ["better-sqlite3"] } }, locked, evidence), []);
  });

  it("fails when the allowlist is not declared at all", () => {
    const problems = allowlistProblems({ pnpm: { overrides: {} } }, locked, evidence);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /onlyBuiltDependencies is not declared; every dependency may run install scripts/);
  });

  it("fails when the manifest has no pnpm block", () => {
    assert.match(allowlistProblems({}, locked, evidence).join("\n"), /onlyBuiltDependencies is not declared/);
  });

  for (const bad of ["better-sqlite3", { name: "better-sqlite3" }, ["better-sqlite3", ""], [7]]) {
    it(`rejects a malformed allowlist ${JSON.stringify(bad)}`, () => {
      assert.deepEqual(allowlistProblems({ pnpm: { onlyBuiltDependencies: bad } }, locked, evidence), [
        "pnpm.onlyBuiltDependencies must be an array of package names"
      ]);
    });
  }

  it("rejects a name that is not in the lockfile", () => {
    const problems = allowlistProblems({ pnpm: { onlyBuiltDependencies: ["better-sqlite3", "left-pad"] } }, locked, {
      ...evidence,
      "left-pad": "test"
    });
    assert.deepEqual(problems, ["left-pad is allowed to run install scripts but is not in the lockfile"]);
  });

  it("rejects an allowed name without recorded evidence", () => {
    const problems = allowlistProblems({ pnpm: { onlyBuiltDependencies: ["better-sqlite3", "esbuild"] } }, locked, evidence);
    assert.deepEqual(problems, ["esbuild is allowed without recorded evidence in REQUIRED_INSTALL_SCRIPTS"]);
  });

  it("rejects a duplicate entry", () => {
    const problems = allowlistProblems({ pnpm: { onlyBuiltDependencies: ["better-sqlite3", "better-sqlite3"] } }, locked, evidence);
    assert.deepEqual(problems, ["better-sqlite3 is listed twice"]);
  });

  it("rejects an empty list while a locked package still needs its script", () => {
    const problems = allowlistProblems({ pnpm: { onlyBuiltDependencies: [] } }, locked, evidence);
    assert.deepEqual(problems, ["better-sqlite3 needs its install script but is not allowed to run it"]);
  });

  it("accepts an empty list once no locked package needs a script", () => {
    assert.deepEqual(allowlistProblems({ pnpm: { onlyBuiltDependencies: [] } }, new Map([["esbuild", ["0.28.1"]]]), evidence), []);
  });

  it("flags neverBuiltDependencies and onlyBuiltDependenciesFile as misleading second sources", () => {
    const problems = allowlistProblems(
      { pnpm: { onlyBuiltDependencies: ["better-sqlite3"], neverBuiltDependencies: ["esbuild"], onlyBuiltDependenciesFile: "allow.json" } },
      locked,
      evidence
    );
    assert.equal(problems.length, 2);
    assert.match(problems[0], /neverBuiltDependencies is set; pnpm ignores it/);
    assert.match(problems[1], /onlyBuiltDependenciesFile extends the allowlist from a second place/);
  });
});

describe("repository dependency policy", () => {
  it("declares the Node.js runtime floor used by CI and production images", () => {
    assert.deepEqual(readRootManifest().engines, { node: ">=22" });
  });

  it("records every patched floor on its own major line with unique GHSA ids", () => {
    for (const floor of PATCHED_FLOORS) {
      const label = `${floor.name}@${floor.min}`;
      if (floor.major !== undefined) assert.equal(parseVersion(floor.min).core[0], floor.major, `${label} sits outside its major ${floor.major}`);
      assert.ok(floor.advisories.length > 0, `${label} names no advisory`);
      assert.equal(new Set(floor.advisories).size, floor.advisories.length, `${label} repeats an advisory id`);
      for (const id of floor.advisories) assert.match(id, /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/, `${label}: ${id}`);
    }
  });

  it("declares an install-script allowlist that matches the lockfile and the recorded evidence", () => {
    assert.deepEqual(allowlistProblems(readRootManifest(), readLockedPackages()), []);
  });

  it("locks no package below the first release that fixes its recorded advisories", () => {
    assert.deepEqual(floorOffenders(readLockedPackages(), PATCHED_FLOORS), []);
  });

  it("keeps the web app's next dependency floor at or above the patched release", () => {
    const web = JSON.parse(readFileSync(join(repoRoot, "apps/web/package.json"), "utf8"));
    const floor = /^[\^~]?(\d+\.\d+\.\d+)$/.exec(web.dependencies.next);
    assert.ok(floor, `apps/web next specifier ${JSON.stringify(web.dependencies.next)} is not a simple ^x.y.z floor`);
    const major = parseVersion(floor[1]).core[0];
    const patched = PATCHED_FLOORS.find((entry) => entry.name === "next" && entry.major === major)?.min;
    assert.ok(patched, `apps/web next major ${major} has no recorded patched floor`);
    assert.ok(compareVersions(floor[1], patched) >= 0, `apps/web next specifier ${web.dependencies.next} allows a release below ${patched}`);
  });
});
