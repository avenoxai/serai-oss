import { isMainModule } from "../../../scripts/lib/script-entry.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { brotliCompressSync, gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { measurementHarnessIdentity, verifyWebBuildProvenance } from "./build-provenance.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.join(__dirname, "..");
const repoRoot = path.join(appRoot, "..", "..");

export const defaultBudgetsKiB = {
  // Public surfaces — the conversion/SEO-critical routes. Measured 2026-07-11 after the
  // LazyMotion + lazy-supabase passes: marketing 607 KiB raw, login 394 KiB raw. Budgets
  // carry ~7% headroom; a regression here means framer/supabase-class weight crept back
  // into a first load a stranger pays.
  "/(marketing)/page": 650,
  "/login/page": 425,
  "/app/layout": 540,
  "/app/command-center/page": 570,
  "/app/agents/page": 570,
  "/app/war-room/page": 650,
  "/app/documents/page": 700,
  "/app/documents/graph/page": 565,
  "/app/graph/page": 790
};

export function parseArgs(argv) {
  const args = {
    appRoot,
    json: false,
    baseline: undefined,
    manifest: undefined,
    budgets: defaultBudgetsKiB
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--manifest") {
      args.manifest = argv[i + 1];
      i += 1;
    } else if (arg === "--app-root") {
      args.appRoot = argv[i + 1];
      i += 1;
    } else if (arg === "--baseline") {
      args.baseline = argv[i + 1];
      i += 1;
    } else if (arg === "--budget") {
      const raw = argv[i + 1] ?? "";
      const eq = raw.lastIndexOf("=");
      if (eq <= 0) throw new Error(`Invalid --budget value "${raw}". Expected /route=123`);
      const route = raw.slice(0, eq);
      const value = Number(raw.slice(eq + 1));
      if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid KiB budget for ${route}: ${raw.slice(eq + 1)}`);
      if (route === "/app/layout" && value > defaultBudgetsKiB["/app/layout"]) {
        throw new Error(`Cannot raise /app/layout above the authoritative ${defaultBudgetsKiB["/app/layout"]} KiB acceptance limit`);
      }
      args.budgets = { ...args.budgets, [route]: value };
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

export function readManifest(manifestPath) {
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function resolveBuildAsset(buildDir, asset) {
  if (typeof asset !== "string" || asset.length === 0 || path.isAbsolute(asset) || /^[a-z][a-z0-9+.-]*:/i.test(asset)) {
    return null;
  }
  const resolvedBuildDir = path.resolve(buildDir);
  const filePath = path.resolve(resolvedBuildDir, asset);
  const relative = path.relative(resolvedBuildDir, filePath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  if (existsSync(filePath)) {
    const realBuildDir = realpathSync(resolvedBuildDir);
    const realFilePath = realpathSync(filePath);
    const realRelative = path.relative(realBuildDir, realFilePath);
    if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) return null;
  }
  return filePath;
}

/**
 * @typedef {{ content: Buffer, gzipBytes: number, brotliBytes: number, sha256: string }} AssetMeasurement
 * @typedef {Map<string, AssetMeasurement>} AssetMeasurementCache
 */

/** @param {AssetMeasurementCache} measurements */
function measureAsset(buildDir, asset, measurements) {
  const filePath = resolveBuildAsset(buildDir, asset);
  const invalidPath = filePath === null;
  const missing = invalidPath || !existsSync(filePath);
  const content = missing ? Buffer.alloc(0) : readFileSync(filePath);
  const previous = missing ? undefined : measurements.get(filePath);
  let facts = previous && content.equals(previous.content) ? previous : undefined;
  if (!missing && !facts) {
    facts = {
      content,
      gzipBytes: gzipSync(content).length,
      brotliBytes: brotliCompressSync(content).length,
      sha256: createHash("sha256").update(content).digest("hex")
    };
    measurements.set(filePath, facts);
  }
  // Revalidate and reread every occurrence; reuse only exact-byte measurement facts.
  // Keep the retained bytes private and return a fresh row for each manifest entry.
  return {
    path: typeof asset === "string" ? asset : String(asset),
    bytes: content.length,
    gzipBytes: facts?.gzipBytes ?? 0,
    brotliBytes: facts?.brotliBytes ?? 0,
    sha256: facts?.sha256 ?? null,
    invalidPath,
    missing
  };
}

function assertValidBudgets(budgets) {
  if (!budgets || typeof budgets !== "object" || Array.isArray(budgets) || Object.keys(budgets).length === 0) {
    throw new Error("Build budgets must be a non-empty route map");
  }
  for (const [route, budgetKiB] of Object.entries(budgets)) {
    if (typeof route !== "string" || route.length === 0 || !Number.isFinite(budgetKiB) || budgetKiB <= 0) {
      throw new Error(`Build budget for ${route || "<empty route>"} must be finite and greater than zero`);
    }
  }
}

/** @param {AssetMeasurementCache} measurements */
function measureRouteWithMeasurements(manifest, buildDir, route, budgetKiB, baseline, measurements) {
  const assets = manifest.pages?.[route];
  if (!Array.isArray(assets)) {
    return {
      route,
      budgetKiB,
      bytes: 0,
      gzipBytes: 0,
      brotliBytes: 0,
      deltaBytes: 0,
      kib: 0,
      assets: [],
      missing: true,
      failureReason: "route missing from app-build-manifest",
      pass: false
    };
  }

  const measuredAssets = assets.map((asset) => measureAsset(buildDir, asset, measurements));
  const bytes = measuredAssets.reduce((sum, asset) => sum + asset.bytes, 0);
  const gzipBytes = measuredAssets.reduce((sum, asset) => sum + asset.gzipBytes, 0);
  const brotliBytes = measuredAssets.reduce((sum, asset) => sum + asset.brotliBytes, 0);
  const kib = bytes / 1024;
  const baselineBytes = baseline?.[route]?.bytes;
  const missingAssets = measuredAssets.some((asset) => asset.missing);
  const missing = measuredAssets.length === 0 || missingAssets;

  return {
    route,
    budgetKiB,
    bytes,
    gzipBytes,
    brotliBytes,
    deltaBytes: typeof baselineBytes === "number" ? bytes - baselineBytes : 0,
    kib,
    assets: measuredAssets,
    missing,
    ...(measuredAssets.length === 0
      ? { failureReason: "route has no emitted build assets" }
      : missingAssets
        ? { failureReason: "one or more emitted build assets are missing" }
        : {}),
    pass: kib <= budgetKiB && !missing
  };
}

export function measureRoute(manifest, buildDir, route, budgetKiB, baseline) {
  return measureRouteWithMeasurements(
    manifest, buildDir, route, budgetKiB, baseline,
    /** @type {AssetMeasurementCache} */ (new Map())
  );
}

export function routeBudgetsForManifest(manifest, budgets = defaultBudgetsKiB) {
  assertValidBudgets(budgets);
  const routes = [...new Set([...Object.keys(budgets), ...Object.keys(manifest.pages ?? {})])].sort();
  const configuredBudgets = Object.values(budgets).filter((value) => Number.isFinite(value) && value > 0);
  const fallbackBudget = configuredBudgets.length > 0 ? Math.max(...configuredBudgets) : 0;
  return Object.fromEntries(routes.map((route) => [route, budgets[route] ?? fallbackBudget]));
}

/**
 * @typedef {{ appRoot?: string, manifest?: string, budgets?: Record<string, number>, baseline?: string }} MeasureBudgetOptions
 */

/**
 * @param {MeasureBudgetOptions} [options]
 */
export function measureBudgets({ appRoot: root = appRoot, manifest, budgets = defaultBudgetsKiB, baseline } = {}) {
  const manifestPath = manifest ?? path.join(root, ".next/app-build-manifest.json");
  const buildDir = path.dirname(manifestPath);
  const parsed = readManifest(manifestPath);
  const baselineRows = baseline ? readManifest(baseline).results : undefined;
  const baselineByRoute = Array.isArray(baselineRows)
    ? Object.fromEntries(baselineRows.map((row) => [row.route, row]))
    : undefined;
  /** @type {AssetMeasurementCache} */
  const measurements = new Map();
  return Object.entries(routeBudgetsForManifest(parsed, budgets)).map(([route, budgetKiB]) =>
    measureRouteWithMeasurements(parsed, buildDir, route, budgetKiB, baselineByRoute, measurements)
  );
}

export function measureBudgetReport(options = {}, reportOptions = {}) {
  const root = options.appRoot ?? appRoot;
  const manifestPath = options.manifest ?? path.join(root, ".next/app-build-manifest.json");
  const budgets = options.budgets ?? defaultBudgetsKiB;
  const results = measureBudgets({ ...options, appRoot: root, manifest: manifestPath, budgets });
  const manifestBytes = readFileSync(manifestPath);
  const buildIdPath = path.join(path.dirname(manifestPath), "BUILD_ID");
  const buildIdBytes = existsSync(buildIdPath) ? readFileSync(buildIdPath) : null;
  const buildId = buildIdBytes?.toString("utf8").trim() ?? "";
  const provenance = reportOptions.verifyProvenance
    ? reportOptions.verifyProvenance()
    : verifyWebBuildProvenance(repoRoot, reportOptions.env ?? process.env);
  const requiredRoutes = Object.keys(budgets).sort();
  const measuredRoutes = results.filter((result) => !result.missing).map((result) => result.route);
  const missingRoutes = requiredRoutes.filter((route) => !measuredRoutes.includes(route));
  const artifactComplete = provenance.ok && buildId.length > 0 && results.length > 0 && missingRoutes.length === 0 && results.every((result) => !result.missing);
  return buildBudgetReport(results, {
    ...reportOptions,
    evidence: {
      kind: "next-build-assets",
      status: artifactComplete ? "measured" : "invalid",
      artifactRoot: ".next",
      buildIdPath: ".next/BUILD_ID",
      buildId: buildId || null,
      buildIdSha256: buildIdBytes ? createHash("sha256").update(buildIdBytes).digest("hex") : null,
      provenancePath: provenance.provenancePath ?? ".next/serai-build-provenance.v1.json",
      provenanceSha256: provenance.provenanceSha256 ?? null,
      appInputDigest: provenance.currentInput?.digest ?? null,
      appOutputDigest: provenance.currentOutput?.digest ?? null,
      appGitHead: provenance.currentInput?.git?.head ?? null,
      measurementHarnessIdentity: provenance.harnessIdentity ?? measurementHarnessIdentity(repoRoot),
      provenanceReasons: provenance.reasons ?? [],
      manifestPath: path.relative(root, manifestPath) || path.basename(manifestPath),
      manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
      requiredRoutes,
      measuredRoutes,
      missingRoutes,
      measuredAssetCount: results.reduce((sum, result) => sum + result.assets.length, 0)
    }
  });
}

export function resolveCodeVersion(root = repoRoot, env = process.env) {
  const envVersion = env.SERAI_COMMIT?.trim();
  if (envVersion) return envVersion;
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  const head = result.status === 0 ? result.stdout.trim() : "";
  return head || "dev";
}

export function buildBudgetReport(
  results,
  { root = repoRoot, env = process.env, generatedAt = new Date().toISOString(), evidence } = {}
) {
  const failed = results.filter((result) => !result.pass);
  return {
    ok: results.length > 0 && failed.length === 0 && (!evidence || evidence.status === "measured"),
    generatedAt,
    codeVersion: resolveCodeVersion(root, env),
    ...(evidence ? { evidence } : {}),
    results
  };
}

function formatResult(result) {
  const status = result.pass ? "PASS" : "FAIL";
  const kib = result.kib.toFixed(1);
  const gzipKiB = (result.gzipBytes / 1024).toFixed(1);
  const brotliKiB = (result.brotliBytes / 1024).toFixed(1);
  const delta = result.deltaBytes === 0 ? "±0 B" : `${result.deltaBytes > 0 ? "+" : ""}${result.deltaBytes} B`;
  return `${status} ${result.route}: ${kib} KiB raw / ${gzipKiB} KiB gzip / ${brotliKiB} KiB br / ${result.budgetKiB} KiB (${delta}, ${result.assets.length} assets)`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = measureBudgetReport(args);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const result of report.results) console.log(formatResult(result));
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
