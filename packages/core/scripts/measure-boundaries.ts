import { build, type Metafile } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { walkRuntimeImports } from "../test/helpers/dependency-graph.js";

export type BoundaryConsumer = "root-runtime" | "factory-runtime" | "lazy-runtime" | "sqlite" | "root-runs" | "runs" | "root-decisions" | "decisions";

const cases: Record<BoundaryConsumer, { source: string; imported: string; operation: "runtime" | "sqlite" | "runs" | "decisions"; symbol: string }> = {
  "root-runtime": { source: "index.ts", imported: "@serai/core", operation: "runtime", symbol: "createRuntimeStore" },
  "factory-runtime": { source: "store/runtime.ts", imported: "./dist/store/runtime.js", operation: "runtime", symbol: "createRuntimeStore" },
  "lazy-runtime": { source: "store/runtime-async.ts", imported: "@serai/core/runtime", operation: "runtime", symbol: "openRuntimeStore" },
  sqlite: { source: "store/sqlite.ts", imported: "@serai/core/store/sqlite", operation: "sqlite", symbol: "SqliteHubStore" },
  "root-runs": { source: "index.ts", imported: "@serai/core", operation: "runs", symbol: "buildRunTimeline" },
  runs: { source: "run-events.ts", imported: "@serai/core/runs", operation: "runs", symbol: "buildRunTimeline" },
  "root-decisions": { source: "index.ts", imported: "@serai/core", operation: "decisions", symbol: "planRuntimeStore" },
  decisions: { source: "decisions/index.ts", imported: "@serai/core/decisions", operation: "decisions", symbol: "planRuntimeStore" }
};

function consumerSource(kind: BoundaryConsumer): string {
  const entry = cases[kind];
  const imports = entry.operation === "sqlite" ? "SqliteHubStore, createEmptyDataset" : entry.symbol;
  const prefix = `import { ${imports} } from ${JSON.stringify(entry.imported)};\n`;
  if (entry.operation === "runtime" || entry.operation === "sqlite") {
    const construct = entry.operation === "sqlite"
      ? "new SqliteHubStore(createEmptyDataset(), process.env.SERAI_STORE_PATH)"
      : `await ${entry.symbol}()`;
    return prefix + `export async function consume() { const store = ${construct}; try { return { backend: store.capabilities.backendKind, workspaces: store.snapshot().workspaces.length }; } finally { if (typeof store.close === "function") store.close(); } }\n`;
  }
  if (entry.operation === "runs") {
    return prefix + 'export function consume() { return buildRunTimeline({ runs: [], runEvents: [] }, { workspaceId: "fixture", now: new Date("2026-10-01T00:00:00.000Z") }); }\n';
  }
  return prefix + 'export function consume() { return planRuntimeStore({ demoMode: false, productionMode: false, hasSupabaseRuntime: false, sqliteCreateIfMissing: false, storeMode: "sqlite", storePath: "/fixture/local.sqlite" }); }\n';
}

const traceLoader = `import { appendFileSync } from "node:fs";
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url.startsWith("file:")) appendFileSync(process.env.SERAI_BOUNDARY_TRACE, url + "\\n");
  return result;
}
`;

const probeRunner = `import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
const require = createRequire(import.meta.url);
globalThis.fetch = async () => { throw new Error("Boundary measurement attempted a network request"); };
function loaded() { return [...new Set([...readFileSync(process.env.SERAI_BOUNDARY_TRACE, "utf8").trim().split("\\n").filter(Boolean), ...Object.keys(require.cache).map(p => pathToFileURL(p).href)])]; }
const started = performance.now();
const consumer = await import(pathToFileURL(process.argv[2]).href);
const importMs = performance.now() - started;
const afterImport = loaded();
const opening = performance.now();
const value = await consumer.consume();
const operationMs = performance.now() - opening;
process.stdout.write(JSON.stringify({ importMs, operationMs, afterImport, afterOperation: loaded(), value }));
`;

interface ProbeResult { importMs: number; operationMs: number; afterImport: string[]; afterOperation: string[]; value: unknown }
interface BundleFootprint { bytes: number; chunks: number; coreModules: number; providerModules: string[] }

function loadedFootprint(meta: Metafile, packageDir: string, loaded: string[]): BundleFootprint {
  const urls = new Set(loaded);
  const inputs = new Set<string>();
  let bytes = 0;
  let chunks = 0;
  for (const [output, details] of Object.entries(meta.outputs)) {
    const absolute = resolve(packageDir, output);
    if (!urls.has(pathToFileURL(absolute).href)) continue;
    bytes += details.bytes;
    chunks++;
    for (const [input, contribution] of Object.entries(details.inputs)) if (contribution.bytesInOutput > 0) inputs.add(input);
  }
  return {
    bytes, chunks,
    coreModules: [...inputs].filter((input) => input.startsWith("dist/")).length,
    providerModules: [...inputs].filter((input) => /(?:^|\/)supabase(?:\/|-store)|@supabase/.test(input)).sort()
  };
}

/** Build and execute a real consumer of compiled package exports in a disposable fixture home. */
export async function measureBoundaryConsumer(repositoryRoot: string, kind: BoundaryConsumer, backend: "sqlite" | "supabase" = "sqlite") {
  const packageDir = join(repositoryRoot, "packages/core");
  const entry = cases[kind];
  if (!statSync(join(packageDir, "dist/index.js"), { throwIfNoEntry: false })) throw new Error(`Build @serai/core in ${repositoryRoot} before measuring compiled consumers.`);
  const directory = mkdtempSync(join(packageDir, ".boundary-measure-"));
  try {
    const outdir = join(directory, "bundle");
    const result = await build({
      absWorkingDir: packageDir,
      stdin: { contents: consumerSource(kind), sourcefile: "consumer.mjs", resolveDir: packageDir, loader: "js" },
      outfile: undefined, outdir, entryNames: "consumer", chunkNames: "chunks/[name]-[hash]",
      bundle: true, splitting: true, format: "esm", platform: "node", target: "node22", minify: true,
      metafile: true, write: true, tsconfigRaw: {}, logLevel: "silent",
      external: ["better-sqlite3", "@cedar-policy/cedar-wasm", "gpt-tokenizer", "js-tiktoken"],
      banner: { js: 'import { createRequire as __serai_createRequire } from "node:module";const require=__serai_createRequire(import.meta.url);' }
    });
    const meta = result.metafile!;
    const loader = join(directory, "trace-loader.mjs");
    const runner = join(directory, "probe.mjs");
    const trace = join(directory, "trace.log");
    const home = join(directory, "home");
    mkdirSync(home);
    writeFileSync(loader, traceLoader);
    writeFileSync(runner, probeRunner);
    writeFileSync(trace, "");
    const fixtureEnv: NodeJS.ProcessEnv = {
      HOME: home, NODE_ENV: "test", TZ: "UTC", SERAI_BOUNDARY_TRACE: trace,
      SERAI_STORE_MODE: backend === "sqlite" ? "sqlite" : undefined,
      SERAI_STORE_PATH: backend === "sqlite" ? join(home, "fixture.sqlite") : undefined,
      SERAI_SQLITE_CREATE_IF_MISSING: "1"
    };
    if (backend === "supabase") {
      fixtureEnv.SUPABASE_URL = "https://runtime-fixture.invalid";
      fixtureEnv.SUPABASE_SERVICE_ROLE_KEY = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
    }
    const child = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", loader, runner, join(outdir, "consumer.js")], {
      encoding: "utf8", timeout: 45_000, maxBuffer: 16 * 1024 * 1024, env: fixtureEnv, cwd: directory
    });
    if (child.error || child.status !== 0) throw new Error(`${kind} built consumer failed (${child.status}): ${child.error?.message ?? ""}\n${child.stderr}\n${child.stdout}`);
    const observed = JSON.parse(child.stdout) as ProbeResult;
    const graph = walkRuntimeImports(join(packageDir, "src", entry.source));
    return {
      consumer: kind, backend, node: process.version,
      source: { eagerModules: graph.modules.length, eagerBytes: graph.modules.reduce((sum, file) => sum + statSync(file).size, 0), external: graph.external, deferredImports: graph.deferred.length },
      bundle: {
        totalBytes: Object.values(meta.outputs).reduce((sum, output) => sum + output.bytes, 0),
        totalChunks: Object.keys(meta.outputs).length,
        afterImport: loadedFootprint(meta, packageDir, observed.afterImport),
        afterOperation: loadedFootprint(meta, packageDir, observed.afterOperation)
      },
      observed: { importMs: observed.importMs, operationMs: observed.operationMs, value: observed.value }
    };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === self) {
  const root = resolve(dirname(self), "../../..");
  const baselineIndex = process.argv.indexOf("--baseline");
  const baseline = baselineIndex >= 0 ? process.argv[baselineIndex + 1] : undefined;
  if (baselineIndex >= 0 && !baseline) throw new Error("--baseline requires a built repository checkout path");
  const results = [];
  if (baseline) for (const consumer of ["root-runtime", "factory-runtime", "root-runs", "root-decisions"] as const) results.push({ revision: "baseline", ...await measureBoundaryConsumer(resolve(baseline), consumer) });
  for (const consumer of ["root-runtime", "factory-runtime", "lazy-runtime", "sqlite", "runs", "decisions"] as const) results.push({ revision: "working", ...await measureBoundaryConsumer(root, consumer) });
  results.push({ revision: "working", ...await measureBoundaryConsumer(root, "lazy-runtime", "supabase") });
  process.stdout.write(JSON.stringify({ schema: "serai-core-boundaries.v1", notes: ["Built from package dist exports, with splitting enabled and declared native/assets external.", "Cold processes use disposable SQLite and hosted fixture clients; network requests fail.", "Bundle bytes/core modules count chunks actually loaded, including shared split chunks.", "Total bundle bytes include all supported backend chunks; timings are observations, not a performance gate.", "The legacy synchronous/root entries intentionally retain their broad compatibility graph."], results }, null, 2) + "\n");
}
