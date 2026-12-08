// Container-image entry point for `next build`.
//
// Why this exists, separate from scripts/build-with-provenance.mjs:
//
// `next.config.mjs` refuses to build without SERAI_WEB_BUILD_INPUT_DIGEST — a
// 64-hex digest that becomes the Next BUILD_ID. Locally and in the bench
// harness that digest comes from build-with-provenance.mjs, which also snapshots
// packages/core/src, reads Git HEAD and the dirty-worktree identity, rebuilds
// @serai/core, and writes .next/serai-build-provenance.v1.json so the
// performance harness can certify the artifact.
//
// None of that exists inside the Dockerfile's `build` stage: it has no .git (it
// is .dockerignored), no packages/core/src (it consumes packages/core/dist from
// the `core-build` stage), and it deliberately copies only the files the web
// bundle needs. Running the provenance entry point there fails — which is
// exactly how the image build broke.
//
// An image build does not need measurement provenance; it needs a deterministic
// build id derived from what it actually builds. So this entry point hashes the
// inputs that exist in the build stage, sets the env var, and runs `next build`
// — nothing else. It is deliberately self-contained (node builtins only) so the
// Dockerfile has exactly one extra file to copy, and it writes NO provenance
// file: an image build must never be mistaken for a certified one. It removes a
// stale provenance file before building and fails if one appears afterwards.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "../../..");

export const WEB_IMAGE_BUILD_INPUT_SCHEMA = "serai.web-image-build-input.v1";

/**
 * The image build's input set. Every entry must be inside the set of paths the
 * Dockerfile's `build` stage copies — apps/web/test/dockerfile-build-inputs.test.ts
 * pins that. Deliberately content-only: no Git metadata, so an unrelated commit
 * does not change the digest and invalidate the Docker layer cache.
 */
export const WEB_IMAGE_BUILD_INPUT_PATHS = Object.freeze([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "packages/core/package.json",
  "packages/core/dist",
  "apps/web/package.json",
  "apps/web/next.config.mjs",
  "apps/web/postcss.config.mjs",
  "apps/web/tailwind.config.ts",
  "apps/web/tsconfig.json",
  "apps/web/next-env.d.ts",
  "apps/web/middleware.ts",
  "apps/web/instrumentation.ts",
  "apps/web/scripts/build-image.mjs",
  "apps/web/app",
  "apps/web/components",
  "apps/web/content",
  "apps/web/lib",
  "apps/web/public"
]);

// The provenance artifact this entry point must never produce. Kept in sync with
// scripts/build-observation.cjs by apps/web/test/build-image.test.ts rather than
// imported, because that module is not copied into the image build stage.
export const WEB_BUILD_PROVENANCE_ARTIFACT = ".next/serai-build-provenance.v1.json";
export const WEB_BUILD_ID_ARTIFACT = ".next/BUILD_ID";

const MAX_INPUT_FILES = 20000;
const MAX_INPUT_BYTES = 512 * 1024 * 1024;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Order by UTF-16 code unit, never by locale. `String.prototype.localeCompare()`
 * follows LANG/LC_ALL and the base image's ICU data, so it gave three different
 * BUILD_IDs for byte-identical content under en_US, tr_TR and da_DK. A build id
 * that moves with the builder's locale is not an identity.
 */
export function compareCodeUnits(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function assertRegularPath(absolute, relative) {
  const stat = lstatSync(absolute);
  if (stat.isSymbolicLink()) throw new Error(`image build input must not be a symlink: ${relative}`);
  return stat;
}

function collectFiles(root, relative, accumulator) {
  const absolute = path.join(root, relative);
  if (!existsSync(absolute)) throw new Error(`image build input missing: ${relative}`);
  const stat = assertRegularPath(absolute, relative);
  if (stat.isDirectory()) {
    const children = readdirSync(absolute, { withFileTypes: true })
      .map((entry) => entry.name)
      .sort(compareCodeUnits);
    for (const child of children) collectFiles(root, path.posix.join(relative, child), accumulator);
    return accumulator;
  }
  if (!stat.isFile()) throw new Error(`image build input is not a regular file: ${relative}`);
  const contents = readFileSync(absolute);
  accumulator.push({ path: relative, bytes: contents.length, sha256: sha256(contents) });
  if (accumulator.length > MAX_INPUT_FILES) throw new Error(`image build input exceeds ${MAX_INPUT_FILES} files`);
  return accumulator;
}

/**
 * Public values that `next build` inlines into the client bundle. They are not
 * files, but two builds that differ only in them produce different browser code,
 * so they belong in the identity the BUILD_ID carries.
 */
export function publicEnvironmentInputs(env = process.env) {
  return Object.keys(env)
    .filter((key) => key.startsWith("NEXT_PUBLIC_"))
    .sort(compareCodeUnits)
    .map((key) => ({ key, value: env[key] ?? "" }));
}

export function computeImageBuildInputDigest(root = defaultRepoRoot, env = process.env) {
  const entries = [];
  for (const relative of WEB_IMAGE_BUILD_INPUT_PATHS) collectFiles(root, relative, entries);
  entries.sort((left, right) => compareCodeUnits(left.path, right.path));
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes > MAX_INPUT_BYTES) throw new Error(`image build input exceeds ${MAX_INPUT_BYTES} bytes`);
  return sha256(
    Buffer.from(
      stableJson({
        schemaVersion: WEB_IMAGE_BUILD_INPUT_SCHEMA,
        entries,
        environment: publicEnvironmentInputs(env)
      })
    )
  );
}

function ownedBuildDirectory(root) {
  const webRoot = path.resolve(root, "apps/web");
  const buildRoot = path.join(webRoot, ".next");
  if (!existsSync(buildRoot)) return buildRoot;
  const stat = lstatSync(buildRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("apps/web/.next must be an owned directory");
  if (realpathSync(buildRoot) !== path.join(realpathSync(webRoot), ".next")) {
    throw new Error("apps/web/.next resolves outside the web workspace");
  }
  return buildRoot;
}

export function imageProvenanceArtifactPath(root) {
  return path.join(root, "apps/web", WEB_BUILD_PROVENANCE_ARTIFACT);
}

/**
 * Runs the build command and reports HOW it failed, not just that it did.
 * `spawnSync` reports a command that never started (no `pnpm` on PATH inside the
 * stage — the likeliest remaining real-`docker build` failure) through
 * `result.error`, with `status` null. Dropping that leaves the operator staring
 * at a bare "failed during next-build" with no ENOENT to act on.
 */
export function runBuildCommand(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  return {
    status: result.status ?? 1,
    error: result.error,
    command: [command, ...args].join(" ")
  };
}

function normalizeRunOutcome(result) {
  if (typeof result === "number") return { status: result };
  if (!result || typeof result !== "object") return { status: 1 };
  return { status: result.status ?? (result.error ? 1 : 0), error: result.error, command: result.command };
}

function spawnFailureReason({ command, error }) {
  const code = error?.code ? ` (${error.code})` : "";
  return `${command ?? "next build"} could not be started${code}: ${error?.message ?? "unknown spawn failure"}`;
}

/**
 * @typedef {{ status?: number, error?: Error & { code?: string }, command?: string }} BuildRunOutcome
 * @param {{
 *   root?: string,
 *   env?: NodeJS.ProcessEnv,
 *   runNextBuild?: (inputDigest: string) => number | BuildRunOutcome
 * }} [options]
 */
export function buildWebImage({
  root = defaultRepoRoot,
  env = process.env,
  runNextBuild = (inputDigest) => runBuildCommand(
    "pnpm",
    ["exec", "next", "build"],
    path.join(root, "apps/web"),
    { ...env, SERAI_WEB_BUILD_INPUT_DIGEST: inputDigest }
  )
} = {}) {
  let digest;
  try {
    digest = computeImageBuildInputDigest(root, env);
  } catch (error) {
    return { ok: false, phase: "input-digest", reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    ownedBuildDirectory(root);
    rmSync(imageProvenanceArtifactPath(root), { force: true });
  } catch (error) {
    return { ok: false, phase: "provenance-reset", reason: error instanceof Error ? error.message : String(error), digest };
  }
  const outcome = normalizeRunOutcome(runNextBuild(digest));
  if (outcome.error) {
    return { ok: false, phase: "next-build-spawn", digest, reason: spawnFailureReason(outcome) };
  }
  if (outcome.status !== 0) return { ok: false, phase: "next-build", digest };
  if (existsSync(imageProvenanceArtifactPath(root))) {
    return { ok: false, phase: "provenance-leak", digest, reason: "an image build must not produce build provenance" };
  }
  const buildIdPath = path.join(root, "apps/web", WEB_BUILD_ID_ARTIFACT);
  let buildId;
  try {
    buildId = readFileSync(buildIdPath, "utf8").trim();
  } catch (error) {
    return { ok: false, phase: "build-id-unreadable", digest, reason: error instanceof Error ? error.message : String(error) };
  }
  if (buildId !== digest) return { ok: false, phase: "build-id-mismatch", digest, buildId };
  return { ok: true, phase: "complete", digest };
}

function main() {
  const result = buildWebImage();
  if (!result.ok) {
    console.error(`Web image build failed during ${result.phase}${result.reason ? `: ${result.reason}` : ""}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Web image build complete (BUILD_ID ${result.digest})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
