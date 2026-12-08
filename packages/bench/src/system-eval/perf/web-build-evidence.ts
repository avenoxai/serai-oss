import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { PERF_WEB_METRIC_KEY, type PerfWebMetricEvidence } from "./types.js";

export const WEB_FIRST_LOAD_ROUTE = "/app/layout" as const;
export const WEB_FIRST_LOAD_ACCEPTANCE_KIB = 540 as const;
export const WEB_BUILD_ID_PATH = ".next/BUILD_ID";
export const WEB_BUILD_MANIFEST_PATH = ".next/app-build-manifest.json";
export const WEB_BUILD_PROVENANCE_PATH = ".next/serai-build-provenance.v1.json";
export const REQUIRED_WEB_BUDGETS_KIB = {
  "/(marketing)/page": 650,
  "/login/page": 425,
  "/app/layout": WEB_FIRST_LOAD_ACCEPTANCE_KIB,
  "/app/command-center/page": 570,
  "/app/agents/page": 570,
  "/app/war-room/page": 650,
  "/app/documents/page": 700,
  "/app/documents/graph/page": 565,
  "/app/graph/page": 790
} as const;
export const REQUIRED_WEB_ROUTES = Object.keys(REQUIRED_WEB_BUDGETS_KIB).sort();

export interface WebBuildProvenanceVerification {
  ok: boolean;
  reasons: string[];
  provenancePath?: string;
  provenanceSha256?: string;
  harnessIdentity?: string;
  currentInput?: {
    digest: string;
    git: { head: string; dirty: boolean; dirtyDigest: string };
  };
  currentOutput?: {
    digest: string;
    buildId: string;
    buildIdSha256: string;
    manifestSha256: string;
    assetCount: number;
    assetBytes: number;
  };
}

export interface WebBudgetVerificationDeps {
  readArtifact?: (artifactPath: string) => Buffer;
  verifyProvenance?: (root: string) => WebBuildProvenanceVerification;
  /** SHA-256 of the exact stable report bytes that produced `report`. */
  reportSha256?: string;
  artifactObservation?: {
    buildId: string;
    buildIdSha256: string;
    manifest: Record<string, unknown>;
    manifestSha256: string;
    assetFacts: Record<string, {
      bytes: number;
      gzipBytes: number;
      brotliBytes: number;
      sha256: string;
    }>;
  };
}

export interface VerifiedWebBudgetResult {
  value?: number;
  evidence?: PerfWebMetricEvidence;
  warnings: string[];
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function recordNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function sameStringArray(actual: unknown, expected: string[]): boolean {
  return Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index]);
}

function resolveWebBuildAssetPath(root: string, assetPath: string): string | null {
  if (assetPath.length === 0 || assetPath.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(assetPath)) return null;
  const buildRoot = resolve(root, "apps/web/.next");
  const artifactPath = resolve(buildRoot, assetPath);
  const relativePath = relative(buildRoot, artifactPath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || relativePath.startsWith("/")) return null;
  return artifactPath;
}

function readLocalWebBuildArtifact(root: string, artifactPath: string): Buffer {
  const expectedBuildRoot = resolve(root, "apps/web/.next");
  const realBuildRoot = realpathSync(expectedBuildRoot);
  const expectedRealBuildRoot = join(realpathSync(dirname(expectedBuildRoot)), ".next");
  if (realBuildRoot !== expectedRealBuildRoot) throw new Error("apps/web/.next must not be a symlink");
  const realArtifactPath = realpathSync(artifactPath);
  const relativePath = relative(realBuildRoot, realArtifactPath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || relativePath.startsWith("/")) {
    throw new Error("build artifact resolves outside apps/web/.next");
  }
  return readFileSync(realArtifactPath);
}

function defaultVerifyProvenance(root: string): WebBuildProvenanceVerification {
  const resolvedRoot = resolve(root);
  const script = resolve(resolvedRoot, "apps/web/scripts/build-provenance.mjs");
  const result = spawnSync(process.execPath, [script, "verify", "--root", resolvedRoot], {
    cwd: resolvedRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    return JSON.parse(result.stdout) as WebBuildProvenanceVerification;
  } catch {
    return {
      ok: false,
      reasons: [`build provenance verifier failed: ${result.stderr.trim() || `exit ${result.status ?? "unknown"}`}`]
    };
  }
}

export function verifyWebBudgetReport(
  report: unknown,
  root: string,
  deps: WebBudgetVerificationDeps = {}
): VerifiedWebBudgetResult {
  const warnings: string[] = [];
  const warn = (reason: string): void => { warnings.push(reason); };
  if (!isRecord(report)) return { warnings: ["webBudget report is not an object with measured build-artifact evidence"] };
  if (report.ok !== true) warn("webBudget report did not pass its required route budgets");

  const provenance = (deps.verifyProvenance ?? defaultVerifyProvenance)(root);
  if (!provenance.ok) {
    for (const reason of provenance.reasons) warn(`webBudget build provenance invalid: ${reason}`);
  }
  const evidence = isRecord(report.evidence) ? report.evidence : undefined;
  if (evidence?.kind !== "next-build-assets" || evidence.status !== "measured") {
    warn("webBudget report lacks measured Next.js build-asset provenance");
  }
  if (
    evidence?.artifactRoot !== ".next" ||
    evidence?.manifestPath !== WEB_BUILD_MANIFEST_PATH ||
    evidence?.buildIdPath !== WEB_BUILD_ID_PATH ||
    evidence?.provenancePath !== WEB_BUILD_PROVENANCE_PATH
  ) {
    warn("webBudget report does not use the fixed local Next artifact paths");
  }
  if (
    !provenance.currentInput ||
    !provenance.currentOutput ||
    evidence?.appInputDigest !== provenance.currentInput.digest ||
    evidence?.appOutputDigest !== provenance.currentOutput.digest ||
    evidence?.appGitHead !== provenance.currentInput.git.head ||
    report.codeVersion !== provenance.currentInput.git.head ||
    evidence?.provenanceSha256 !== provenance.provenanceSha256 ||
    evidence?.measurementHarnessIdentity !== provenance.harnessIdentity
  ) {
    warn("webBudget report identity does not match the recomputed current app build and measurement harness");
  }
  if (provenance.currentInput?.git.dirty) warn("webBudget app build provenance was captured from dirty inputs");

  const readArtifact = deps.readArtifact ?? ((artifactPath: string) => readLocalWebBuildArtifact(root, artifactPath));
  const observed = deps.artifactObservation;
  const buildIdArtifactPath = resolve(root, "apps/web", WEB_BUILD_ID_PATH);
  let currentBuildId = observed?.buildId ?? "";
  let buildIdSha256 = observed?.buildIdSha256;
  if (!observed) {
    try {
      const buildIdBytes = readArtifact(buildIdArtifactPath);
      currentBuildId = buildIdBytes.toString("utf8").trim();
      buildIdSha256 = sha256(buildIdBytes);
    } catch (error) {
      warn(`webBudget current build identity is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (
    currentBuildId.length === 0 ||
    evidence?.buildId !== currentBuildId ||
    !buildIdSha256 ||
    evidence?.buildIdSha256 !== buildIdSha256 ||
    provenance.currentInput?.digest !== currentBuildId
  ) {
    warn("webBudget report build identity is not bound to current source/dependency inputs");
  }

  const manifestArtifactPath = resolve(root, "apps/web", WEB_BUILD_MANIFEST_PATH);
  let manifest: Record<string, unknown> | undefined = observed?.manifest;
  let manifestSha256 = observed?.manifestSha256;
  if (!observed) {
    try {
      const manifestBytes = readArtifact(manifestArtifactPath);
      const parsed = JSON.parse(manifestBytes.toString("utf8")) as unknown;
      if (!isRecord(parsed)) throw new Error("manifest JSON is not an object");
      manifest = parsed;
      manifestSha256 = sha256(manifestBytes);
    } catch (error) {
      warn(`webBudget current build manifest is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!manifestSha256 || evidence?.manifestSha256 !== manifestSha256) {
    warn("webBudget report manifest digest does not match the current build artifact");
  }

  if (!sameStringArray(evidence?.requiredRoutes, REQUIRED_WEB_ROUTES)) {
    warn("webBudget report required route coverage does not match the independently configured canonical routes");
  }
  const declaredMeasuredRoutes = Array.isArray(evidence?.measuredRoutes) ? evidence.measuredRoutes : [];
  if (REQUIRED_WEB_ROUTES.some((route) => !declaredMeasuredRoutes.includes(route))) {
    warn("webBudget report does not declare every canonical route as measured");
  }
  const declaredMissingRoutes = Array.isArray(evidence?.missingRoutes) ? evidence.missingRoutes : undefined;
  if (!declaredMissingRoutes || declaredMissingRoutes.length > 0) warn("webBudget report declares missing required routes");

  const results = Array.isArray(report.results) ? report.results : [];
  if (results.length === 0) warn("webBudget report has no measured route results");
  const rows = results.filter(isRecord);
  const manifestPages = manifest && isRecord(manifest.pages) ? manifest.pages : undefined;
  const actualManifestAssetCount = Object.values(manifestPages ?? {}).reduce<number>(
    (count, assets) => count + (Array.isArray(assets) ? assets.length : 0),
    0
  );
  let firstLoadValue: number | undefined;
  for (const route of REQUIRED_WEB_ROUTES) {
    const routeRows = rows.filter((candidate) => candidate.route === route);
    const row = routeRows[0];
    if (!row || routeRows.length !== 1) {
      warn(`webBudget report omitted or duplicated required route ${route}`);
      continue;
    }
    const canonicalBudget = REQUIRED_WEB_BUDGETS_KIB[route as keyof typeof REQUIRED_WEB_BUDGETS_KIB];
    const budgetKiB = recordNumber(row, "budgetKiB");
    if (budgetKiB === undefined || budgetKiB <= 0 || budgetKiB > canonicalBudget) {
      warn(`webBudget route ${route} budget must be finite, positive, and no greater than ${canonicalBudget} KiB`);
    }
    const manifestAssets = manifestPages?.[route];
    if (!Array.isArray(manifestAssets) || manifestAssets.length === 0 || manifestAssets.some((asset) => typeof asset !== "string")) {
      warn(`webBudget current build manifest omits assets for required route ${route}`);
      continue;
    }
    const expectedAssetPaths = manifestAssets as string[];
    const assets = Array.isArray(row.assets) ? row.assets.filter(isRecord) : [];
    if (!sameStringArray(assets.map((asset) => asset.path), expectedAssetPaths)) {
      warn(`webBudget route ${route} asset list does not match the current build manifest`);
    }
    let actualBytes = 0;
    let actualGzipBytes = 0;
    let actualBrotliBytes = 0;
    let readableAssetCount = 0;
    for (let index = 0; index < expectedAssetPaths.length; index += 1) {
      const assetPath = expectedAssetPaths[index] ?? "";
      const artifactPath = resolveWebBuildAssetPath(root, assetPath);
      if (!artifactPath) {
        warn(`webBudget route ${route} contains an unsafe build asset path`);
        continue;
      }
      let actual: { bytes: number; gzipBytes: number; brotliBytes: number; sha256: string } | undefined;
      if (observed) {
        actual = observed.assetFacts[assetPath];
      } else {
        try {
          const bytes = readArtifact(artifactPath);
          actual = {
            bytes: bytes.length,
            gzipBytes: gzipSync(bytes).length,
            brotliBytes: brotliCompressSync(bytes).length,
            sha256: sha256(bytes)
          };
        } catch (error) {
          warn(`webBudget route ${route} build asset ${assetPath} is unavailable: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }
      if (!actual) {
        warn(`webBudget route ${route} build asset ${assetPath} is unavailable from the immutable observation`);
        continue;
      }
      if (actual.bytes <= 0) {
        warn(`webBudget route ${route} build asset ${assetPath} is empty`);
        continue;
      }
      readableAssetCount += 1;
      actualBytes += actual.bytes;
      actualGzipBytes += actual.gzipBytes;
      actualBrotliBytes += actual.brotliBytes;
      const declared = assets[index];
      if (
        !declared ||
        declared.missing !== false ||
        declared.invalidPath === true ||
        recordNumber(declared, "bytes") !== actual.bytes ||
        recordNumber(declared, "gzipBytes") !== actual.gzipBytes ||
        recordNumber(declared, "brotliBytes") !== actual.brotliBytes ||
        declared.sha256 !== actual.sha256
      ) {
        warn(`webBudget route ${route} build asset ${assetPath} does not match current bytes and compression totals`);
      }
    }
    const rowBytes = recordNumber(row, "bytes");
    const rowGzipBytes = recordNumber(row, "gzipBytes");
    const rowBrotliBytes = recordNumber(row, "brotliBytes");
    const rowKib = recordNumber(row, "kib");
    if (
      readableAssetCount !== expectedAssetPaths.length ||
      rowBytes !== actualBytes ||
      rowGzipBytes !== actualGzipBytes ||
      rowBrotliBytes !== actualBrotliBytes ||
      rowKib === undefined ||
      Math.abs(rowKib - rowBytes / 1024) > 1e-9
    ) {
      warn(`webBudget route ${route} totals do not match the current emitted build assets`);
    }
    if (row.pass !== true || row.missing !== false || budgetKiB === undefined || rowKib === undefined || rowKib > budgetKiB) {
      warn(`webBudget route ${route} is not a complete passing measurement`);
    }
    if (route === WEB_FIRST_LOAD_ROUTE && rowKib !== undefined) firstLoadValue = rowKib;
  }
  if (recordNumber(evidence, "measuredAssetCount") !== actualManifestAssetCount) {
    warn("webBudget measured asset count does not match the current canonical route assets");
  }

  if (warnings.length > 0 || firstLoadValue === undefined || !provenance.currentInput || !provenance.currentOutput) {
    return { warnings };
  }
  const appArtifactIdentity = sha256(Buffer.from(stableJson({
    input: provenance.currentInput.digest,
    output: provenance.currentOutput.digest,
    gitHead: provenance.currentInput.git.head
  })));
  const metricEvidence: PerfWebMetricEvidence = {
    schemaVersion: "serai.perf-web-metric-evidence.v1",
    status: "verified",
    metricKey: PERF_WEB_METRIC_KEY,
    value: firstLoadValue,
    route: WEB_FIRST_LOAD_ROUTE,
    budgetKiB: WEB_FIRST_LOAD_ACCEPTANCE_KIB,
    appInputDigest: provenance.currentInput.digest,
    appOutputDigest: provenance.currentOutput.digest,
    appGitHead: provenance.currentInput.git.head,
    appArtifactIdentity,
    measurementHarnessIdentity: provenance.harnessIdentity ?? "",
    provenanceSha256: provenance.provenanceSha256 ?? "",
    reportSha256: deps.reportSha256 ?? ""
  };
  if ([metricEvidence.measurementHarnessIdentity, metricEvidence.provenanceSha256, metricEvidence.reportSha256]
    .some((value) => !/^[a-f0-9]{64}$/i.test(value))) {
    return { warnings: ["webBudget verified evidence is missing a concrete harness, provenance, or raw report digest"] };
  }
  return { value: firstLoadValue, evidence: metricEvidence, warnings: [] };
}

/** Structural validation only. Release authority comes from fresh artifact certification. */
export function hasPerfWebMetricEvidenceShape(value: unknown, metricValue: unknown): value is PerfWebMetricEvidence {
  if (!isRecord(value) || typeof metricValue !== "number" || !Number.isFinite(metricValue)) return false;
  const hashes = [
    value.appInputDigest,
    value.appOutputDigest,
    value.appArtifactIdentity,
    value.measurementHarnessIdentity,
    value.provenanceSha256,
    value.reportSha256
  ];
  return value.schemaVersion === "serai.perf-web-metric-evidence.v1" &&
    value.status === "verified" &&
    value.metricKey === PERF_WEB_METRIC_KEY &&
    value.route === WEB_FIRST_LOAD_ROUTE &&
    value.budgetKiB === WEB_FIRST_LOAD_ACCEPTANCE_KIB &&
    value.value === metricValue &&
    typeof value.appGitHead === "string" && value.appGitHead.length > 0 &&
    hashes.every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash));
}
