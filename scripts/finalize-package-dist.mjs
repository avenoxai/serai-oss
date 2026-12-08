#!/usr/bin/env node
// Post-compile step of the incremental @serai/core and @serai/bench builds:
//
//   tsc -p tsconfig.json --incremental --tsBuildInfoFile dist/.tsbuildinfo && node ../../scripts/finalize-package-dist.mjs .
//
// Why it exists (C-GATE-incremental-builds-ratchet). `tsc --incremental` judges freshness by
// source CONTENT — a per-file hash recorded in dist/.tsbuildinfo — so a build after an
// mtime-only change (a rebase that replays commits, a checkout A -> B -> A, stash + pop)
// correctly emits nothing. The non-incremental build it replaces rewrote every output on every
// run, and three consumers still read "a dist .js older than its source" as "this dist predates
// that source":
//   - apps/cli/scripts/build-hub-hook-bundle.mjs and apps/mcp-server/scripts/build-mcp-bundle.mjs
//     refuse to bundle when the newest core dist .js is older than the newest core src .ts;
//   - apps/cli/src/bench/run.ts findStaleL2Dist marks an L2 run +stale-dist per source file.
// Left alone, a rebase that changed no core content would make the next `pnpm build` refuse.
// tsc has just exited 0 having checked every source against its recorded hash, so an output
// older than its source is current: its mtime moves to now, which restores the invariant those
// consumers rely on — after a build, no output is older than its source. Outputs that are
// already newer are never touched, so a repeat build leaves dist byte- and mtime-identical.
//
// The buildinfo also cannot see an output deleted behind its back (`rm -rf dist/*` keeps the
// dotfile), and tsc would report success over a hollow dist. A missing output therefore
// discards the buildinfo and runs one full compile, which rewrites every output.
//
// Last, it writes dist/.serai-build-stamp.json (B-L2-code-identity): the commit and a digest of
// the source CONTENT this dist was compiled from. apps/cli/src/bench/run.ts findStaleL2Dist
// compares that digest with the current src instead of trusting mtimes, which a dist copied with
// `cp -p` / `rsync -t` from another tree preserves. The stamp carries no build time so dist stays
// reproducible (the web BUILD_ID and provenance coreDist digests hash every dist file), and it is
// rewritten only when its content changes, so a repeat build still writes nothing.
//
// The Dockerfile `core-build` stage copies this file because `pnpm --filter @serai/core build`
// executes it (apps/web/test/dockerfile-build-inputs.test.ts follows that chain). Node built-ins
// only: the image stage carries no other script, and no .git (the stamp's commit is then
// SERAI_COMMIT or "unknown").
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_DIR = "src";
export const OUTPUT_DIR = "dist";
export const BUILD_INFO_FILE = `${OUTPUT_DIR}/.tsbuildinfo`;
export const INCREMENTAL_TSC_ARGS = Object.freeze([
  "-p",
  "tsconfig.json",
  "--incremental",
  "--tsBuildInfoFile",
  BUILD_INFO_FILE
]);
export const BUILD_STAMP_FILE = `${OUTPUT_DIR}/.serai-build-stamp.json`;
export const BUILD_STAMP_SCHEMA = "serai-dist-stamp.v1";
/** The exact `build` script of every package this step finalizes (pinned by workspace-manifests.test.mjs). */
export const INCREMENTAL_BUILD_SCRIPT = `tsc ${INCREMENTAL_TSC_ARGS.join(" ")} && node ../../scripts/finalize-package-dist.mjs .`;

/** The step maps `src/<path>.ts` to `dist/<path>.js`; any other layout is refused, never guessed. */
export function assertDistLayout(packageDir) {
  const configPath = join(packageDir, "tsconfig.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const { rootDir, outDir } = config?.compilerOptions ?? {};
  if (rootDir !== SOURCE_DIR || outDir !== OUTPUT_DIR) {
    throw new Error(
      `${configPath} must set rootDir "${SOURCE_DIR}" and outDir "${OUTPUT_DIR}" (found rootDir ${JSON.stringify(rootDir)}, outDir ${JSON.stringify(outDir)})`
    );
  }
}

/** Every emitting source (`.ts`, not `.d.ts`) under src/ paired with the `.js` tsc writes for it. */
export function sourceOutputPairs(packageDir) {
  const sourceRoot = join(packageDir, SOURCE_DIR);
  const pairs = [];
  const walk = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      compareCodeUnits(left.name, right.name)
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
      const sourceRelative = relative(sourceRoot, path);
      pairs.push({
        source: path,
        output: join(packageDir, OUTPUT_DIR, sourceRelative.replace(/\.ts$/, ".js"))
      });
    }
  };
  walk(sourceRoot);
  return pairs;
}

function inspectOutputs(pairs) {
  const missing = [];
  const older = [];
  for (const { source, output } of pairs) {
    let outputStat;
    try {
      outputStat = statSync(output);
    } catch {
      missing.push(output);
      continue;
    }
    if (outputStat.mtimeMs < statSync(source).mtimeMs) older.push(output);
  }
  return { missing, older };
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Content identity of a package's emitting sources: sha256 over one `<path>\0<sha256>\n` line per
 * `.ts` (not `.d.ts`) file under src, path relative to src with `/` separators, in code-unit
 * order. apps/cli/src/bench/run.ts `l2PackageSourceDigest` is the reader's twin; bench-l2.test.ts
 * holds the two equal.
 */
export function sourceDigest(sourceRoot) {
  const files = [];
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(directory, entry.name), relativePath);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) files.push(relativePath);
    }
  };
  walk(sourceRoot, "");
  files.sort(compareCodeUnits);
  const digest = createHash("sha256");
  for (const file of files) {
    const fileDigest = createHash("sha256").update(readFileSync(join(sourceRoot, ...file.split("/")))).digest("hex");
    digest.update(`${file}\0${fileDigest}\n`);
  }
  return { digest: digest.digest("hex"), files: files.length };
}

/** `git rev-parse HEAD`, else SERAI_COMMIT, else "unknown" (an image build has no .git). */
export function resolveBuildCommit(packageDir, env = process.env) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: packageDir,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "ignore"]
  });
  const head = result.status === 0 ? result.stdout.trim() : "";
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return head;
  const stamped = env.SERAI_COMMIT?.trim();
  return stamped && /^[0-9a-f]{7,64}$/.test(stamped) ? stamped : "unknown";
}

/**
 * Write dist/.serai-build-stamp.json unless it already holds exactly this content.
 *
 * Not flushed, and safe to lose: the stamp is recomputed from the sources by every build. A stamp
 * that is missing or cut short is not equal to the text computed here, so the next build writes it
 * again, and until then its reader (`findStaleL2Dist` in apps/cli/src/bench/run.ts) reports a
 * missing or malformed stamp as a stale dist and refuses to certify on it. It never reads an
 * unreadable stamp as a current one.
 *
 * The staging name is unique per write and created exclusively, so two builds of one package in
 * the same process id (two containers sharing a checkout) never write through each other's file.
 */
export function writeBuildStamp(packageDir, { commit, packageName }) {
  const root = resolve(packageDir);
  const { digest, files } = sourceDigest(join(root, SOURCE_DIR));
  const stamp = { schema: BUILD_STAMP_SCHEMA, package: packageName, commit, srcDigest: digest, sourceFiles: files };
  const text = `${JSON.stringify(stamp, null, 2)}\n`;
  const path = join(root, BUILD_STAMP_FILE);
  let existing;
  try {
    existing = readFileSync(path, "utf8");
  } catch {
    existing = undefined;
  }
  if (existing === text) return { written: false, stamp };
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    // A no-op after a successful rename; otherwise it removes only this write's own file.
    rmSync(temporary, { force: true });
  }
  return { written: true, stamp };
}

function readPackageName(root) {
  try {
    const name = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name;
    return typeof name === "string" && name ? name : null;
  } catch {
    return null;
  }
}

/** The package-local TypeScript compiler, run with the same incremental arguments as `build`. */
export function runIncrementalCompiler(packageDir) {
  const tsc = createRequire(join(packageDir, "package.json")).resolve("typescript/bin/tsc");
  const result = spawnSync(process.execPath, [tsc, ...INCREMENTAL_TSC_ARGS], {
    cwd: packageDir,
    stdio: "inherit"
  });
  if (result.error) throw result.error;
  return result.signal ? 1 : result.status ?? 1;
}

/**
 * Reconcile dist with the incremental compile that just succeeded: rebuild in full when an
 * output is missing, move every output older than its source to `now`, then stamp the dist.
 *
 * @returns {{ rebuilt: boolean, missing: string[], touched: string[], stamp: "written" | "unchanged" }}
 *   package-relative paths
 */
export function finalizePackageDist(
  packageDir,
  { runCompiler = runIncrementalCompiler, now = () => new Date(), resolveCommit = resolveBuildCommit } = {}
) {
  const root = resolve(packageDir);
  assertDistLayout(root);
  const pairs = sourceOutputPairs(root);
  if (pairs.length === 0) throw new Error(`${join(root, SOURCE_DIR)} holds no TypeScript sources`);
  const toRelative = (path) => relative(root, path).split("\\").join("/");

  let { missing, older } = inspectOutputs(pairs);
  const missingBefore = missing.map(toRelative);
  let rebuilt = false;
  if (missing.length > 0) {
    rmSync(join(root, BUILD_INFO_FILE), { force: true });
    const status = runCompiler(root);
    if (status !== 0) {
      throw new Error(`full rebuild after missing outputs (${missingBefore[0]}) failed with exit ${status}`);
    }
    rebuilt = true;
    ({ missing, older } = inspectOutputs(pairs));
    if (missing.length > 0) {
      throw new Error(`outputs still missing after a full rebuild: ${missing.map(toRelative).slice(0, 5).join(", ")}`);
    }
  }

  const touchedAt = now();
  for (const output of older) utimesSync(output, touchedAt, touchedAt);
  const { written } = writeBuildStamp(root, { commit: resolveCommit(root), packageName: readPackageName(root) });
  return { rebuilt, missing: missingBefore, touched: older.map(toRelative), stamp: written ? "written" : "unchanged" };
}

function main() {
  const packageDir = resolve(process.argv[2] ?? ".");
  const label = readPackageName(packageDir) ?? packageDir;
  try {
    const result = finalizePackageDist(packageDir);
    if (result.rebuilt) {
      console.log(
        `[finalize-package-dist] ${label}: ${result.missing.length} output(s) were missing behind ${BUILD_INFO_FILE}; discarded it and recompiled in full`
      );
    }
    if (result.touched.length > 0) {
      console.log(
        `[finalize-package-dist] ${label}: re-stamped ${result.touched.length} output(s) older than their unchanged source`
      );
    }
  } catch (error) {
    console.error(`[finalize-package-dist] ${label}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
