// Build the MCP stdio bundle: esbuild-collapse apps/mcp-server/src/index.ts and its transitive
// workspace closure into a CODE-SPLIT ESM bundle under dist/bundle/, plus a tiny
// `module.enableCompileCache()` launcher at dist/mcp-launcher.mjs.
//
// Why (W-36-21): the hook path has a bundle, a compile-cache launcher and an import-graph
// ratchet; the MCP path had none of the three. Every MCP host restart re-parses the server's own
// 24-module eager graph plus the whole @serai/core dist closure behind it, and nothing stopped a
// new eager edge from re-attaching a domain the lazy-import design (domain-modules.ts, finding
// #12) exists to keep out of startup.
//
// Three invariants make this bundle honest rather than merely smaller:
//
//  1. LAZY DOMAIN CHUNKS SURVIVE. `splitting: true` is not an optimization here, it is the
//     contract. Without it esbuild inlines every dynamic tool-domain import target
//     into the single output file, so the process would parse all 29 domain modules at startup —
//     exactly the cost domain-modules.ts removed — while still *looking* lazy because the
//     `import()` call is still there. With splitting, each domain lands in its own chunk that is
//     only read when hub_load_tools(domain) asks for it.
//
//  2. NATIVE/WASM STAYS EXTERNAL. @cedar-policy/cedar-wasm (policy engine), better-sqlite3
//     (SqliteHubStore) and gpt-tokenizer (exact o200k_base accounting) are all loaded by
//     packages/core through `createRequire(import.meta.url)` — a runtime require of a native
//     binding / wasm sidecar / large encoding table that cannot be inlined. In the bundle
//     `import.meta.url` is the OUTPUT file, so those requires resolve from
//     apps/mcp-server/node_modules; that is why all three are direct dependencies of this package
//     (the same reason @cedar-policy/cedar-wasm is a direct apps/cli dependency). Drop the
//     dependency and cedar throws, which fails every governed decision CLOSED, and the tokenizer
//     silently degrades from exact to estimated.
//
//  3. IDENTIFIERS ARE NOT MINIFIED. `assertGovernedDirectMcpHandler` (src/tool-loader.ts:275-288)
//     is a SOURCE-TEXT guard: it runs `Function.prototype.toString` over every direct handler that
//     maps to a governed catalog tool and demands the text contain `invokeGovernedMcpTool` plus the
//     quoted catalog tool name. Identifier minification renames that symbol, so a fully minified
//     bundle throws at startup — `MCP direct handler hub_install_extension maps to governed catalog
//     tool hub.install_extension` — before the transport ever connects. Whitespace and syntax
//     minification are safe (they touch neither the symbol nor the string literal); identifier
//     minification is not, and turning it back on without changing that guard breaks the server.
//
// The artifact is deliberately NOT wired into `hub mcp serve` yet — `mcpServerLaunchPlan()` still
// chooses dist vs tsx source. This publishes the launcher candidate and the ratchets that keep it
// honest; switching the default launch path is a separate ops decision.
//
// Run: node apps/mcp-server/scripts/build-mcp-bundle.mjs   (invoked by `pnpm build` after tsc).

import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { build } from "esbuild";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mcpLauncherSource } from "./mcp-launcher-source.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(packageRoot, "..", "..");
const coreRoot = join(workspaceRoot, "packages", "core");

/** The one entry. Everything else is reached from it, eagerly or through a domain chunk. */
export const MCP_BUNDLE_ENTRY = join(packageRoot, "src", "index.ts");
export const MCP_BUNDLE_OUTDIR = join(packageRoot, "dist", "bundle");
export const MCP_BUNDLE_ENTRY_OUTPUT = "index.mjs";
export const MCP_BUNDLE_MANIFEST = "bundle-manifest.json";
export const MCP_LAUNCHER_OUTFILE = join(packageRoot, "dist", "mcp-launcher.mjs");

/**
 * Runtime-resolved specifiers that must never be inlined. Each is required through
 * `createRequire(import.meta.url)` inside packages/core, so bundling them would either break a
 * native binding outright or bake a wasm/encoding sidecar path that no longer resolves.
 */
export const MCP_BUNDLE_EXTERNALS = Object.freeze([
  "@cedar-policy/cedar-wasm",
  "@cedar-policy/cedar-wasm/*",
  "better-sqlite3",
  "gpt-tokenizer",
  "gpt-tokenizer/*"
]);

/**
 * The specifiers packages/core hands to a `createRequire()` binding at runtime. esbuild cannot see
 * these (the callee is a local variable, not the `require` identifier, and one of them is assembled
 * from constants), so they are never inlined and must RESOLVE from the emitted bundle's own
 * directory — which is why each owning package is a direct dependency of this package, exactly as
 * @cedar-policy/cedar-wasm is a direct apps/cli dependency for the hook bundle. The bundle test
 * resolves each one from the output file's URL; a missing dependency there means cedar throws and
 * every governed decision fails CLOSED, or exact token accounting silently degrades to an estimate.
 */
export const MCP_BUNDLE_RUNTIME_REQUIRES = Object.freeze([
  "@cedar-policy/cedar-wasm/nodejs",
  "better-sqlite3",
  "gpt-tokenizer/encoding/o200k_base"
]);

// ESM-on-node interop: bundled CJS dependencies may still reference require/__filename/__dirname
// at runtime. Core's own `createRequire(import.meta.url)` keeps working against the output file.
const NODE_ESM_BANNER =
  "import { createRequire as __serai_cr } from 'node:module';" +
  "import { fileURLToPath as __serai_ftu } from 'node:url';" +
  "import { dirname as __serai_dn } from 'node:path';" +
  "const require = __serai_cr(import.meta.url);" +
  "const __filename = __serai_ftu(import.meta.url);" +
  "const __dirname = __serai_dn(__filename);";

function newestMtime(dir, ext) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(path, ext));
    else if (entry.name.endsWith(ext)) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

/**
 * STALE-INPUT GUARD, identical in intent to the hook bundle's. esbuild resolves @serai/core
 * through its package exports, which point at packages/core/DIST — so this bundle inlines whatever
 * core dist happens to contain. Building over a stale core dist produces a bundle whose inlined
 * core logic is older than core src while every mtime downstream says "fresh". Fail loudly.
 *
 * @returns {{ ok: true } | { ok: false; message: string }}
 */
export function inspectCoreDistFreshness(root = coreRoot) {
  let srcNewest = Infinity;
  let distNewest = 0;
  const srcRoot = join(root, "src");
  let srcAbsent = false;
  try {
    lstatSync(srcRoot);
  } catch (error) {
    srcAbsent = error.code === "ENOENT";
  }
  if (srcAbsent) {
    // Image stages carry prebuilt dist only. An absent source root has no frontier;
    // broken symlinks, unreadable roots and failures inside an existing tree still fail closed.
    srcNewest = 0;
  } else {
    try {
      srcNewest = newestMtime(srcRoot, ".ts");
    } catch {
      // Unreadable core src: treat as maximally new so the guard fails closed.
    }
  }
  try {
    distNewest = newestMtime(join(root, "dist"), ".js");
  } catch {
    distNewest = 0; // A missing core dist is always stale.
  }
  if (distNewest > 0 && distNewest >= srcNewest) return { ok: true };
  return {
    ok: false,
    message:
      (srcAbsent
        ? "[build-mcp-bundle] REFUSING to bundle: packages/core/dist is empty or missing.\n"
        : "[build-mcp-bundle] REFUSING to bundle: packages/core/dist is older than packages/core/src.\n") +
      "  The bundle requires current core DIST. Run `pnpm --filter @serai/core build` first\n" +
      "  (or `pnpm build` at the repo root, which builds in dependency order)."
  };
}

function outputKey(outdir, absolutePath) {
  return relative(outdir, absolutePath).split(/[\\/]/).join("/");
}

/**
 * Split the emitted chunks into the set the process parses at STARTUP (reached from the entry by
 * static `import` statements only) and the set it parses lazily (reached only through a
 * `dynamic-import` edge). This is the measurement the byte ratchet pins: total size matters far
 * less than how much of it a cold start has to compile.
 */
function partitionChunks(metafile, outdir, entryOutput) {
  const outputs = new Map(
    Object.entries(metafile.outputs).map(([path, value]) => [
      outputKey(outdir, resolve(process.cwd(), path)),
      value
    ])
  );
  const eager = new Set();
  const queue = [entryOutput];
  while (queue.length > 0) {
    const current = queue.pop();
    if (eager.has(current)) continue;
    const output = outputs.get(current);
    if (!output) continue;
    eager.add(current);
    for (const edge of output.imports ?? []) {
      if (edge.external) continue;
      if (edge.kind !== "import-statement") continue;
      queue.push(outputKey(outdir, resolve(process.cwd(), edge.path)));
    }
  }
  const lazy = [...outputs.keys()].filter((key) => !eager.has(key)).sort();
  return { outputs, eager: [...eager].sort(), lazy };
}

/**
 * Every specifier esbuild left as a real import edge in the output. A collapsed bundle should show
 * nothing here but Node builtins: any `@serai/*` or third-party name means part of the closure was
 * NOT inlined. The native/wasm requires are deliberately invisible to this list — they are
 * `createRequire()` calls on a local binding, not import edges, so they are pinned by specifier
 * text instead (see MCP_BUNDLE_RUNTIME_REQUIRES).
 */
function externalImports(metafile) {
  const specifiers = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const edge of output.imports ?? []) {
      if (edge.external) specifiers.add(edge.path);
    }
  }
  return [...specifiers].sort();
}

const domainModuleDir = join(packageRoot, "src", "tools");

/**
 * Map every `src/tools/<name>.ts` module to the emitted chunk that contains it, so a test can join
 * this against the real domain authority (`HUB_TOOL_DOMAINS`) and assert no domain module rode
 * into the eager set. Deliberately NOT filtered to domains here: `src/tools/public-invocation.ts`
 * is an eagerly-imported helper that merely lives in the same directory, and hiding it would hide
 * the one case where a tools/ module IS legitimately eager. Input keys are relative to the build's
 * cwd, which is not fixed — resolve before matching.
 */
function toolModuleChunks(metafile, outdir) {
  const map = {};
  for (const [path, output] of Object.entries(metafile.outputs)) {
    const key = outputKey(outdir, resolve(process.cwd(), path));
    for (const input of Object.keys(output.inputs ?? {})) {
      const absolute = resolve(process.cwd(), input.replace(/\\/g, "/"));
      if (dirname(absolute) !== domainModuleDir || !absolute.endsWith(".ts")) continue;
      map[relative(domainModuleDir, absolute).replace(/\.ts$/, "")] = key;
    }
  }
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
}

function totalBytes(outputs, keys) {
  return keys.reduce((sum, key) => sum + (outputs.get(key)?.bytes ?? 0), 0);
}

/**
 * Build the bundle + launcher and return the structural manifest.
 *
 * The manifest carries no timestamp, commit or absolute path on purpose: it is a deterministic
 * description of the artifact's SHAPE, so a byte ratchet or a lazy-chunk assertion reads the same
 * value on every machine and a real regression is the only thing that moves it.
 *
 * @param {{ outdir?: string; launcherOutfile?: string; minify?: boolean; log?: (message: string) => void }} [options]
 *   `minify` controls whitespace/syntax minification only; identifiers are never minified.
 */
export async function buildMcpBundle(options = {}) {
  const outdir = options.outdir ?? MCP_BUNDLE_OUTDIR;
  const launcherOutfile = options.launcherOutfile ?? MCP_LAUNCHER_OUTFILE;
  const log = options.log ?? ((message) => console.log(message)); // eslint-disable-line no-console
  const freshness = inspectCoreDistFreshness();
  if (!freshness.ok) throw new Error(freshness.message);

  // A stale chunk from a previous shape would otherwise linger beside the new ones and be counted
  // by the byte ratchet (and, worse, be importable by a stale dynamic specifier).
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });

  const result = await build({
    entryPoints: [MCP_BUNDLE_ENTRY],
    outdir,
    bundle: true,
    // Code splitting is the lazy-domain contract, not a size tweak. See the header.
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node20",
    // See invariant 3 in the header: identifier minification breaks the governed direct-handler
    // source-text guard. Whitespace + syntax minification keep the size win without that risk.
    minifyWhitespace: options.minify ?? true,
    minifySyntax: options.minify ?? true,
    minifyIdentifiers: false,
    sourcemap: false,
    legalComments: "none",
    banner: { js: NODE_ESM_BANNER },
    entryNames: "[name]",
    // Keep split-chunk specifiers compact: each path is repeated in its importers, so the shorter
    // internal directory preserves the SDK laziness win in total bytes as well as eager bytes.
    chunkNames: "c/[hash]",
    outExtension: { ".js": ".mjs" },
    external: [...MCP_BUNDLE_EXTERNALS],
    logLevel: "warning",
    metafile: true
  });

  const metafile = result.metafile;
  const { outputs, eager, lazy } = partitionChunks(metafile, outdir, MCP_BUNDLE_ENTRY_OUTPUT);
  if (!eager.includes(MCP_BUNDLE_ENTRY_OUTPUT)) {
    throw new Error(`MCP bundle entry chunk is missing: ${MCP_BUNDLE_ENTRY_OUTPUT}`);
  }
  const manifest = {
    kind: "serai-mcp-bundle-manifest.v1",
    entry: MCP_BUNDLE_ENTRY_OUTPUT,
    eagerChunks: eager,
    lazyChunks: lazy,
    eagerBytes: totalBytes(outputs, eager),
    lazyBytes: totalBytes(outputs, lazy),
    totalBytes: totalBytes(outputs, [...eager, ...lazy]),
    externalImports: externalImports(metafile),
    toolModuleChunks: toolModuleChunks(metafile, outdir)
  };
  await writeFile(join(outdir, MCP_BUNDLE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  await mkdir(dirname(launcherOutfile), { recursive: true });
  const target = `./${outputKey(dirname(launcherOutfile), join(outdir, MCP_BUNDLE_ENTRY_OUTPUT))}`;
  await writeFile(launcherOutfile, mcpLauncherSource(target), "utf8");
  await chmod(launcherOutfile, 0o755);

  log(
    `[build-mcp-bundle] wrote ${join(outdir, MCP_BUNDLE_ENTRY_OUTPUT)} ` +
      `(${(manifest.eagerBytes / 1024).toFixed(0)} KiB eager, ` +
      `${(manifest.lazyBytes / 1024).toFixed(0)} KiB across ${manifest.lazyChunks.length} lazy chunks)`
  );
  log(`[build-mcp-bundle] wrote ${launcherOutfile}`);
  return manifest;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  try {
    await buildMcpBundle();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
