// Build the prebuilt slim-hook bundle: esbuild-collapse apps/cli/src/hub-hook.ts (and its
// transitive @serai/core closure) into ONE minified ESM file at dist/hub-hook.bundle.mjs.
// Also emits tiny package-bin launchers for `hub` and `hub-hook` so installed binaries enable
// Node's compile cache before importing the real dist entrypoint.
//
// Why: a hook process fires on EVERY governed tool call, and its wall time is dominated by
// node's ESM resolve+parse+link of the @serai/core barrel (105 export* modules, the store
// god-object, and formerly the exact tokenizer table) — NOT by the ~3ms hook decision. Measurement
// (gptpro issue-07 verification) showed a subpath export saves ~0ms (the cost is the hook's
// OWN required closure), while collapsing that closure into one compile unit cuts ~35-45% off
// real hook wall time. This routes AROUND the deferred §3 packages/core change: zero core-API
// edits, the decision core (resolveHarnessHook) stays byte-identical (hook-parity.test.ts).
//
// cedar-wasm stays EXTERNAL: policy-cedar.ts loads it via createRequire(import.meta.url)
// ("@cedar-policy/cedar-wasm/nodejs") — a dynamic require of a wasm nodejs module that cannot
// be inlined. In the bundle, import.meta.url is dist/hub-hook.bundle.mjs, so the require
// resolves @cedar-policy/cedar-wasm from apps/cli/node_modules — which is exactly why
// @cedar-policy/cedar-wasm is a direct apps/cli dependency. Without it every governed allow
// would fail-closed to BLOCK.
//
// Run: node apps/cli/scripts/build-hub-hook-bundle.mjs   (invoked by `pnpm build` after tsc).

import { chmod, writeFile } from "node:fs/promises";
import { readdirSync, statSync } from "node:fs";
import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launcherSource } from "./hub-launcher-source.mjs";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(cliRoot, "src", "hub-hook.ts");

// STALE-INPUT GUARD: esbuild resolves @serai/core through its package exports, which point at
// packages/core/DIST — so this bundle inlines whatever core dist happens to contain, while the
// dev-hook launcher's freshness check compares the bundle's mtime against core SRC. A cli-only
// build over a stale core dist therefore produces a bundle the launcher trusts as fresh but
// whose inlined core logic is old (live incident 2026-07-12: the PostCompact plain-text guard
// was in core src+dist-exports for a day, yet hooks kept emitting the pre-guard JSON because
// the 21:10Z bundle had baked in a pre-guard core dist). Fail the build loudly instead.
const coreRoot = resolve(cliRoot, "..", "..", "packages", "core");
function newestMtime(dir, ext) {
  let newest = 0;
  for (const entryInfo of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entryInfo.name);
    if (entryInfo.isDirectory()) newest = Math.max(newest, newestMtime(path, ext));
    else if (entryInfo.name.endsWith(ext)) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}
let coreSrcNewest = Infinity;
let coreDistNewest = 0;
try {
  coreSrcNewest = newestMtime(join(coreRoot, "src"), ".ts");
} catch {
  // unreadable core src: treat as maximally new so the guard below fails closed
}
try {
  coreDistNewest = newestMtime(join(coreRoot, "dist"), ".js");
} catch {
  coreDistNewest = 0; // missing core dist is always stale
}
if (coreDistNewest < coreSrcNewest) {
  console.error(
    "[build-hub-hook-bundle] REFUSING to bundle: packages/core/dist is older than packages/core/src.\n" +
      "  The bundle inlines core DIST; building now would bake stale core logic into a bundle the\n" +
      "  hook launcher will trust as fresh. Run `pnpm --filter @serai/core build` first\n" +
      "  (or `pnpm build` at the repo root, which builds in dependency order)."
  );
  process.exit(1);
}
const outfile = join(cliRoot, "dist", "hub-hook.bundle.mjs");
const hubLauncherOutfile = join(cliRoot, "dist", "hub-launcher.mjs");
const launcherOutfile = join(cliRoot, "dist", "hub-hook-launcher.mjs");

// ESM-on-node interop: provide require/__filename/__dirname for any bundled CJS dep that
// references them at runtime (policy-cedar's own createRequire still works against the
// bundle's import.meta.url; cedar resolves from apps/cli/node_modules).
const NODE_ESM_BANNER =
  "import { createRequire as __serai_cr } from 'node:module';" +
  "import { fileURLToPath as __serai_ftu } from 'node:url';" +
  "import { dirname as __serai_dn } from 'node:path';" +
  "const require = __serai_cr(import.meta.url);" +
  "const __filename = __serai_ftu(import.meta.url);" +
  "const __dirname = __serai_dn(__filename);";

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  sourcemap: false,
  legalComments: "none",
  banner: { js: NODE_ESM_BANNER },
  // wasm policy engine: dynamic createRequire, resolved from apps/cli/node_modules at runtime.
  // exact tokenizer: hook launchers set SERAI_TOKENIZER_FAST_ESTIMATE=1 before import, so the
  // hot path keeps durable token accounting exact elsewhere without bundling BPE tables here.
  external: [
    "@cedar-policy/cedar-wasm",
    "@cedar-policy/cedar-wasm/*",
    "better-sqlite3",
    "gpt-tokenizer",
    "gpt-tokenizer/*"
  ],
  logLevel: "warning",
  metafile: true
});

const bytes = result.metafile
  ? Object.values(result.metafile.outputs).reduce((sum, o) => sum + (o.bytes ?? 0), 0)
  : 0;
// eslint-disable-next-line no-console
console.log(`[build-hub-hook-bundle] wrote ${outfile} (${(bytes / 1024).toFixed(0)} KiB minified)`);

await writeFile(hubLauncherOutfile, launcherSource("./index.js", { loadRepoEnv: true }), "utf8");
await chmod(hubLauncherOutfile, 0o755);
// eslint-disable-next-line no-console
console.log(`[build-hub-hook-bundle] wrote ${hubLauncherOutfile}`);

await writeFile(launcherOutfile, launcherSource("./hub-hook.bundle.mjs", { tokenizerFastEstimate: true }), "utf8");
await chmod(launcherOutfile, 0o755);
// eslint-disable-next-line no-console
console.log(`[build-hub-hook-bundle] wrote ${launcherOutfile}`);
