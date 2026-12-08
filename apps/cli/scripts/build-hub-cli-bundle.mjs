// Build the prebuilt hub CLI bundle: esbuild-collapse apps/cli/src/index.ts and
// its transitive workspace closure into one minified ESM file at dist/hub-cli.bundle.mjs.
//
// This artifact is intentionally not wired into the default `hub` bin yet. It gives
// operators a working-tree-independent launcher candidate plus a doctor-visible
// freshness signal; rollout is a separate ops decision.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const entry = join(cliRoot, "src", "index.ts");
const outfile = join(cliRoot, "dist", "hub-cli.bundle.mjs");
const launcherOutfile = join(cliRoot, "dist", "hub.mjs");
const attestationOutfile = join(cliRoot, "dist", "hub-cli.bundle.attestation.json");
const hermesAssetManifestSource = join(cliRoot, "src", "hermes-host-capability-assets.ts");
const buildScriptSource = fileURLToPath(import.meta.url);
const requiredHermesAssetNames = new Set([
  "hermes-host-capability-probe.py",
  "hermes_host_capability_attestation.py"
]);
const MAX_ATTESTED_INPUTS = 20_000;
const MAX_ATTESTED_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_ATTESTED_TOTAL_BYTES = 512 * 1024 * 1024;

async function loadHermesAssetManifest() {
  const source = await readFile(hermesAssetManifestSource, "utf8");
  const match = source.match(
    /HERMES_HOST_CAPABILITY_ASSET_MANIFEST_B64\s*=\s*"([A-Za-z0-9+/=]+)"/
  );
  if (!match) throw new Error("Hermes analyzer asset manifest marker is missing");
  const encoded = match[1];
  const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  if (
    parsed?.kind !== "hermes-host-capability-assets.v1" ||
    !Array.isArray(parsed.assets) ||
    parsed.assets.length !== 2
  ) {
    throw new Error("Hermes analyzer asset manifest is malformed");
  }
  const names = new Set();
  for (const asset of parsed.assets) {
    if (
      typeof asset?.name !== "string" ||
      !/^[A-Za-z0-9_-]+\.py$/.test(asset.name) ||
      names.has(asset.name) ||
      typeof asset.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      asset.bytes <= 0 ||
      asset.bytes > 512 * 1024
    ) {
      throw new Error("Hermes analyzer asset manifest contains an invalid entry");
    }
    names.add(asset.name);
  }
  if (
    names.size !== requiredHermesAssetNames.size ||
    ![...requiredHermesAssetNames].every((name) => names.has(name))
  ) {
    throw new Error("Hermes analyzer asset manifest is missing a required sidecar");
  }
  return { encoded, manifest: parsed };
}

const hermesAssetManifest = await loadHermesAssetManifest();
const hermesProbeAssets = await Promise.all(
  hermesAssetManifest.manifest.assets.map(async (asset) => {
    const source = join(cliRoot, "src", asset.name);
    const data = await readFile(source);
    const digest = createHash("sha256").update(data).digest("hex");
    if (data.length !== asset.bytes || digest !== asset.sha256) {
      throw new Error(`Hermes analyzer source does not match its manifest: ${asset.name}`);
    }
    return {
      ...asset,
      source,
      outfile: join(cliRoot, "dist", asset.name),
      data
    };
  })
);

const publicationNonce = `${process.pid}-${randomUUID()}`;

async function publishAtomically(target, data, mode = 0o644) {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${publicationNonce}.tmp`;
  try {
    await writeFile(temporary, data, { flag: "wx", mode });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

const DYNAMIC_IMPORT_DISPOSITIONS = [
  {
    source: "packages/core/src/tool-executors/external-boundaries.ts loadMcpClientSdk()",
    disposition: "bundled",
    note: "The MCP SDK client is split from eager core code but remains included for legacy local-MCP execution."
  },
  {
    source: "apps/cli/src/mcp-client-adapter.ts loadMcpClientSdk()",
    disposition: "bundled",
    note: "The MCP SDK clients are split from CLI startup but remain included for host-adapter MCP sessions."
  },
  {
    source: "apps/cli/src/bench/run.ts loadBenchModule()",
    disposition: "bundled",
    note: "@serai/bench is included in hub-cli.bundle.mjs; the source fallback remains for workspace runtime only."
  },
  {
    source: "apps/cli/src/index.ts loadSkillReflectionHandler()",
    disposition: "external+graceful-degrade",
    note: "URL-based core skill-reflection import is kept outside the bundle and rethrows with bundle-specific guidance."
  },
  {
    source: "apps/cli/src/harness-hook-core.ts mem0 and skill-reflection URL imports",
    disposition: "external+graceful-degrade",
    note: "Hook-only core URL imports keep the hook hot path lazy and rethrow with bundle-specific guidance."
  },
  {
    source: "apps/cli/src/harness-hook-core.ts harness-session-start/sync-skills imports",
    disposition: "external+graceful-degrade",
    note: "SessionStart skill-sync helpers stay lazy and report a bundle-specific missing-runtime message."
  },
  {
    source: "apps/cli/src/mcp-serve.ts importMcpServer()",
    disposition: "external+graceful-degrade",
    note: "@serai/mcp-server and source-tsx serve paths remain runtime imports with explicit bundle errors."
  },
  {
    source: "apps/cli/src/index.ts printHuman()",
    disposition: "bundled",
    note: "The literal relative import of dispatch/print-human is bundled by esbuild."
  },
  {
    source: "apps/cli/src/index.ts hermes-pending handler",
    disposition: "bundled",
    note: "The explicit Hermes recovery command and its skill-loop helper stay lazy in source and are included in hub-cli.bundle.mjs."
  },
  {
    source: "apps/cli/src/index.ts bench handlers and loadCliL2Defaults()",
    disposition: "bundled",
    note: "The bench-candidate, bench-cycle and bench handlers and the @serai/bench barrel load at bench-verb dispatch; all are included in hub-cli.bundle.mjs."
  },
  {
    source: "apps/cli/src/index.ts handler modules (await import at dispatch)",
    disposition: "bundled",
    note: "Every apps/cli/src/handlers/* module loads at its dispatch arm or pre-dispatch branch; esbuild inlines them all into hub-cli.bundle.mjs."
  },
  {
    source: "apps/cli/src/runtime-store-hook.ts loadDemoDataset()",
    disposition: "external+graceful-degrade",
    note: "The hook runtime demo fixture URL import stays outside the CLI bundle and has an explicit bundle error."
  },
  {
    source: "apps/cli/src/hub-hook.ts runtimeStoreForCommand()",
    disposition: "separate-hook-bundle",
    note: "hub-hook.ts is owned by dist/hub-hook.bundle.mjs; this CLI bundle does not change that hook launcher path."
  }
];

function gitHead() {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: workspaceRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : "unknown";
}

const commit = gitHead();
const packageJson = JSON.parse(await readFile(join(cliRoot, "package.json"), "utf8"));
const cliVersion = typeof packageJson.version === "string" ? packageJson.version : "0.0.0";
const builtAt = new Date().toISOString();
const dynamicImportsB64 = Buffer.from(JSON.stringify(DYNAMIC_IMPORT_DISPOSITIONS), "utf8").toString("base64");
const bundleTemporary = `${outfile}.${publicationNonce}.tmp`;
const discoveryTemporary = `${outfile}.${publicationNonce}.discovery.tmp`;

// ESM-on-node interop: provide require/__filename/__dirname for bundled CJS deps
// that still reference them at runtime.
const NODE_ESM_BANNER =
  "import { createRequire as __serai_cr } from 'node:module';" +
  "import { fileURLToPath as __serai_ftu } from 'node:url';" +
  "import { dirname as __serai_dn } from 'node:path';" +
  "const require = __serai_cr(import.meta.url);" +
  "const __filename = __serai_ftu(import.meta.url);" +
  "const __dirname = __serai_dn(__filename);";

function buildOptions(target, inputSetSha256) {
  return {
    entryPoints: [entry],
    outfile: target,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    minify: true,
    sourcemap: false,
    legalComments: "none",
    banner: { js: NODE_ESM_BANNER },
    define: {
      __SERAI_HUB_CLI_BUNDLE_TARGET__: JSON.stringify("hub-cli.bundle.mjs"),
      __SERAI_HUB_CLI_BUNDLE_COMMIT_MARKER__: JSON.stringify(`SERAI_HUB_CLI_BUNDLE_COMMIT:${commit}`),
      __SERAI_HUB_CLI_VERSION_MARKER__: JSON.stringify(`SERAI_HUB_CLI_VERSION:${cliVersion}`),
      __SERAI_HUB_CLI_BUNDLE_BUILT_AT_MARKER__: JSON.stringify(`SERAI_HUB_CLI_BUNDLE_BUILT_AT:${builtAt}`),
      __SERAI_HUB_CLI_INPUT_SET_SHA256_MARKER__: JSON.stringify(
        `SERAI_HUB_CLI_INPUT_SET_SHA256:${inputSetSha256}`
      ),
      __SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64__: JSON.stringify(`SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64:${dynamicImportsB64}`),
      __SERAI_HERMES_PROBE_ASSET_MANIFEST_B64__: JSON.stringify(
        `SERAI_HERMES_PROBE_ASSET_MANIFEST_B64:${hermesAssetManifest.encoded}`
      )
    },
    // cedar-wasm and gpt-tokenizer use runtime resolution that the existing hook
    // bundle already keeps external. The CLI bundle uses the same boundary.
    external: [
      "@cedar-policy/cedar-wasm",
      "@cedar-policy/cedar-wasm/*",
      "better-sqlite3",
      "gpt-tokenizer",
      "gpt-tokenizer/*"
    ],
    logLevel: "warning",
    metafile: true
  };
}

function workspaceRelativePath(path) {
  const candidate = relative(workspaceRoot, path);
  if (
    !candidate ||
    candidate === ".." ||
    candidate.startsWith(`..${sep}`) ||
    candidate.split(sep).includes("..")
  ) {
    throw new Error(`CLI bundle input escapes the workspace: ${path}`);
  }
  return candidate.split(sep).join("/");
}

function absoluteMetafileInputs(result) {
  return Object.keys(result.metafile?.inputs ?? {}).map((input) =>
    resolve(process.cwd(), input.replace(/\\/g, "/"))
  );
}

function exactInputPaths(result) {
  const requiredInputs = [
    buildScriptSource,
    hermesAssetManifestSource,
    ...hermesProbeAssets.map((asset) => asset.source)
  ];
  const paths = [...new Set([...absoluteMetafileInputs(result), ...requiredInputs])]
    .map(workspaceRelativePath)
    .sort();
  if (paths.length === 0 || paths.length > MAX_ATTESTED_INPUTS) {
    throw new Error(`CLI bundle attested input count is outside bounds: ${paths.length}`);
  }
  return paths;
}

async function snapshotInputs(paths) {
  let totalBytes = 0;
  const inputs = [];
  for (const path of paths) {
    const data = await readFile(join(workspaceRoot, ...path.split("/")));
    if (data.length > MAX_ATTESTED_INPUT_BYTES) {
      throw new Error(`CLI bundle input exceeds ${MAX_ATTESTED_INPUT_BYTES} bytes: ${path}`);
    }
    totalBytes += data.length;
    if (totalBytes > MAX_ATTESTED_TOTAL_BYTES) {
      throw new Error(`CLI bundle inputs exceed ${MAX_ATTESTED_TOTAL_BYTES} total bytes`);
    }
    inputs.push({
      path,
      bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex")
    });
  }
  return inputs;
}

function inputSetSha256(inputs) {
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

const launcherSource = launcherSourceText();
let result;
try {
  // The discovery pass yields esbuild's exact transitive input set. The final pass
  // embeds the digest of that set; byte snapshots on both sides of the final build
  // make concurrent source edits fail instead of attesting bytes the bundle did
  // not consume.
  const discovery = await build(buildOptions(discoveryTemporary, "0".repeat(64)));
  const inputPaths = exactInputPaths(discovery);
  const inputs = await snapshotInputs(inputPaths);
  const exactInputSetSha256 = inputSetSha256(inputs);
  result = await build(buildOptions(bundleTemporary, exactInputSetSha256));
  const finalInputPaths = exactInputPaths(result);
  if (JSON.stringify(finalInputPaths) !== JSON.stringify(inputPaths)) {
    throw new Error("CLI bundle input set changed during build");
  }
  const finalInputs = await snapshotInputs(finalInputPaths);
  if (JSON.stringify(finalInputs) !== JSON.stringify(inputs)) {
    throw new Error("CLI bundle input bytes changed during build");
  }

  const requiredSideEffectInputs = [resolve(cliRoot, "src", "mcp-client-adapter.ts")];
  const bundledInputs = absoluteMetafileInputs(result);
  for (const required of requiredSideEffectInputs) {
    if (!bundledInputs.includes(required)) {
      const label = required.startsWith(`${workspaceRoot}/`) ? required.slice(workspaceRoot.length + 1) : required;
      throw new Error(`Required CLI bundle side-effect module was tree-shaken: ${label}`);
    }
  }

  const bundleData = await readFile(bundleTemporary);
  const attestation = {
    kind: "serai-hub-cli-bundle-attestation.v1",
    commit,
    builtAt,
    bundle: {
      name: "hub-cli.bundle.mjs",
      bytes: bundleData.length,
      sha256: createHash("sha256").update(bundleData).digest("hex")
    },
    inputs,
    inputSetSha256: exactInputSetSha256
  };

  // The attestation is the publication commit marker. Publish verified sidecars,
  // the matching bundle, and its launcher first; publish the bounded manifest last.
  // Any interrupted or concurrent publication therefore fails closed against the
  // previous/missing attestation.
  for (const asset of hermesProbeAssets) {
    await publishAtomically(asset.outfile, asset.data);
  }
  await rename(bundleTemporary, outfile);
  await publishAtomically(launcherOutfile, launcherSource, 0o755);
  await chmod(launcherOutfile, 0o755);
  await publishAtomically(attestationOutfile, `${JSON.stringify(attestation)}\n`);
} finally {
  await rm(discoveryTemporary, { force: true });
  await rm(bundleTemporary, { force: true });
}

const bytes = result.metafile
  ? Object.values(result.metafile.outputs).reduce((sum, output) => sum + (output.bytes ?? 0), 0)
  : 0;
// eslint-disable-next-line no-console
console.log(`[build-hub-cli-bundle] wrote ${outfile} (${(bytes / 1024).toFixed(0)} KiB minified, commit ${commit.slice(0, 12)})`);

function launcherSourceText() {
  return `#!/usr/bin/env node
import "../startup-color-env.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

try {
  const nodeModule = await import("node:module");
  if (typeof nodeModule.enableCompileCache === "function") {
    nodeModule.enableCompileCache(join(here, ".compile-cache"));
  }
} catch {
  // Compile cache is a pure optimization; older Node runtimes can run the bundle directly.
}

const targetUrl = new URL("./hub-cli.bundle.mjs", import.meta.url);
process.argv = [process.argv[0], fileURLToPath(targetUrl), ...process.argv.slice(2)];
await import(targetUrl.href);
`;
}
// eslint-disable-next-line no-console
console.log(`[build-hub-cli-bundle] wrote ${launcherOutfile}`);
