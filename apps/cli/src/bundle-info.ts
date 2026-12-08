import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HERMES_HOST_CAPABILITY_ASSET_MANIFEST,
  type HermesHostCapabilityAsset,
  type HermesHostCapabilityAssetManifest
} from "./hermes-host-capability-assets.js";
import { trustedGitCandidates } from "./bypass-marker.js";
import cliPackageJson from "../package.json" with { type: "json" };

declare const __SERAI_HUB_CLI_BUNDLE_TARGET__: string | undefined;
declare const __SERAI_HUB_CLI_BUNDLE_COMMIT_MARKER__: string | undefined;
declare const __SERAI_HUB_CLI_VERSION_MARKER__: string | undefined;
declare const __SERAI_HUB_CLI_BUNDLE_BUILT_AT_MARKER__: string | undefined;
declare const __SERAI_HUB_CLI_INPUT_SET_SHA256_MARKER__: string | undefined;
declare const __SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64__: string | undefined;
declare const __SERAI_HERMES_PROBE_ASSET_MANIFEST_B64__: string | undefined;

export const HUB_CLI_BUNDLE_FILE = "hub-cli.bundle.mjs";
export const HUB_CLI_BUNDLE_ATTESTATION_FILE = "hub-cli.bundle.attestation.json";
const BUNDLE_ATTESTATION_KIND = "serai-hub-cli-bundle-attestation.v1";
const COMMIT_PREFIX = "SERAI_HUB_CLI_BUNDLE_COMMIT:";
const VERSION_PREFIX = "SERAI_HUB_CLI_VERSION:";
const BUILT_AT_PREFIX = "SERAI_HUB_CLI_BUNDLE_BUILT_AT:";
const INPUT_SET_PREFIX = "SERAI_HUB_CLI_INPUT_SET_SHA256:";
const DYNAMIC_IMPORTS_PREFIX = "SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64:";
const HERMES_ASSETS_PREFIX = "SERAI_HERMES_PROBE_ASSET_MANIFEST_B64:";
const BUNDLE_FRESHNESS_PATHS = [
  "apps/cli/src",
  "apps/cli/scripts/build-hub-cli-bundle.mjs",
  "packages/core/src",
  "packages/bench/src"
];
const REQUIRED_ATTESTED_INPUTS = [
  "apps/cli/scripts/build-hub-cli-bundle.mjs",
  "apps/cli/src/hermes-host-capability-assets.ts",
  "apps/cli/src/hermes-host-capability-probe.py",
  "apps/cli/src/hermes_host_capability_attestation.py"
];
const MAX_ATTESTATION_BYTES = 4 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
const MAX_INPUTS = 20_000;
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_INPUT_BYTES = 512 * 1024 * 1024;

export type HubCliBundleDynamicImportDisposition = {
  source: string;
  disposition: "bundled" | "external+graceful-degrade" | "separate-hook-bundle";
  note: string;
};

export const HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS: HubCliBundleDynamicImportDisposition[] = [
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
    note: "The hook runtime demo fixture URL import stays outside the bundle and has an explicit bundle error."
  },
  {
    source: "apps/cli/src/hub-hook.ts runtimeStoreForCommand()",
    disposition: "separate-hook-bundle",
    note: "hub-hook.ts is owned by dist/hub-hook.bundle.mjs; this CLI bundle does not change that hook launcher path."
  }
];

export type HubCliBundleAttestationStatus =
  | "ok"
  | "missing"
  | "unsafe"
  | "invalid"
  | "bundle-mismatch"
  | "input-mismatch"
  | "concurrent";

export type HubCliBundleInfo = {
  path: string;
  present: boolean;
  runningBundle: boolean;
  embeddedCommit: string | null;
  builtAt: string | null;
  bundleSha256: string | null;
  currentHead: string | null;
  sourceDirty: boolean | null;
  sourceDirtyPaths: string[] | null;
  sourceInputsCurrent: boolean;
  attestationPath: string;
  attestationStatus: HubCliBundleAttestationStatus;
  attestedInputCount: number | null;
  current: boolean;
  stale: boolean;
  warning?: string;
  dynamicImports: HubCliBundleDynamicImportDisposition[];
  hermesProbeAssets: Array<HermesHostCapabilityAsset & {
    status: "ok" | "missing" | "unsafe" | "mismatch";
  }>;
  hermesProbeAssetsCurrent: boolean;
};

type BundleAttestationInput = {
  path: string;
  bytes: number;
  sha256: string;
};

type BundleAttestation = {
  kind: typeof BUNDLE_ATTESTATION_KIND;
  commit: string;
  builtAt: string;
  bundle: {
    name: typeof HUB_CLI_BUNDLE_FILE;
    bytes: number;
    sha256: string;
  };
  inputs: BundleAttestationInput[];
  inputSetSha256: string;
};

type StableRead =
  | { ok: true; data: Buffer; identity: Stats }
  | { ok: false; status: "missing" | "unsafe" | "too-large" | "concurrent" };

function compileString(
  value: "target" | "commit" | "version" | "builtAt" | "inputSet" | "dynamicImports" | "hermesAssets"
): string | undefined {
  switch (value) {
    case "target":
      return typeof __SERAI_HUB_CLI_BUNDLE_TARGET__ === "string" ? __SERAI_HUB_CLI_BUNDLE_TARGET__ : undefined;
    case "commit":
      return typeof __SERAI_HUB_CLI_BUNDLE_COMMIT_MARKER__ === "string" ? __SERAI_HUB_CLI_BUNDLE_COMMIT_MARKER__ : undefined;
    case "version":
      return typeof __SERAI_HUB_CLI_VERSION_MARKER__ === "string" ? __SERAI_HUB_CLI_VERSION_MARKER__ : undefined;
    case "builtAt":
      return typeof __SERAI_HUB_CLI_BUNDLE_BUILT_AT_MARKER__ === "string" ? __SERAI_HUB_CLI_BUNDLE_BUILT_AT_MARKER__ : undefined;
    case "inputSet":
      return typeof __SERAI_HUB_CLI_INPUT_SET_SHA256_MARKER__ === "string" ? __SERAI_HUB_CLI_INPUT_SET_SHA256_MARKER__ : undefined;
    case "dynamicImports":
      return typeof __SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64__ === "string" ? __SERAI_HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS_B64__ : undefined;
    case "hermesAssets":
      return typeof __SERAI_HERMES_PROBE_ASSET_MANIFEST_B64__ === "string" ? __SERAI_HERMES_PROBE_ASSET_MANIFEST_B64__ : undefined;
  }
}

export function runningFromHubCliBundle(): boolean {
  return compileString("target") === HUB_CLI_BUNDLE_FILE;
}

export function hubCliPackageVersion(
  marker: string | undefined = compileString("version"),
  fallback = cliPackageJson.version
): string {
  return (marker ? parseMarker(marker, VERSION_PREFIX) : null) ?? fallback;
}

export type HubCliLaunch = "bundle" | "dist" | "source";

export function hubCliLaunchMode(moduleUrl = import.meta.url): HubCliLaunch {
  if (runningFromHubCliBundle()) return "bundle";
  const normalized = fileURLToPath(moduleUrl).replace(/\\/g, "/");
  return normalized.includes("/dist/") && normalized.endsWith(".js") ? "dist" : "source";
}

export function hubCliOclifTarget(defaultTarget = "index.js"): string {
  return compileString("target") ?? defaultTarget;
}

export function hubCliBundleExternalRuntimeError(feature: string, target: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `${feature} requires the workspace runtime when running from ${HUB_CLI_BUNDLE_FILE}; ${target} was not available. Cause: ${message}`
  );
}

function cliRootFromHere(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs;
}

function stableRegularFile(path: string, maxBytes: number): StableRead {
  let before: Stats;
  try {
    before = lstatSync(path);
  } catch {
    return { ok: false, status: "missing" };
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    return { ok: false, status: "unsafe" };
  }
  if (before.size < 0 || before.size > maxBytes) {
    return { ok: false, status: "too-large" };
  }

  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || !sameIdentity(before, opened)) {
      return { ok: false, status: "concurrent" };
    }
    const data = readFileSync(descriptor);
    const afterRead = fstatSync(descriptor);
    const afterPath = lstatSync(path);
    if (
      data.length !== opened.size ||
      !sameIdentity(opened, afterRead) ||
      !sameIdentity(opened, afterPath)
    ) {
      return { ok: false, status: "concurrent" };
    }
    return { ok: true, data, identity: opened };
  } catch {
    return { ok: false, status: "unsafe" };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function pathStillIdentifies(path: string, identity: Stats): boolean {
  try {
    return sameIdentity(identity, lstatSync(path));
  } catch {
    return false;
  }
}

function trustedGitExecutable(): string | null {
  for (const candidate of trustedGitCandidates()) {
    try {
      const metadata = lstatSync(candidate);
      if (metadata.isFile() && !metadata.isSymbolicLink()) return candidate;
    } catch {
      // Try the next system path. PATH is intentionally never consulted.
    }
  }
  return null;
}

function currentGitHead(repoRoot: string): string | null {
  const git = trustedGitExecutable();
  if (!git) return null;
  const result = spawnSync(git, ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (result.status !== 0) return null;
  const head = result.stdout.trim();
  return /^[0-9a-f]{40}$/.test(head) ? head : null;
}

function currentGitBundleSourceStatus(repoRoot: string): { dirty: boolean; paths: string[] } | null {
  const git = trustedGitExecutable();
  if (!git) return null;
  const result = spawnSync(git, ["status", "--porcelain=v1", "--", ...BUNDLE_FRESHNESS_PATHS], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  if (result.status !== 0) return null;
  const paths = result.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  return { dirty: paths.length > 0, paths };
}

function parseMarker(text: string, prefix: string): string | null {
  let index = text.indexOf(prefix);
  while (index >= 0) {
    const start = index + prefix.length;
    const rest = text.slice(start);
    const match = rest.match(/^[A-Za-z0-9:._+/=-]+/);
    if (match) return match[0];
    index = text.indexOf(prefix, start);
  }
  return null;
}

function parseDynamicImports(marker: string | null): HubCliBundleDynamicImportDisposition[] {
  if (!marker) return HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS;
  try {
    const parsed = JSON.parse(Buffer.from(marker, "base64").toString("utf8")) as unknown;
    if (!Array.isArray(parsed)) return HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS;
    return parsed.filter((item): item is HubCliBundleDynamicImportDisposition => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const record = item as Record<string, unknown>;
      return typeof record.source === "string" &&
        (record.disposition === "bundled" || record.disposition === "external+graceful-degrade" || record.disposition === "separate-hook-bundle") &&
        typeof record.note === "string";
    });
  } catch {
    return HUB_CLI_DYNAMIC_IMPORT_DISPOSITIONS;
  }
}

function parseHermesAssetManifest(marker: string | null): HermesHostCapabilityAssetManifest | null {
  if (!marker) return null;
  try {
    const parsed = JSON.parse(Buffer.from(marker, "base64").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.kind !== "hermes-host-capability-assets.v1" || !Array.isArray(record.assets)) return null;
    const assets = record.assets.filter((item): item is HermesHostCapabilityAsset => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const asset = item as Record<string, unknown>;
      return typeof asset.name === "string" &&
        typeof asset.sha256 === "string" &&
        typeof asset.bytes === "number";
    });
    if (assets.length !== record.assets.length) return null;
    const manifest: HermesHostCapabilityAssetManifest = {
      kind: "hermes-host-capability-assets.v1",
      assets
    };
    return JSON.stringify(manifest) === JSON.stringify(HERMES_HOST_CAPABILITY_ASSET_MANIFEST)
      ? manifest
      : null;
  } catch {
    return null;
  }
}

function markersFromText(text: string): {
  embeddedCommit: string | null;
  builtAt: string | null;
  inputSetSha256: string | null;
  dynamicImports: HubCliBundleDynamicImportDisposition[];
  hermesProbeAssetManifest: HermesHostCapabilityAssetManifest | null;
} {
  return {
    embeddedCommit: parseMarker(text, COMMIT_PREFIX),
    builtAt: parseMarker(text, BUILT_AT_PREFIX),
    inputSetSha256: parseMarker(text, INPUT_SET_PREFIX),
    dynamicImports: parseDynamicImports(parseMarker(text, DYNAMIC_IMPORTS_PREFIX)),
    hermesProbeAssetManifest: parseHermesAssetManifest(parseMarker(text, HERMES_ASSETS_PREFIX))
  };
}

function validRelativeInputPath(path: string): boolean {
  if (!path || path.length > 1024 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return false;
  }
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function exactKeys(record: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(record).sort().join("\0") === [...expected].sort().join("\0");
}

function parseBundleAttestation(
  data: Buffer,
  embeddedInputSetSha256: string | null
): BundleAttestation | null {
  try {
    const parsed = JSON.parse(data.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (!exactKeys(record, ["kind", "commit", "builtAt", "bundle", "inputs", "inputSetSha256"])) return null;
    if (
      record.kind !== BUNDLE_ATTESTATION_KIND ||
      !(typeof record.commit === "string" && (record.commit === "unknown" || /^[0-9a-f]{40}$/.test(record.commit))) ||
      typeof record.builtAt !== "string" ||
      record.builtAt.length > 128 ||
      Number.isNaN(Date.parse(record.builtAt)) ||
      !record.bundle ||
      typeof record.bundle !== "object" ||
      Array.isArray(record.bundle) ||
      !Array.isArray(record.inputs) ||
      record.inputs.length === 0 ||
      record.inputs.length > MAX_INPUTS ||
      typeof record.inputSetSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(record.inputSetSha256)
    ) {
      return null;
    }
    const bundle = record.bundle as Record<string, unknown>;
    if (
      !exactKeys(bundle, ["name", "bytes", "sha256"]) ||
      bundle.name !== HUB_CLI_BUNDLE_FILE ||
      !Number.isSafeInteger(bundle.bytes) ||
      (bundle.bytes as number) <= 0 ||
      (bundle.bytes as number) > MAX_BUNDLE_BYTES ||
      typeof bundle.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(bundle.sha256)
    ) {
      return null;
    }

    let previous = "";
    let totalBytes = 0;
    const inputs: BundleAttestationInput[] = [];
    for (const item of record.inputs) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const input = item as Record<string, unknown>;
      if (
        !exactKeys(input, ["path", "bytes", "sha256"]) ||
        typeof input.path !== "string" ||
        !validRelativeInputPath(input.path) ||
        input.path <= previous ||
        !Number.isSafeInteger(input.bytes) ||
        (input.bytes as number) < 0 ||
        (input.bytes as number) > MAX_INPUT_BYTES ||
        typeof input.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(input.sha256)
      ) {
        return null;
      }
      previous = input.path;
      totalBytes += input.bytes as number;
      if (totalBytes > MAX_TOTAL_INPUT_BYTES) return null;
      inputs.push({
        path: input.path,
        bytes: input.bytes as number,
        sha256: input.sha256
      });
    }
    if (!REQUIRED_ATTESTED_INPUTS.every((path) => inputs.some((input) => input.path === path))) {
      return null;
    }
    const inputSetSha256 = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
    if (
      inputSetSha256 !== record.inputSetSha256 ||
      embeddedInputSetSha256 !== record.inputSetSha256
    ) {
      return null;
    }
    return {
      kind: BUNDLE_ATTESTATION_KIND,
      commit: record.commit,
      builtAt: record.builtAt,
      bundle: {
        name: HUB_CLI_BUNDLE_FILE,
        bytes: bundle.bytes as number,
        sha256: bundle.sha256
      },
      inputs,
      inputSetSha256
    };
  } catch {
    return null;
  }
}

function inspectHermesProbeAssets(
  bundlePath: string,
  manifest: HermesHostCapabilityAssetManifest | null
): HubCliBundleInfo["hermesProbeAssets"] {
  if (!manifest) return [];
  const root = dirname(bundlePath);
  return manifest.assets.map((asset) => {
    const result = stableRegularFile(join(root, asset.name), MAX_INPUT_BYTES);
    if (!result.ok) {
      return {
        ...asset,
        status: result.status === "missing" ? "missing" as const : "unsafe" as const
      };
    }
    if (result.data.length !== asset.bytes) {
      return { ...asset, status: "mismatch" as const };
    }
    const digest = createHash("sha256").update(result.data).digest("hex");
    return {
      ...asset,
      status: digest === asset.sha256 ? "ok" as const : "mismatch" as const
    };
  });
}

function inspectAttestation(
  repoRoot: string,
  bundlePath: string,
  bundleRead: StableRead,
  bundleMarkers: ReturnType<typeof markersFromText>
): {
  status: HubCliBundleAttestationStatus;
  sourceInputsCurrent: boolean;
  changedInputPaths: string[];
  inputCount: number | null;
} {
  const attestationPath = join(dirname(bundlePath), HUB_CLI_BUNDLE_ATTESTATION_FILE);
  const attestationRead = stableRegularFile(attestationPath, MAX_ATTESTATION_BYTES);
  if (!attestationRead.ok) {
    const status = attestationRead.status === "missing"
      ? "missing"
      : attestationRead.status === "concurrent"
        ? "concurrent"
        : "unsafe";
    return { status, sourceInputsCurrent: false, changedInputPaths: [], inputCount: null };
  }
  if (!bundleRead.ok) {
    const status = bundleRead.status === "concurrent" ? "concurrent" : "unsafe";
    return { status, sourceInputsCurrent: false, changedInputPaths: [], inputCount: null };
  }

  const attestation = parseBundleAttestation(attestationRead.data, bundleMarkers.inputSetSha256);
  if (!attestation) {
    return { status: "invalid", sourceInputsCurrent: false, changedInputPaths: [], inputCount: null };
  }
  const bundleDigest = createHash("sha256").update(bundleRead.data).digest("hex");
  if (
    bundleRead.data.length !== attestation.bundle.bytes ||
    bundleDigest !== attestation.bundle.sha256
  ) {
    return {
      status: "bundle-mismatch",
      sourceInputsCurrent: false,
      changedInputPaths: [],
      inputCount: attestation.inputs.length
    };
  }

  const changedInputPaths: string[] = [];
  for (const input of attestation.inputs) {
    const inputRead = stableRegularFile(
      join(repoRoot, ...input.path.split("/")),
      Math.min(input.bytes, MAX_INPUT_BYTES)
    );
    if (
      !inputRead.ok ||
      inputRead.data.length !== input.bytes ||
      createHash("sha256").update(inputRead.data).digest("hex") !== input.sha256
    ) {
      changedInputPaths.push(input.path);
    }
  }
  if (
    !pathStillIdentifies(attestationPath, attestationRead.identity) ||
    !pathStillIdentifies(bundlePath, bundleRead.identity)
  ) {
    return {
      status: "concurrent",
      sourceInputsCurrent: false,
      changedInputPaths,
      inputCount: attestation.inputs.length
    };
  }
  if (changedInputPaths.length > 0) {
    return {
      status: "input-mismatch",
      sourceInputsCurrent: false,
      changedInputPaths,
      inputCount: attestation.inputs.length
    };
  }
  return {
    status: "ok",
    sourceInputsCurrent: true,
    changedInputPaths: [],
    inputCount: attestation.inputs.length
  };
}

function freshnessWarning(input: {
  attestationStatus: HubCliBundleAttestationStatus;
  changedInputPaths: string[];
  hermesProbeAssets: HubCliBundleInfo["hermesProbeAssets"];
  hermesProbeManifestPresent: boolean;
}): string | undefined {
  const messages: string[] = [];
  switch (input.attestationStatus) {
    case "ok":
      break;
    case "missing":
      messages.push("hub CLI bundle attestation is missing");
      break;
    case "unsafe":
      messages.push("hub CLI bundle or attestation is unsafe");
      break;
    case "invalid":
      messages.push("hub CLI bundle attestation is invalid or its exact input set does not match the bundle");
      break;
    case "bundle-mismatch":
      messages.push("hub CLI bundle digest does not match its attestation");
      break;
    case "input-mismatch": {
      const shown = input.changedInputPaths.slice(0, 5).join(", ");
      const suffix = input.changedInputPaths.length > 5
        ? `, +${input.changedInputPaths.length - 5} more`
        : "";
      messages.push(`hub CLI attested inputs are missing, unsafe, or changed: ${shown}${suffix}`);
      break;
    }
    case "concurrent":
      messages.push("hub CLI bundle publication changed during inspection");
      break;
  }
  if (!input.hermesProbeManifestPresent) {
    messages.push("hub CLI bundle is missing its Hermes analyzer asset manifest");
  } else {
    const staleAssets = input.hermesProbeAssets.filter((asset) => asset.status !== "ok");
    if (staleAssets.length > 0) {
      messages.push(
        `hub CLI Hermes analyzer assets are missing or stale: ${staleAssets
          .map((asset) => `${asset.name} (${asset.status})`)
          .join(", ")}`
      );
    }
  }
  return messages.length > 0 ? messages.join("; ") : undefined;
}

export function inspectHubCliBundle(
  repoRoot: string,
  artifactCliRoot = cliRootFromHere(),
  options: { provenanceOnly?: boolean } = {}
): HubCliBundleInfo {
  const path = join(artifactCliRoot, "dist", HUB_CLI_BUNDLE_FILE);
  const attestationPath = join(artifactCliRoot, "dist", HUB_CLI_BUNDLE_ATTESTATION_FILE);
  const bundleRead = stableRegularFile(path, MAX_BUNDLE_BYTES);
  const present = bundleRead.ok || bundleRead.status !== "missing";
  const embeddedText = [
    compileString("commit"),
    compileString("builtAt"),
    compileString("inputSet"),
    compileString("dynamicImports"),
    compileString("hermesAssets")
  ].filter(Boolean).join("\n");
  const embedded = markersFromText(embeddedText);
  const artifact = bundleRead.ok ? markersFromText(bundleRead.data.toString("utf8")) : undefined;
  const embeddedCommit = artifact?.embeddedCommit ?? embedded.embeddedCommit;
  const builtAt = artifact?.builtAt ?? embedded.builtAt;
  const attestationRead = stableRegularFile(attestationPath, MAX_ATTESTATION_BYTES);
  const publishedAttestation = attestationRead.ok
    ? parseBundleAttestation(attestationRead.data, (artifact ?? embedded).inputSetSha256)
    : null;
  const bundleSha256 = publishedAttestation?.bundle.sha256 ?? null;
  const currentHead = options.provenanceOnly ? null : currentGitHead(repoRoot);
  const sourceStatus = !options.provenanceOnly && currentHead ? currentGitBundleSourceStatus(repoRoot) : null;
  const sourceDirty = sourceStatus?.dirty ?? null;
  const sourceDirtyPaths = sourceStatus?.paths ?? null;
  const hermesProbeAssetManifest = artifact?.hermesProbeAssetManifest ?? embedded.hermesProbeAssetManifest;
  const hermesProbeAssets = bundleRead.ok && !options.provenanceOnly
    ? inspectHermesProbeAssets(path, hermesProbeAssetManifest)
    : [];
  const hermesProbeAssetsCurrent = bundleRead.ok &&
    hermesProbeAssetManifest !== null &&
    hermesProbeAssets.length === hermesProbeAssetManifest.assets.length &&
    hermesProbeAssets.every((asset) => asset.status === "ok");
  const attestation = options.provenanceOnly
    ? { status: "missing" as const, sourceInputsCurrent: false, changedInputPaths: [], inputCount: null }
    : inspectAttestation(repoRoot, path, bundleRead, artifact ?? embedded);
  const current = attestation.sourceInputsCurrent && hermesProbeAssetsCurrent;
  const stale = !current;
  const warning = freshnessWarning({
    attestationStatus: attestation.status,
    changedInputPaths: attestation.changedInputPaths,
    hermesProbeAssets,
    hermesProbeManifestPresent: hermesProbeAssetManifest !== null
  });
  return {
    path,
    present,
    runningBundle: runningFromHubCliBundle(),
    embeddedCommit,
    builtAt,
    bundleSha256,
    currentHead,
    sourceDirty,
    sourceDirtyPaths,
    sourceInputsCurrent: attestation.sourceInputsCurrent,
    attestationPath,
    attestationStatus: attestation.status,
    attestedInputCount: attestation.inputCount,
    current,
    stale,
    ...(warning ? { warning } : {}),
    dynamicImports: artifact?.dynamicImports ?? embedded.dynamicImports,
    hermesProbeAssets,
    hermesProbeAssetsCurrent
  };
}
