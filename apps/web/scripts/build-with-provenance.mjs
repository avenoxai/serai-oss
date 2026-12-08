import { isMainModule } from "../../../scripts/lib/script-entry.mjs";
import { spawnSync } from "../../../scripts/lib/portable-spawn.mjs";
import path from "node:path";
import { REVIEW_ENVIRONMENT_REFUSAL, assertReviewEnvironment } from "./build-observation.cjs";
import { runNextWithEnvironment } from "./next-with-environment.mjs";
import { fileURLToPath } from "node:url";
import {
  WEB_BUILD_PROVENANCE_SCHEMA,
  computeCoreSourceSnapshot,
  computeWebBuildInputSnapshot,
  computeWebBuildOutputSnapshot,
  measurementHarnessIdentity,
  removeWebBuildProvenance,
  writeWebBuildProvenance
} from "./build-provenance.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, "../../..");

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
  return result.status ?? 1;
}

export function buildWebWithProvenance({
  root = defaultRepoRoot,
  env = process.env,
  runCoreBuild = () => run("pnpm", ["--filter", "@serai/core", "build"], root, env),
  runNextBuild = (inputDigest) => runNextWithEnvironment({
    args: ["build"],
    webRoot: path.join(root, "apps/web"),
    env: { ...env, SERAI_WEB_BUILD_INPUT_DIGEST: inputDigest }
  })
} = {}) {
  // Refuse before resetting provenance, observing inputs, or starting any child.
  assertReviewEnvironment(path.join(root, "apps/web"), env);
  try {
    removeWebBuildProvenance(root);
  } catch {
    return { ok: false, phase: "provenance-reset" };
  }
  const coreSourceBefore = computeCoreSourceSnapshot(root).digest;
  if (runCoreBuild() !== 0) return { ok: false, phase: "core-build" };
  const inputBefore = computeWebBuildInputSnapshot(root, env);
  if (inputBefore.coreSource.digest !== coreSourceBefore) {
    return { ok: false, phase: "core-input-changed" };
  }
  if (runNextBuild(inputBefore.digest) !== 0) {
    return { ok: false, phase: "next-build" };
  }
  const inputAfter = computeWebBuildInputSnapshot(root, env);
  if (inputAfter.digest !== inputBefore.digest) {
    return { ok: false, phase: "web-input-changed" };
  }
  const output = computeWebBuildOutputSnapshot(root);
  if (output.buildId !== inputAfter.digest) {
    return { ok: false, phase: "build-id-mismatch" };
  }
  const provenance = {
    schemaVersion: WEB_BUILD_PROVENANCE_SCHEMA,
    input: {
      digest: inputAfter.digest,
      gitHead: inputAfter.git.head,
      gitDirty: inputAfter.git.dirty,
      gitDirtyDigest: inputAfter.git.dirtyDigest,
      webDigest: inputAfter.web.digest,
      coreSourceDigest: inputAfter.coreSource.digest,
      coreDistDigest: inputAfter.coreDist.digest,
      dependencyDigest: inputAfter.dependencyInputs.digest,
      resolvedDependencyDigest: inputAfter.resolvedDependencies.digest,
      environmentDigest: inputAfter.environment.digest
    },
    output,
    harness: { producer: measurementHarnessIdentity(root) }
  };
  try {
    writeWebBuildProvenance(root, provenance);
  } catch {
    return { ok: false, phase: "provenance-write" };
  }
  return { ok: true, phase: "complete", provenance };
}

function main() {
  const result = buildWebWithProvenance();
  if (!result.ok) {
    console.error(`Web build provenance failed during ${result.phase}`);
    process.exitCode = 1;
  }
}

// A review-environment refusal is an actionable one-liner; anything else is an
// unexpected build crash and must keep its stack.
function reportableFailure(error) {
  if (!(error instanceof Error)) return String(error);
  return error.code === REVIEW_ENVIRONMENT_REFUSAL ? error.message : (error.stack ?? error.message);
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(reportableFailure(error));
    process.exitCode = 1;
  }
}
