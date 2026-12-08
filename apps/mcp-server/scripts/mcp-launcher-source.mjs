// Emitted-launcher source for the MCP stdio bundle, mirroring
// apps/cli/scripts/hub-launcher-source.mjs.
//
// The launcher checks the source frontier and turns Node's compile cache on BEFORE the first
// module of the server graph is parsed, then hand over to the real entry. Node
// only caches what it compiles after `enableCompileCache()` has run, so the call
// cannot live inside the entry it is meant to accelerate — it has to be a tiny
// separate file that imports it. The MCP stdio server is a long-lived process,
// but every host restart (Claude Desktop reload, `hub mcp serve` respawn, an
// editor window) pays a cold parse of the whole bundle plus whatever externals
// it links, which is exactly what V8's code cache removes on the second run.
//
// The emitted file is deliberately location-independent: it resolves its target
// through `import.meta.url`, never through cwd or a relative repo path, so a
// copied/installed dist keeps working.

/**
 * How long a bundle and a source file that share one stamp stay untrusted. Kept equal to
 * BUILD_TIE_SETTLE_MS in apps/cli/bin/dev-hook.mjs: it has to outlast the coarsest timestamp
 * tick a filesystem records (FAT: two seconds).
 */
export const MCP_BUNDLE_TIE_SETTLE_MS = 3_000;

/**
 * @param {string} target Specifier of the real entry, relative to the emitted launcher.
 * @param {{ compileCacheDir?: string }} [options]
 * @returns {string} Launcher module source.
 */
export function mcpLauncherSource(target, options = {}) {
  const compileCacheDir = options.compileCacheDir ?? ".compile-cache";
  return `#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// Node gives FORCE_COLOR precedence over NO_COLOR and warns when both are set. stdout is the
// JSON-RPC channel here, so resolve the conflict before any formatter-capable import can write.
if (process.env.NO_COLOR !== undefined && process.env.FORCE_COLOR !== undefined) {
  delete process.env.FORCE_COLOR;
}

try {
  const nodeModule = await import("node:module");
  if (typeof nodeModule.enableCompileCache === "function") {
    nodeModule.enableCompileCache(join(here, ${JSON.stringify(compileCacheDir)}));
  }
} catch {
  // Compile cache is a pure optimization; older Node runtimes can run the bundle directly.
}

// Absent source trees are normal in an installed dist-only package. Existing but unreadable
// trees fail closed, matching dev-hook's source frontier rule.
function newestSourceMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(path));
    else if (entry.name.endsWith(".ts")) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}
function sourceFrontier(dir) {
  try {
    lstatSync(dir);
  } catch (error) {
    return error.code === "ENOENT" ? 0 : Infinity;
  }
  try {
    return newestSourceMtime(dir);
  } catch {
    return Infinity;
  }
}
const sourceUrl = new URL("../src/index.ts", import.meta.url);
const newestSource = Math.max(
  sourceFrontier(dirname(fileURLToPath(sourceUrl))),
  sourceFrontier(fileURLToPath(new URL("../../../packages/core/src", import.meta.url)))
);
let targetUrl = new URL(${JSON.stringify(target)}, import.meta.url);
let bundleIsFresh = false;
try {
  // Strictly newer is fresh. Equal stamps cannot say whether the edit or the build came last, so
  // a tie reads stale while another write could still land on it (the shared stamp is younger
  // than the settle window, or in the future) and fresh once it has settled: the same rule as
  // buildIsFresh in apps/cli/bin/dev-hook.mjs.
  const bundleMtime = statSync(targetUrl).mtimeMs;
  bundleIsFresh = bundleMtime > newestSource ||
    (bundleMtime === newestSource && Date.now() - bundleMtime >= ${MCP_BUNDLE_TIE_SETTLE_MS});
} catch {
  // Missing output falls back only when a source entry is available below.
}
if (!bundleIsFresh) {
  if (!existsSync(sourceUrl)) {
    process.stderr.write("[serai:mcp] bundle is stale or unavailable and source entry is missing; rebuild or reinstall the MCP package.\\n");
    process.exit(1);
  }
  process.stderr.write("[serai:mcp] bundle is stale or unavailable; loading current source.\\n");
  const { register } = await import("tsx/esm/api");
  // An absolute repo config resolves core from source too, and cannot inherit a cwd-relative
  // TSX_TSCONFIG_PATH from a parent CLI process.
  register({ tsconfig: fileURLToPath(new URL("../../../tsconfig.base.json", import.meta.url)) });
  targetUrl = sourceUrl;
}
process.argv = [process.argv[0], fileURLToPath(targetUrl), ...process.argv.slice(2)];
await import(targetUrl.href);
`;
}
