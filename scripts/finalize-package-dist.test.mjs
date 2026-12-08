// Pins the post-compile step of the incremental core/bench builds (C-GATE-incremental-builds-ratchet):
// tsc --incremental judges freshness by content, so the step must (a) restore "no output older than
// its source" after an mtime-only change and (b) recover a dist emptied behind dist/.tsbuildinfo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { inspectCoreDistFreshness } from "../apps/mcp-server/scripts/build-mcp-bundle.mjs";
import {
  BUILD_INFO_FILE,
  BUILD_STAMP_FILE,
  BUILD_STAMP_SCHEMA,
  INCREMENTAL_BUILD_SCRIPT,
  INCREMENTAL_TSC_ARGS,
  assertDistLayout,
  finalizePackageDist,
  resolveBuildCommit,
  sourceDigest,
  sourceOutputPairs,
  writeBuildStamp
} from "./finalize-package-dist.mjs";

const tscBin = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const tempRoots = [];
after(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root, relativePath, content) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** A minimal package with the core/bench layout: rootDir src, outDir dist, no extends. */
function fixturePackage({ rootDir = "src", outDir = "dist" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "serai-finalize-dist-"));
  tempRoots.push(root);
  write(root, "package.json", JSON.stringify({ name: "@fixture/pkg", type: "module" }));
  write(
    root,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        declaration: true,
        skipLibCheck: true,
        types: [],
        rootDir,
        outDir
      },
      include: ["src/**/*.ts"]
    })
  );
  write(root, "src/index.ts", 'export { double } from "./math/double.js";\nexport const name = "fixture";\n');
  write(root, "src/math/double.ts", "export function double(value: number): number {\n  return value * 2;\n}\n");
  write(root, "src/ambient.d.ts", "declare const FIXTURE_AMBIENT: string;\n");
  write(root, "src/notes.md", "not a source\n");
  return root;
}

/** The real compiler with the build script's exact incremental arguments. */
function compile(root) {
  const result = spawnSync(process.execPath, [tscBin, ...INCREMENTAL_TSC_ARGS], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.status;
}

const FIXTURE_COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** Finalize with the real compiler for rebuilds and a fixed commit (fixtures live outside git). */
function finalize(root, options = {}) {
  return finalizePackageDist(root, { runCompiler: compile, resolveCommit: () => FIXTURE_COMMIT, ...options });
}

function compileAndFinalize(root, options = {}) {
  compile(root);
  return finalize(root, options);
}

function readStamp(root) {
  return JSON.parse(readFileSync(join(root, BUILD_STAMP_FILE), "utf8"));
}

function mtime(path) {
  return statSync(path).mtimeMs;
}

/** Push a file's mtime into the future without changing its bytes — what a rebase replay does. */
function bumpMtime(path, seconds = 120) {
  const later = new Date(Date.now() + seconds * 1000);
  utimesSync(path, later, later);
  return later.getTime();
}

describe("finalize-package-dist layout", () => {
  test("pairs every emitting source with its dist .js and skips declarations and non-TypeScript files", () => {
    const root = fixturePackage();
    const pairs = sourceOutputPairs(root).map(({ source, output }) => [
      source.slice(root.length + 1),
      output.slice(root.length + 1)
    ]);
    assert.deepEqual(pairs, [
      ["src/index.ts", "dist/index.js"],
      ["src/math/double.ts", "dist/math/double.js"]
    ]);
  });

  test("refuses a package whose tsconfig does not map src to dist", () => {
    assert.throws(() => assertDistLayout(fixturePackage({ outDir: "build" })), /must set rootDir "src" and outDir "dist".*outDir "build"/);
    assert.throws(() => assertDistLayout(fixturePackage({ rootDir: "." })), /found rootDir "\."/);
  });

  test("refuses a package without TypeScript sources", () => {
    const root = fixturePackage();
    rmSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "src"));
    assert.throws(() => finalizePackageDist(root, { runCompiler: () => assert.fail("must not compile") }), /holds no TypeScript sources/);
  });

  test("the build script is the incremental compile followed by this step, with the buildinfo inside dist", () => {
    assert.equal(
      INCREMENTAL_BUILD_SCRIPT,
      "tsc -p tsconfig.json --incremental --tsBuildInfoFile dist/.tsbuildinfo && node ../../scripts/finalize-package-dist.mjs ."
    );
    assert.equal(BUILD_INFO_FILE, "dist/.tsbuildinfo");
  });
});

describe("finalize-package-dist against the real incremental compiler", () => {
  test("a first build emits every output and needs no reconciliation", () => {
    const root = fixturePackage();
    const result = compileAndFinalize(root);
    assert.deepEqual(result, { rebuilt: false, missing: [], touched: [], stamp: "written" });
    for (const output of ["dist/index.js", "dist/math/double.js", "dist/index.d.ts", BUILD_INFO_FILE, BUILD_STAMP_FILE]) {
      assert.ok(existsSync(join(root, output)), `${output} was not emitted`);
    }
  });

  test("a repeat build with no source change rewrites nothing: bytes and mtimes stay identical", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    const tracked = ["dist/index.js", "dist/math/double.js", "dist/index.d.ts", BUILD_INFO_FILE, BUILD_STAMP_FILE];
    const before = tracked.map((path) => [path, mtime(join(root, path)), readFileSync(join(root, path), "utf8")]);
    const result = compileAndFinalize(root);
    assert.deepEqual(result, { rebuilt: false, missing: [], touched: [], stamp: "unchanged" });
    assert.deepEqual(
      tracked.map((path) => [path, mtime(join(root, path)), readFileSync(join(root, path), "utf8")]),
      before
    );
  });

  test("an mtime-only source change leaves tsc's output older than its source; the step re-stamps exactly that output", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    const untouched = mtime(join(root, "dist/index.js"));
    const outputBytes = readFileSync(join(root, "dist/math/double.js"), "utf8");
    const sourceTime = bumpMtime(join(root, "src/math/double.ts"));

    // The hazard this step exists for: incremental tsc sees unchanged content and emits nothing.
    compile(root);
    assert.ok(mtime(join(root, "dist/math/double.js")) < sourceTime, "tsc re-emitted an unchanged source");

    const result = finalize(root, { now: () => new Date(sourceTime + 1000) });
    assert.deepEqual(result, { rebuilt: false, missing: [], touched: ["dist/math/double.js"], stamp: "unchanged" });
    assert.ok(mtime(join(root, "dist/math/double.js")) >= sourceTime);
    assert.equal(readFileSync(join(root, "dist/math/double.js"), "utf8"), outputBytes, "re-stamping must not rewrite bytes");
    assert.equal(mtime(join(root, "dist/index.js")), untouched, "an output newer than its source is left alone");
  });

  test("the MCP bundle's stale-core guard refuses after an mtime-only change until the step runs", () => {
    // apps/mcp-server/scripts/build-mcp-bundle.mjs (and the hook bundle's twin guard) compare the
    // newest core dist .js with the newest core src .ts. A rebase that replays a commit without
    // changing its bytes bumps the source mtime; incremental tsc then emits nothing.
    const root = fixturePackage();
    compileAndFinalize(root);
    assert.deepEqual(inspectCoreDistFreshness(root), { ok: true });
    bumpMtime(join(root, "src/index.ts"));
    compile(root);
    const refused = inspectCoreDistFreshness(root);
    assert.equal(refused.ok, false);
    assert.match(refused.message, /packages\/core\/dist is older than packages\/core\/src/);

    finalize(root, { now: () => new Date(Date.now() + 600_000) });
    assert.deepEqual(inspectCoreDistFreshness(root), { ok: true });
  });

  test("a content change is re-emitted by tsc itself", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    write(root, "src/math/double.ts", "export function double(value: number): number {\n  return value + value;\n}\n");
    const stampBefore = readStamp(root);
    const result = compileAndFinalize(root);
    assert.deepEqual(result, { rebuilt: false, missing: [], touched: [], stamp: "written" });
    assert.match(readFileSync(join(root, "dist/math/double.js"), "utf8"), /value \+ value/);
    assert.notEqual(readStamp(root).srcDigest, stampBefore.srcDigest, "a content change moves the stamp's digest");
  });

  test("an output deleted behind the buildinfo discards it and recompiles in full", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    rmSync(join(root, "dist/math/double.js"));

    // tsc alone trusts the buildinfo and reports success over the hollow dist.
    compile(root);
    assert.equal(existsSync(join(root, "dist/math/double.js")), false);

    const result = finalize(root);
    assert.deepEqual(result, { rebuilt: true, missing: ["dist/math/double.js"], touched: [], stamp: "unchanged" });
    assert.ok(existsSync(join(root, "dist/math/double.js")));
    assert.ok(existsSync(join(root, BUILD_INFO_FILE)), "the full compile writes a fresh buildinfo");
  });

  test("a dist emptied with a glob that spares the dotfile is rebuilt", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    for (const entry of ["index.js", "index.d.ts", "math"]) rmSync(join(root, "dist", entry), { recursive: true, force: true });
    compile(root);
    const result = finalize(root);
    assert.equal(result.rebuilt, true);
    assert.deepEqual(result.missing, ["dist/index.js", "dist/math/double.js"]);
    assert.ok(existsSync(join(root, "dist/index.js")) && existsSync(join(root, "dist/math/double.js")));
  });

  test("a type error still fails the incremental build on every run, not only the first", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    write(root, "src/math/double.ts", "export function double(value: number): number {\n  return `${value}`;\n}\n");
    for (let run = 0; run < 2; run += 1) {
      const result = spawnSync(process.execPath, [tscBin, ...INCREMENTAL_TSC_ARGS], { cwd: root, encoding: "utf8" });
      assert.notEqual(result.status, 0, `run ${run} passed over a type error`);
      assert.match(result.stdout, /TS2322/);
    }
  });
});

describe("finalize-package-dist build stamp (B-L2-code-identity)", () => {
  test("the stamp names the schema, package, commit, and a digest of the emitting sources only", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    const stamp = readStamp(root);
    assert.deepEqual(Object.keys(stamp), ["schema", "package", "commit", "srcDigest", "sourceFiles"], "no build time: dist stays reproducible");
    assert.equal(stamp.schema, BUILD_STAMP_SCHEMA);
    assert.equal(stamp.package, "@fixture/pkg");
    assert.equal(stamp.commit, FIXTURE_COMMIT);
    assert.equal(stamp.sourceFiles, 2, "src/ambient.d.ts and src/notes.md are not emitting sources");
    assert.match(stamp.srcDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(sourceDigest(join(root, "src")), { digest: stamp.srcDigest, files: 2 });
  });

  test("the digest follows content and paths, never mtimes or non-emitting files", () => {
    const root = fixturePackage();
    const base = sourceDigest(join(root, "src")).digest;
    bumpMtime(join(root, "src/index.ts"));
    write(root, "src/notes.md", "edited notes\n");
    write(root, "src/ambient.d.ts", "declare const OTHER: number;\n");
    assert.equal(sourceDigest(join(root, "src")).digest, base);

    write(root, "src/math/double.ts", "export const double = (value: number) => value * 2;\n");
    const edited = sourceDigest(join(root, "src")).digest;
    assert.notEqual(edited, base);

    const renamed = fixturePackage();
    rmSync(join(renamed, "src/math/double.ts"));
    write(renamed, "src/math/twice.ts", "export function double(value: number): number {\n  return value * 2;\n}\n");
    assert.notEqual(sourceDigest(join(renamed, "src")).digest, base, "the same bytes under another path are another source tree");
  });

  test("a new commit over unchanged sources rewrites only the stamp", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    const output = join(root, "dist/index.js");
    const outputMtime = mtime(output);
    const next = "fedcba9876543210fedcba9876543210fedcba98";
    const result = compileAndFinalize(root, { resolveCommit: () => next });
    assert.equal(result.stamp, "written");
    assert.equal(readStamp(root).commit, next);
    assert.equal(mtime(output), outputMtime);
  });

  test("writeBuildStamp leaves an identical stamp untouched and replaces a different one atomically", () => {
    const root = fixturePackage();
    mkdirSync(join(root, "dist"), { recursive: true });
    assert.equal(writeBuildStamp(root, { commit: "unknown", packageName: "@fixture/pkg" }).written, true);
    const before = mtime(join(root, BUILD_STAMP_FILE));
    assert.equal(writeBuildStamp(root, { commit: "unknown", packageName: "@fixture/pkg" }).written, false);
    assert.equal(mtime(join(root, BUILD_STAMP_FILE)), before);
    writeFileSync(join(root, BUILD_STAMP_FILE), "{ torn");
    assert.equal(writeBuildStamp(root, { commit: "unknown", packageName: "@fixture/pkg" }).written, true);
    assert.equal(readStamp(root).commit, "unknown");
  });

  test("a stamp cut short or emptied is rewritten whole by the next build, never kept", () => {
    for (const torn of ["", "{\n  \"schema\": \"serai-dist-stamp.v1\",\n  \"pack"]) {
      const root = fixturePackage();
      mkdirSync(join(root, "dist"), { recursive: true });
      writeFileSync(join(root, BUILD_STAMP_FILE), torn);
      assert.equal(writeBuildStamp(root, { commit: FIXTURE_COMMIT, packageName: "@fixture/pkg" }).written, true);
      const stamp = readStamp(root);
      assert.equal(stamp.schema, BUILD_STAMP_SCHEMA);
      assert.equal(stamp.commit, FIXTURE_COMMIT);
      assert.equal(stamp.srcDigest, sourceDigest(join(root, "src")).digest);
    }
  });

  test("writeBuildStamp stages under a name no other writer of this process id can share, and leaves none behind", () => {
    const root = fixturePackage();
    mkdirSync(join(root, "dist"), { recursive: true });
    // The name the stamp used to stage under: one per process id.
    const pidOnlyStaging = `${join(root, BUILD_STAMP_FILE)}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another build's staging bytes");
    assert.equal(writeBuildStamp(root, { commit: "unknown", packageName: "@fixture/pkg" }).written, true);
    assert.equal(readFileSync(pidOnlyStaging, "utf8"), "another build's staging bytes");
    assert.equal(readStamp(root).commit, "unknown");
    assert.deepEqual(
      readdirSync(join(root, "dist")).filter((name) => name.endsWith(".tmp")),
      [`.serai-build-stamp.json.${process.pid}.tmp`]
    );
  });

  test("the commit is git HEAD, else a hex SERAI_COMMIT, else unknown", () => {
    const outside = fixturePackage();
    const ceiling = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(outside) };
    delete ceiling.SERAI_COMMIT;
    assert.equal(resolveBuildCommit(outside, ceiling), "unknown");
    assert.equal(resolveBuildCommit(outside, { ...ceiling, SERAI_COMMIT: " abc1234 " }), "abc1234");
    assert.equal(resolveBuildCommit(outside, { ...ceiling, SERAI_COMMIT: "not-a-sha" }), "unknown");

    const repo = fixturePackage();
    const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8", env: ceiling });
    git("init", "--quiet");
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "--quiet", "--allow-empty", "-m", "fixture");
    const head = git("rev-parse", "HEAD").stdout.trim();
    assert.match(head, /^[0-9a-f]{40}$/);
    assert.equal(resolveBuildCommit(repo, { ...ceiling, SERAI_COMMIT: "abc1234" }), head);
  });

  test("the command-line entry stamps a real build", () => {
    const root = fixturePackage();
    compile(root);
    const script = join(dirname(new URL(import.meta.url).pathname), "finalize-package-dist.mjs");
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root), SERAI_COMMIT: "abc1234" };
    const result = spawnSync(process.execPath, [script, "."], { cwd: root, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readStamp(root).commit, "abc1234");
    assert.equal(readStamp(root).srcDigest, sourceDigest(join(root, "src")).digest);
  });
});

describe("finalize-package-dist failure paths", () => {
  test("a failing full rebuild is an error, not a silent pass", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    rmSync(join(root, "dist/index.js"));
    assert.throws(() => finalize(root, { runCompiler: () => 2 }), /full rebuild after missing outputs \(dist\/index\.js\) failed with exit 2/);
    assert.equal(existsSync(join(root, BUILD_INFO_FILE)), false, "the untrustworthy buildinfo is discarded before recompiling");
  });

  test("an output still missing after the full rebuild is an error", () => {
    const root = fixturePackage();
    compileAndFinalize(root);
    rmSync(join(root, "dist/index.js"));
    let calls = 0;
    assert.throws(
      () => finalize(root, { runCompiler: () => (calls += 1, 0) }),
      /outputs still missing after a full rebuild: dist\/index\.js/
    );
    assert.equal(calls, 1, "exactly one full rebuild is attempted");
  });

  test("the command-line entry exits non-zero with the reason", () => {
    const root = fixturePackage({ outDir: "lib" });
    const script = join(dirname(new URL(import.meta.url).pathname), "finalize-package-dist.mjs");
    const result = spawnSync(process.execPath, [script, "."], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[finalize-package-dist\] @fixture\/pkg: .*outDir "lib"/);
  });
});
