// Workspace-manifest licensing contract (gptpro-0916 W-41-14, issue-41 ledger #10/#56).
//
// Every supplied manifest — the root plus one per pnpm workspace — lacked a `license`
// field while `LICENSE` (Apache-2.0) had been committed since e5a514d0f. SPDX metadata
// and publication are separate decisions (D-4): the grant belongs in `license`, and
// `"private": true` is what keeps `npm publish` from firing. This gate pins both halves
// so neither can be flipped by accident, and derives the manifest list from
// pnpm-workspace.yaml so a new workspace fails here until it declares the same terms.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { describe } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { sourceTsconfigPath } from "../apps/cli/scripts/source-environment.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUILD_INFO_FILE, INCREMENTAL_BUILD_SCRIPT } from "./finalize-package-dist.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const EXPECTED_LICENSE = "Apache-2.0";

/** The `packages:` globs pnpm resolves workspaces from. Only the `<dir>/*` shape is used here. */
export function workspaceGlobs(yaml) {
  const packagesAt = yaml.indexOf("packages:");
  assert.ok(packagesAt >= 0, "pnpm-workspace.yaml no longer declares a packages: list");
  return [...yaml.slice(packagesAt).matchAll(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/gm)].map((match) => match[1]);
}

/** Expand one glob into repo-relative manifest paths that exist on disk. */
export function manifestsForGlob(root, glob) {
  const match = /^(.+)\/\*$/.exec(glob);
  assert.ok(match, `unsupported workspace glob ${glob}; this gate only understands "<dir>/*"`);
  const parent = join(root, match[1]);
  return readdirSync(parent)
    .filter((entry) => {
      try {
        return statSync(join(parent, entry, "package.json")).isFile();
      } catch {
        return false;
      }
    })
    .sort()
    .map((entry) => `${match[1]}/${entry}/package.json`);
}

/** Every supplied manifest: the root manifest plus one per resolved workspace. */
export function suppliedManifests(root) {
  const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const globs = workspaceGlobs(yaml);
  assert.ok(globs.length > 0, "pnpm-workspace.yaml resolved no workspace globs");
  return ["package.json", ...globs.flatMap((glob) => manifestsForGlob(root, glob))];
}

function readManifest(relativePath) {
  return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8"));
}

test("workspaceGlobs reads the declared package globs", () => {
  assert.deepEqual(workspaceGlobs('packages:\n  - "apps/*"\n  - "packages/*"\n'), ["apps/*", "packages/*"]);
});

test("workspaceGlobs fails closed when the packages list is gone", () => {
  assert.throws(() => workspaceGlobs("onlyBuiltDependencies:\n  - esbuild\n"), /no longer declares a packages: list/);
});

test("manifestsForGlob refuses a glob shape it cannot expand", () => {
  assert.throws(() => manifestsForGlob(repoRoot, "apps/**"), /only understands/);
});

test("suppliedManifests covers the root and every live workspace", () => {
  const manifests = suppliedManifests(repoRoot);
  assert.ok(manifests.includes("package.json"), "the root manifest must be covered");
  // Derived, never hand-listed: adding a workspace adds a row here automatically.
  for (const expected of [
    "apps/cli/package.json",
    "apps/mcp-server/package.json",
    "apps/web/package.json",
    "packages/bench/package.json",
    "packages/core/package.json"
  ]) {
    assert.ok(manifests.includes(expected), `${expected} is missing from the derived manifest set`);
  }
  assert.equal(new Set(manifests).size, manifests.length, "manifest list has duplicates");
});

test("every supplied manifest declares the Apache-2.0 grant", () => {
  const offenders = [];
  for (const relativePath of suppliedManifests(repoRoot)) {
    const manifest = readManifest(relativePath);
    if (manifest.license !== EXPECTED_LICENSE) offenders.push(`${relativePath}: license=${JSON.stringify(manifest.license)}`);
  }
  assert.deepEqual(offenders, [], `manifests missing "license": "${EXPECTED_LICENSE}"`);
});

test("every supplied manifest stays private — the grant is not a publication decision", () => {
  const offenders = [];
  for (const relativePath of suppliedManifests(repoRoot)) {
    const manifest = readManifest(relativePath);
    if (manifest.private !== true) offenders.push(`${relativePath}: private=${JSON.stringify(manifest.private)}`);
  }
  assert.deepEqual(offenders, [], 'manifests must keep "private": true (D-4)');
});

test("the declared license matches the LICENSE file that ships beside it", () => {
  const license = readFileSync(join(repoRoot, "LICENSE"), "utf8");
  assert.match(license, /Apache License/);
  assert.match(license, /Version 2\.0/);
});

test("every Vitest workspace test script delegates to the shared package runner", () => {
  const workspaces = suppliedManifests(repoRoot).filter(path => path !== "package.json");
  assert.equal(workspaces.length, 5, "review a newly added workspace before including it");
  for (const path of workspaces) {
    const script = readManifest(path).scripts?.test;
    assert.equal(script, "node ../../scripts/run-package-tests.mjs", `${path} must use the lock and silence watchdog`);
  }
});


describe("sourceTsconfigPath", () => {
  for (const [name, url, expected, windows] of [
    ["Windows drive", "file:///C:/Serai%20Project/apps/cli/scripts/source-environment.mjs", String.raw`C:\Serai Project\apps\cli\tsconfig.source.json`, true],
    ["Windows UNC", "file://host/share/Serai%20Project/apps/cli/scripts/source-environment.mjs", String.raw`\\host\share\Serai Project\apps\cli\tsconfig.source.json`, true],
    ["POSIX", "file:///repo/Serai%20Project/apps/cli/scripts/source-environment.mjs", "/repo/Serai Project/apps/cli/tsconfig.source.json", false]
  ]) {
    test(`${name} source config paths are absolute and decode spaces`, () => {
      assert.equal(sourceTsconfigPath(url, { windows }), expected);
    });
  }
  test("both source scripts use Node preloads and export the owning config from an unrelated cwd", t => {
    const cliRoot = join(repoRoot, "apps/cli");
    const scripts = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")).scripts;
    const directory = mkdtempSync(join(tmpdir(), "serai-source-env-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    for (const name of ["dev", "dev:hook"]) {
      const script = scripts[name];
      assert.match(script, /^node --import \.\/scripts\/source-environment\.mjs /u);
      assert.ok(script.indexOf("--import ./scripts/source-environment.mjs") < script.indexOf("--import tsx"));
      // Node's ESM loader rejects a bare `C:\...` path on Windows; --import needs a file:// URL.
      const result = spawnSync(process.execPath, ["--import", pathToFileURL(join(cliRoot, "scripts/source-environment.mjs")).href,
        "--input-type=module", "--eval", "process.stdout.write(process.env.TSX_TSCONFIG_PATH)"], {
        cwd: directory, encoding: "utf8", env: { TSX_TSCONFIG_PATH: "wrong-relative-config.json" }
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, join(cliRoot, "tsconfig.source.json"));
    }
  });
});

// C-GATE-incremental-builds-ratchet: core and bench are compiled several times per FULL gate
// (ratchet dependency build, `pnpm -r build`, the web provenance build, perf:protect, test
// beforeAlls). Their build is incremental, with the buildinfo INSIDE dist so deleting dist forces a
// full rebuild, followed by the finalize step (scripts/finalize-package-dist.mjs).
const INCREMENTAL_PACKAGES = ["packages/core", "packages/bench"];

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8"));
}

test("core and bench build incrementally with the buildinfo under dist, then finalize", () => {
  assert.match(BUILD_INFO_FILE, /^dist\//, "the buildinfo must live under dist/");
  for (const dir of INCREMENTAL_PACKAGES) {
    const script = readManifest(`${dir}/package.json`).scripts?.build;
    assert.equal(script, INCREMENTAL_BUILD_SCRIPT, `${dir} build script`);
    assert.match(script, /--incremental --tsBuildInfoFile dist\/\.tsbuildinfo/);
  }
});

test("incremental stays out of every tsconfig, so typecheck and the ratchet never share or poison the build's buildinfo", () => {
  for (const dir of INCREMENTAL_PACKAGES) {
    for (const file of ["tsconfig.json", "tsconfig.test.json"]) {
      const options = readJson(`${dir}/${file}`).compilerOptions ?? {};
      for (const key of ["incremental", "composite", "tsBuildInfoFile"]) {
        assert.equal(Object.hasOwn(options, key), false, `${dir}/${file} must not set ${key}`);
      }
    }
    assert.equal(readJson(`${dir}/tsconfig.test.json`).compilerOptions?.noEmit, true, `${dir}/tsconfig.test.json must stay noEmit`);
  }
  const base = readJson("tsconfig.base.json").compilerOptions ?? {};
  for (const key of ["incremental", "composite", "tsBuildInfoFile"]) {
    assert.equal(Object.hasOwn(base, key), false, `tsconfig.base.json must not set ${key}`);
  }
});
