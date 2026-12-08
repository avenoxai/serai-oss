import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileSha256, verifyProtectedArtifacts } from "./goal.js";
import {
  PERF_WEB_METRIC_KEY,
  type PerfCapture,
  type PerfGoal,
  type PerfMissingEvidence,
  type PerfWebMetricEvidence
} from "./types.js";
import {
  hasPerfWebMetricEvidenceShape,
  REQUIRED_WEB_BUDGETS_KIB,
  verifyWebBudgetReport,
  type VerifiedWebBudgetResult,
  type WebBuildProvenanceVerification
} from "./web-build-evidence.js";

export interface PerfArtifactCertificationSource {
  root: string;
  reportPath: string;
}

export interface PerfReleaseCertificationContext {
  harnessRoot: string;
  baseline: PerfArtifactCertificationSource;
  candidate: PerfArtifactCertificationSource;
}

const TRUSTED_OBSERVATION_MODULE = "apps/web/scripts/build-observation.cjs";
const TRUSTED_PROVENANCE_VERIFIER = "apps/web/scripts/build-provenance.mjs";
const REQUIRED_CERTIFICATION_HARNESS_PATHS = [
  "apps/web/package.json",
  "apps/web/next.config.mjs",
  TRUSTED_OBSERVATION_MODULE,
  TRUSTED_PROVENANCE_VERIFIER,
  "apps/web/scripts/build-with-provenance.mjs",
  "apps/web/scripts/next-with-environment.mjs",
  "apps/web/scripts/check-build-budgets.mjs",
  "packages/bench/src/system-eval/perf/capture.ts",
  "packages/bench/src/system-eval/perf/certification.ts",
  "packages/bench/src/system-eval/perf/cli.ts",
  "packages/bench/src/system-eval/perf/compare.ts",
  "packages/bench/src/system-eval/perf/report-reader.ts",
  "packages/bench/src/system-eval/perf/types.ts",
  "packages/bench/src/system-eval/perf/web-build-evidence.ts"
] as const;
const ARTIFACT_ROOT_HARNESS_PATHS = [
  "apps/web/package.json",
  "apps/web/next.config.mjs",
  TRUSTED_OBSERVATION_MODULE,
  TRUSTED_PROVENANCE_VERIFIER,
  "apps/web/scripts/build-with-provenance.mjs",
  // build-with-provenance.mjs delegates the Next child to this launcher, which
  // decides the arguments, working directory and environment of the measured
  // build. An unprotected launcher could change the artifact while every other
  // harness hash stayed identical.
  "apps/web/scripts/next-with-environment.mjs",
  "apps/web/scripts/check-build-budgets.mjs"
] as const;

interface ArtifactObservation {
  schemaVersion: "serai.web-artifact-observation.v1";
  root: string;
  rootIdentity: string;
  directoryIdentities: Array<[string, string]>;
  entries: Array<{ path: string; bytes: number; sha256: string; stableStatIdentity: string; role: string }>;
  closureDigest: string;
  harnessIdentity: string;
  input: {
    digest: string;
    git: { head: string; dirty: boolean; dirtyDigest: string; indexSha256: string };
    web: { digest: string };
    coreSource: { digest: string };
    coreDist: { digest: string };
    dependencyInputs: { digest: string };
    resolvedDependencies: { digest: string };
    environment: { digest: string };
  };
  output: {
    digest: string;
    buildId: string;
    buildIdSha256: string;
    manifestSha256: string;
    assetCount: number;
    assetBytes: number;
  };
  provenance: unknown;
  provenanceSha256: string;
  report: unknown;
  reportPath: string;
  reportSha256: string;
  manifest: Record<string, unknown>;
  assetFacts: Record<string, { bytes: number; gzipBytes: number; brotliBytes: number; sha256: string }>;
}

interface ArtifactEndState {
  root: string;
  rootIdentity: string;
  directoryIdentities: Array<[string, string]>;
  entries: ArtifactObservation["entries"];
  closureDigest: string;
  git: ArtifactObservation["input"]["git"];
}

interface ObservationModule {
  captureWebArtifactObservation(
    root: string,
    reportPath: string,
    env: NodeJS.ProcessEnv,
    budgets: Readonly<Record<string, number>>
  ): ArtifactObservation;
  captureWebArtifactEndState(
    root: string,
    reportPath: string,
    env: NodeJS.ProcessEnv,
    budgets: Readonly<Record<string, number>>
  ): ArtifactEndState;
  measurementHarnessIdentity(root: string): string;
}

interface TrustedHarness {
  root: string;
  module: ObservationModule;
  moduleSourceIdentity: string;
  privateDirectory: string;
  privateModulePath: string;
  privateModuleIdentity: string;
  webHarnessIdentity: string;
}

interface ArtifactRootBinding {
  root: string;
  identity: string;
}

function missing(path: string, reason: string): PerfMissingEvidence {
  return { path, reason };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function goalArtifactHash(goal: PerfGoal, path: string): string | undefined {
  return goal.protectedArtifacts.find((artifact) => artifact.path === path)?.sha256;
}

function nodeIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}`;
}

function stableStatIdentity(stat: Stats): string {
  return `${nodeIdentity(stat)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function validateDirectory(pathname: string, label: string): string {
  const stat = lstatSync(pathname);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a directory, not a symlink`);
  if (realpathSync(pathname) !== resolve(pathname)) throw new Error(`${label} resolves through a symbolic-link ancestor`);
  return nodeIdentity(stat);
}

function canonicalSelectedRoot(root: string, label: string): string {
  const selected = resolve(root);
  const stat = lstatSync(selected);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a directory, not a symlink`);
  const canonical = realpathSync(selected);
  validateDirectory(canonical, label);
  return canonical;
}

function captureAncestorIdentities(root: string, candidate: string, label: string): Array<[string, string]> {
  const resolvedRoot = resolve(root);
  const resolved = resolve(candidate);
  const unresolvedRelative = relative(resolvedRoot, resolved);
  if (unresolvedRelative === ".." || unresolvedRelative.startsWith(`..${sep}`) || isAbsolute(unresolvedRelative)) {
    throw new Error("path resolves outside the selected root");
  }
  const parent = dirname(resolved);
  const relativeParent = relative(resolvedRoot, parent);
  const identities: Array<[string, string]> = [[resolvedRoot, validateDirectory(resolvedRoot, `${label} root`)]];
  if (relativeParent && relativeParent !== ".") {
    let current = resolvedRoot;
    for (const segment of relativeParent.split(sep)) {
      current = join(current, segment);
      identities.push([current, validateDirectory(current, `${label} ancestor`)]);
    }
  }
  return identities;
}

function assertAncestorIdentities(identities: Array<[string, string]>, label: string): void {
  for (const [pathname, expected] of identities) {
    if (validateDirectory(pathname, `${label} ancestor`) !== expected) throw new Error(`${label} ancestor identity changed during access`);
  }
}

function resolveContainedRegularFile(root: string, candidate: string): string {
  const resolvedRoot = resolve(root);
  validateDirectory(resolvedRoot, "selected root");
  const unresolved = isAbsolute(candidate) ? resolve(candidate) : resolve(resolvedRoot, candidate);
  const unresolvedRelative = relative(resolvedRoot, unresolved);
  if (unresolvedRelative === ".." || unresolvedRelative.startsWith(`..${sep}`) || isAbsolute(unresolvedRelative)) {
    throw new Error("path resolves outside the selected root");
  }
  captureAncestorIdentities(resolvedRoot, unresolved, "selected path");
  const stat = lstatSync(unresolved);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("path must be a regular non-symlink file");
  return unresolved;
}

function readStableRegularFile(root: string, pathname: string, label: string): { bytes: Buffer; identity: string } {
  const absolute = resolveContainedRegularFile(root, pathname);
  const ancestors = captureAncestorIdentities(root, absolute, label);
  const before = lstatSync(absolute);
  const beforeIdentity = stableStatIdentity(before);
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  const descriptor = openSync(absolute, constants.O_RDONLY | noFollow);
  try {
    const openedBefore = fstatSync(descriptor);
    if (!openedBefore.isFile() || nodeIdentity(openedBefore) !== nodeIdentity(before)) throw new Error(`${label} changed before open`);
    const bytes = readFileSync(descriptor);
    const openedAfter = fstatSync(descriptor);
    const after = lstatSync(absolute);
    if (
      after.isSymbolicLink() ||
      !after.isFile() ||
      stableStatIdentity(openedBefore) !== stableStatIdentity(openedAfter) ||
      stableStatIdentity(after) !== beforeIdentity
    ) throw new Error(`${label} identity changed during access`);
    assertAncestorIdentities(ancestors, label);
    return { bytes, identity: beforeIdentity };
  } finally {
    closeSync(descriptor);
  }
}

function assertOnlyNodeBuiltinRequires(bytes: Buffer): void {
  const source = bytes.toString("utf8");
  const literalRequires = [...source.matchAll(/\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/g)];
  for (const match of literalRequires) {
    if (!match[2]?.startsWith("node:")) throw new Error(`trusted observation module imports non-builtin ${match[2] ?? "unknown"}`);
  }
  const withoutLiterals = source.replace(/\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/g, "");
  if (/\brequire\s*\(/.test(withoutLiterals)) throw new Error("trusted observation module contains a dynamic require");
}

function verifyHarnessFiles(goal: PerfGoal, root: string): PerfMissingEvidence[] {
  const missingEvidence: PerfMissingEvidence[] = [];
  const resolvedRoot = canonicalSelectedRoot(root, "trusted harness root");
  for (const path of REQUIRED_CERTIFICATION_HARNESS_PATHS) {
    if (!goalArtifactHash(goal, path)) {
      missingEvidence.push(missing(`certification.harness.${path}`, "required certification harness path is not protected by the goal"));
      continue;
    }
    try {
      resolveContainedRegularFile(resolvedRoot, path);
    } catch (error) {
      missingEvidence.push(missing(`certification.harness.${path}`, `trusted harness path is unsafe: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  for (const issue of verifyProtectedArtifacts(goal, resolvedRoot)) {
    missingEvidence.push(missing(`certification.harness.${issue.path}`, issue.reason));
  }
  return missingEvidence;
}

function loadTrustedHarness(goal: PerfGoal, rootInput: string): { harness?: TrustedHarness; missing: PerfMissingEvidence[] } {
  const root = canonicalSelectedRoot(rootInput, "trusted harness root");
  const issues = verifyHarnessFiles(goal, root);
  if (issues.length > 0) return { missing: issues };
  let privateDirectory: string | undefined;
  try {
    const sourcePath = resolveContainedRegularFile(root, TRUSTED_OBSERVATION_MODULE);
    const source = readStableRegularFile(root, sourcePath, "trusted observation module");
    const expected = goalArtifactHash(goal, TRUSTED_OBSERVATION_MODULE);
    if (!expected || sha256(source.bytes) !== expected) throw new Error("trusted observation module hash does not match the goal pin");
    assertOnlyNodeBuiltinRequires(source.bytes);
    privateDirectory = realpathSync(mkdtempSync(join(tmpdir(), "serai-perf-trusted-code-")));
    const privateModulePath = join(privateDirectory, "build-observation.cjs");
    writeFileSync(privateModulePath, source.bytes, { flag: "wx", mode: 0o400 });
    const copied = readStableRegularFile(privateDirectory, privateModulePath, "private trusted observation module");
    if (sha256(copied.bytes) !== expected) throw new Error("private trusted observation module hash mismatch");
    const require = createRequire(import.meta.url);
    const loaded = require(privateModulePath) as Partial<ObservationModule>;
    const copiedAfter = readStableRegularFile(privateDirectory, privateModulePath, "private trusted observation module after load");
    if (sha256(copiedAfter.bytes) !== expected || copiedAfter.identity !== copied.identity) {
      throw new Error("private trusted observation module changed while loading");
    }
    if (
      typeof loaded.captureWebArtifactObservation !== "function" ||
      typeof loaded.captureWebArtifactEndState !== "function" ||
      typeof loaded.measurementHarnessIdentity !== "function"
    ) throw new Error("trusted observation module API is incomplete");
    const module = loaded as ObservationModule;
    const webHarnessIdentity = module.measurementHarnessIdentity(root);
    if (!/^[a-f0-9]{64}$/i.test(webHarnessIdentity)) throw new Error("trusted harness identity is not a concrete digest");
    return {
      harness: {
        root,
        module,
        moduleSourceIdentity: source.identity,
        privateDirectory,
        privateModulePath,
        privateModuleIdentity: copied.identity,
        webHarnessIdentity
      },
      missing: []
    };
  } catch (error) {
    if (privateDirectory) rmSync(privateDirectory, { recursive: true, force: true });
    return { missing: [missing("certification.harness.loader", error instanceof Error ? error.message : String(error))] };
  }
}

function verifyArtifactHarness(goal: PerfGoal, rootInput: string, side: "baseline" | "candidate"): PerfMissingEvidence[] {
  const missingEvidence: PerfMissingEvidence[] = [];
  const root = canonicalSelectedRoot(rootInput, `${side} artifact root`);
  for (const path of ARTIFACT_ROOT_HARNESS_PATHS) {
    const expected = goalArtifactHash(goal, path);
    if (!expected) {
      missingEvidence.push(missing(`${side}.certification.harness.${path}`, "artifact harness path is not protected by the goal"));
      continue;
    }
    try {
      const actual = fileSha256(resolveContainedRegularFile(root, path));
      if (actual !== expected) missingEvidence.push(missing(`${side}.certification.harness.${path}`, `artifact harness hash mismatch: expected ${expected}, got ${actual}`));
    } catch (error) {
      missingEvidence.push(missing(`${side}.certification.harness.${path}`, `artifact harness path unreadable: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  return missingEvidence;
}

function bindArtifactRoot(source: PerfArtifactCertificationSource, side: "baseline" | "candidate"): ArtifactRootBinding {
  const root = canonicalSelectedRoot(source.root, `${side} artifact root`);
  return { root, identity: validateDirectory(root, `${side} artifact root`) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function provenanceFromObservation(observation: ArtifactObservation): WebBuildProvenanceVerification {
  const reasons: string[] = [];
  const provenance = isRecord(observation.provenance) ? observation.provenance : undefined;
  const input = provenance && isRecord(provenance.input) ? provenance.input : undefined;
  const output = provenance && isRecord(provenance.output) ? provenance.output : undefined;
  const harness = provenance && isRecord(provenance.harness) ? provenance.harness : undefined;
  if (provenance?.schemaVersion !== "serai.web-build-provenance.v1") reasons.push("build provenance schemaVersion mismatch");
  if (input?.digest !== observation.input.digest) reasons.push("build provenance input digest does not match observed source/dependencies");
  if (input?.gitHead !== observation.input.git.head) reasons.push("build provenance Git HEAD does not match observed candidate");
  if (input?.gitDirtyDigest !== observation.input.git.dirtyDigest) reasons.push("build provenance dirty-input identity does not match observed candidate");
  if (output?.digest !== observation.output.digest) reasons.push("build provenance output digest does not match observed Next artifacts");
  if (output?.buildId !== observation.output.buildId) reasons.push("build provenance BUILD_ID does not match observed Next artifacts");
  if (observation.output.buildId !== observation.input.digest) reasons.push("Next BUILD_ID is not bound to observed full build input digest");
  if (harness?.producer !== observation.harnessIdentity) reasons.push("build provenance producer identity does not match observed harness");
  return {
    ok: reasons.length === 0,
    reasons,
    provenancePath: ".next/serai-build-provenance.v1.json",
    provenanceSha256: observation.provenanceSha256,
    harnessIdentity: observation.harnessIdentity,
    currentInput: {
      digest: observation.input.digest,
      git: observation.input.git
    },
    currentOutput: observation.output
  };
}

function sameEvidence(actual: PerfWebMetricEvidence, expected: PerfWebMetricEvidence): boolean {
  return actual.schemaVersion === expected.schemaVersion &&
    actual.status === expected.status &&
    actual.metricKey === expected.metricKey &&
    actual.value === expected.value &&
    actual.route === expected.route &&
    actual.budgetKiB === expected.budgetKiB &&
    actual.appInputDigest === expected.appInputDigest &&
    actual.appOutputDigest === expected.appOutputDigest &&
    actual.appGitHead === expected.appGitHead &&
    actual.appArtifactIdentity === expected.appArtifactIdentity &&
    actual.measurementHarnessIdentity === expected.measurementHarnessIdentity &&
    actual.provenanceSha256 === expected.provenanceSha256 &&
    actual.reportSha256 === expected.reportSha256;
}

function certifyObservation(
  goal: PerfGoal,
  trusted: TrustedHarness,
  capture: PerfCapture,
  source: PerfArtifactCertificationSource,
  binding: ArtifactRootBinding,
  side: "baseline" | "candidate",
  missingEvidence: PerfMissingEvidence[]
): ArtifactObservation | undefined {
  try {
    const current = bindArtifactRoot(source, side);
    if (current.root !== binding.root || current.identity !== binding.identity) {
      missingEvidence.push(missing(`${side}.certification.snapshot`, "selected artifact root identity changed before observation"));
      return undefined;
    }
  } catch (error) {
    missingEvidence.push(missing(`${side}.certification.snapshot`, `selected artifact root cannot be rebound: ${error instanceof Error ? error.message : String(error)}`));
    return undefined;
  }
  const harnessIssues = verifyArtifactHarness(goal, source.root, side);
  missingEvidence.push(...harnessIssues);
  if (harnessIssues.length > 0) return undefined;
  let observation: ArtifactObservation;
  try {
    observation = trusted.module.captureWebArtifactObservation(source.root, source.reportPath, trustedNodeEnvironment(), REQUIRED_WEB_BUDGETS_KIB);
  } catch (error) {
    missingEvidence.push(missing(`${side}.certification.snapshot`, `artifact observation failed: ${error instanceof Error ? error.message : String(error)}`));
    return undefined;
  }
  if (observation.schemaVersion !== "serai.web-artifact-observation.v1") {
    missingEvidence.push(missing(`${side}.certification.snapshot`, "artifact observation schema mismatch"));
    return observation;
  }
  if (observation.root !== binding.root || observation.rootIdentity !== binding.identity) {
    missingEvidence.push(missing(`${side}.certification.snapshot`, "artifact observation does not match the initially bound root identity"));
    return observation;
  }
  if (observation.harnessIdentity !== trusted.webHarnessIdentity) {
    missingEvidence.push(missing(`${side}.certification.harnessIdentity`, "artifact root and trusted harness use different canonical web measurement identities"));
  }
  const provenance = provenanceFromObservation(observation);
  if (!provenance.ok) {
    for (const reason of provenance.reasons) {
      missingEvidence.push(missing(`${side}.certification.snapshot`, `artifact observation is internally inconsistent: ${reason}`));
    }
  }
  let certified: VerifiedWebBudgetResult;
  try {
    certified = verifyWebBudgetReport(observation.report, observation.root, {
      verifyProvenance: () => provenance,
      reportSha256: observation.reportSha256,
      artifactObservation: {
        buildId: observation.output.buildId,
        buildIdSha256: observation.output.buildIdSha256,
        manifest: observation.manifest,
        manifestSha256: observation.output.manifestSha256,
        assetFacts: observation.assetFacts
      }
    });
  } catch (error) {
    missingEvidence.push(missing(`${side}.certification.artifacts`, `artifact observation validation failed: ${error instanceof Error ? error.message : String(error)}`));
    return observation;
  }
  for (const reason of certified.warnings) missingEvidence.push(missing(`${side}.certification.artifacts`, reason));
  const capturedMetric = capture.metrics[PERF_WEB_METRIC_KEY];
  const capturedEvidence = capture.metricEvidence?.[PERF_WEB_METRIC_KEY];
  if (
    certified.value === undefined ||
    !certified.evidence ||
    !hasPerfWebMetricEvidenceShape(capturedEvidence, capturedMetric) ||
    capturedMetric !== certified.value ||
    !sameEvidence(capturedEvidence, certified.evidence)
  ) missingEvidence.push(missing(`${side}.certification.captureBinding`, "capture web metric/evidence does not match the immutable artifact observation"));
  return observation;
}

function trustedNodeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && (["PATH", "TMPDIR", "TMP", "TEMP", "NODE_ENV", "SERAI_FORCE_DEMO"].includes(key) || key.startsWith("NEXT_PUBLIC_"))) env[key] = value;
  }
  return env;
}

function verifyEndState(
  trusted: TrustedHarness,
  observation: ArtifactObservation,
  source: PerfArtifactCertificationSource,
  side: "baseline" | "candidate",
  missingEvidence: PerfMissingEvidence[]
): void {
  try {
    const end = trusted.module.captureWebArtifactEndState(source.root, source.reportPath, trustedNodeEnvironment(), REQUIRED_WEB_BUDGETS_KIB);
    if (end.root !== observation.root || end.closureDigest !== observation.closureDigest) {
      missingEvidence.push(missing(`${side}.certification.mutation`, "artifact root, closure, bytes, directory identities, or Git identity changed during certification"));
    }
  } catch (error) {
    missingEvidence.push(missing(`${side}.certification.mutation`, `artifact end check failed: ${error instanceof Error ? error.message : String(error)}`));
  }
}

export function certifyPerfCapturePair(
  goal: PerfGoal,
  baseline: PerfCapture,
  candidate: PerfCapture,
  context: PerfReleaseCertificationContext | undefined
): PerfMissingEvidence[] {
  if (!goal.metrics.some((metric) => metric.key === PERF_WEB_METRIC_KEY)) return [];
  if (!context) return [missing("certification.context", "release comparison of web metrics requires explicit trusted harness, baseline artifact, and candidate artifact roots")];
  const missingEvidence: PerfMissingEvidence[] = [];
  let baselineBinding: ArtifactRootBinding | undefined;
  let candidateBinding: ArtifactRootBinding | undefined;
  try { baselineBinding = bindArtifactRoot(context.baseline, "baseline"); }
  catch (error) { missingEvidence.push(missing("baseline.certification.snapshot", `selected artifact root binding failed: ${error instanceof Error ? error.message : String(error)}`)); }
  try { candidateBinding = bindArtifactRoot(context.candidate, "candidate"); }
  catch (error) { missingEvidence.push(missing("candidate.certification.snapshot", `selected artifact root binding failed: ${error instanceof Error ? error.message : String(error)}`)); }
  const loaded = loadTrustedHarness(goal, context.harnessRoot);
  if (!loaded.harness) return [...missingEvidence, ...loaded.missing];
  const trusted = loaded.harness;
  try {
    const baselineObservation = baselineBinding
      ? certifyObservation(goal, trusted, baseline, context.baseline, baselineBinding, "baseline", missingEvidence)
      : undefined;
    const candidateObservation = candidateBinding
      ? certifyObservation(goal, trusted, candidate, context.candidate, candidateBinding, "candidate", missingEvidence)
      : undefined;
    if (baselineObservation) verifyEndState(trusted, baselineObservation, context.baseline, "baseline", missingEvidence);
    if (candidateObservation) verifyEndState(trusted, candidateObservation, context.candidate, "candidate", missingEvidence);
    const trustedEndIssues = verifyHarnessFiles(goal, trusted.root);
    missingEvidence.push(...trustedEndIssues);
    try {
      const privateAfter = readStableRegularFile(trusted.privateDirectory, trusted.privateModulePath, "private trusted observation module end check");
      if (privateAfter.identity !== trusted.privateModuleIdentity || sha256(privateAfter.bytes) !== goalArtifactHash(goal, TRUSTED_OBSERVATION_MODULE)) {
        missingEvidence.push(missing("certification.harness.mutation", "private trusted observation module changed during certification"));
      }
      const sourceAfter = readStableRegularFile(trusted.root, resolve(trusted.root, TRUSTED_OBSERVATION_MODULE), "trusted observation module end check");
      if (sourceAfter.identity !== trusted.moduleSourceIdentity || sha256(sourceAfter.bytes) !== goalArtifactHash(goal, TRUSTED_OBSERVATION_MODULE)) {
        missingEvidence.push(missing("certification.harness.mutation", "trusted observation module source changed during certification"));
      }
      if (trusted.module.measurementHarnessIdentity(trusted.root) !== trusted.webHarnessIdentity) {
        missingEvidence.push(missing("certification.harness.mutation", "trusted measurement harness identity changed during certification"));
      }
    } catch (error) {
      missingEvidence.push(missing("certification.harness.mutation", error instanceof Error ? error.message : String(error)));
    }
  } finally {
    const require = createRequire(import.meta.url);
    try { delete require.cache[require.resolve(trusted.privateModulePath)]; } catch { /* already absent */ }
    rmSync(trusted.privateDirectory, { recursive: true, force: true });
  }
  return missingEvidence;
}
