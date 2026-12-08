import { isMainModule } from "../../../scripts/lib/script-entry.mjs";
import { createRequire } from "node:module";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const observation = require("./build-observation.cjs");

export const WEB_BUILD_PROVENANCE_SCHEMA = observation.WEB_BUILD_PROVENANCE_SCHEMA;
export const WEB_BUILD_PROVENANCE_PATH = observation.WEB_BUILD_PROVENANCE_PATH;
export const WEB_BUILD_MANIFEST_PATH = observation.WEB_BUILD_MANIFEST_PATH;
export const WEB_BUILD_ID_PATH = observation.WEB_BUILD_ID_PATH;

export const computeCoreSourceSnapshot = observation.computeCoreSourceSnapshot;
export const computeWebBuildInputSnapshot = observation.computeWebBuildInputSnapshot;
export const computeWebBuildOutputSnapshot = observation.computeWebBuildOutputSnapshot;
export const measurementHarnessIdentity = observation.measurementHarnessIdentity;

export function provenanceFilePath(root) {
  return path.join(root, "apps/web", WEB_BUILD_PROVENANCE_PATH);
}

function assertOwnedBuildDirectoryForWrite(root) {
  const webRoot = path.resolve(root, "apps/web");
  const buildRoot = path.join(webRoot, ".next");
  if (!existsSync(buildRoot)) return buildRoot;
  const stat = lstatSync(buildRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("apps/web/.next must be an owned directory");
  const realWebRoot = realpathSync(webRoot);
  const realBuildRoot = realpathSync(buildRoot);
  if (realBuildRoot !== path.join(realWebRoot, ".next")) throw new Error("apps/web/.next resolves outside the web workspace");
  return buildRoot;
}

export function removeWebBuildProvenance(root) {
  assertOwnedBuildDirectoryForWrite(root);
  rmSync(provenanceFilePath(root), { force: true });
}

export function writeWebBuildProvenance(root, provenance) {
  assertOwnedBuildDirectoryForWrite(root);
  const target = provenanceFilePath(root);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(provenance, null, 2)}\n`, { flag: "wx" });
  renameSync(temporary, target);
}

export function verifyWebBuildProvenance(root, env = process.env) {
  const reasons = [];
  const target = provenanceFilePath(root);
  let provenance;
  try {
    provenance = JSON.parse(readFileSync(target, "utf8"));
  } catch (error) {
    return { ok: false, reasons: [`build provenance unavailable: ${error instanceof Error ? error.message : String(error)}`] };
  }
  let currentInput;
  let currentOutput;
  try {
    currentInput = computeWebBuildInputSnapshot(root, env);
  } catch (error) {
    reasons.push(`build input verification failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    currentOutput = computeWebBuildOutputSnapshot(root);
  } catch (error) {
    reasons.push(`build output verification failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (provenance?.schemaVersion !== WEB_BUILD_PROVENANCE_SCHEMA) reasons.push("build provenance schemaVersion mismatch");
  if (!currentInput || provenance?.input?.digest !== currentInput.digest) reasons.push("build provenance input digest does not match current source/dependencies");
  if (!currentInput || provenance?.input?.gitHead !== currentInput.git.head) reasons.push("build provenance Git HEAD does not match current candidate");
  if (!currentInput || provenance?.input?.gitDirtyDigest !== currentInput.git.dirtyDigest) reasons.push("build provenance dirty-input identity does not match current candidate");
  if (!currentOutput || provenance?.output?.digest !== currentOutput.digest) reasons.push("build provenance output digest does not match current Next artifacts");
  if (!currentOutput || provenance?.output?.buildId !== currentOutput.buildId) reasons.push("build provenance BUILD_ID does not match current Next artifacts");
  if (!currentInput || !currentOutput || currentOutput.buildId !== currentInput.digest) reasons.push("Next BUILD_ID is not bound to the current full build input digest");
  return {
    ok: reasons.length === 0,
    reasons,
    provenance,
    currentInput,
    currentOutput,
    provenancePath: WEB_BUILD_PROVENANCE_PATH,
    provenanceSha256: observation.sha256(readFileSync(target)),
    harnessIdentity: measurementHarnessIdentity(root)
  };
}

export function currentFileMtime(pathname) {
  return statSync(pathname).mtimeMs;
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "verify") throw new Error("expected command: verify");
  const rootIndex = args.indexOf("--root");
  const root = rootIndex >= 0 ? args[rootIndex + 1] : undefined;
  if (!root) throw new Error("missing --root");
  if (args.some((arg) => arg === "--git-metadata-root" || arg === "--hash-only-inputs-stdin")) {
    throw new Error("external provenance descriptors are not supported");
  }
  const result = verifyWebBuildProvenance(path.resolve(root), process.env);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
