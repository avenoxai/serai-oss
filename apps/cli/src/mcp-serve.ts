import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { McpLaunchBuildContract } from "@serai/core";
export type { McpLaunchBuildContract } from "@serai/core";
import { applyScopedLocalStore, findGitRoot, resolveRepoBinding } from "./agent-config.js";
import {
  hubCliBundleExternalRuntimeError,
  runningFromHubCliBundle,
  type HubCliBundleInfo
} from "./bundle-info.js";

/**
 * Walk up from the CLI entry to the workspace root (marked by pnpm-workspace.yaml).
 * A globally installed `hub` has no workspace root and returns undefined.
 */
export function findWorkspaceRoot(entry: string | undefined): string | undefined {
  if (!entry) return undefined;
  let dir = dirname(isAbsolute(entry) ? entry : resolve(entry));
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/**
 * Replicate the retired registration's `--env-file-if-exists=../../.env`
 * contract for checkout installs. The old MCP entry (`pnpm --filter
 * @serai/mcp-server dev`) hydrated SERAI-prefixed/Supabase env from the repo root
 * .env via the dev script; `hub mcp serve` must do the same or every
 * dogfood machine's MCP server silently loses its backend on the next
 * self-heal. Walk up from the CLI entry to the workspace root (marked by
 * pnpm-workspace.yaml) and load its env file without overriding anything the
 * client already set — Node's own --env-file semantics. A globally
 * installed `hub` finds no workspace root and loads nothing.
 *
 * Returns the path of the applied .env, or undefined when none was found.
 */
export function loadWorkspaceEnv(entry: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = findWorkspaceRoot(entry);
  if (!root) return undefined;
  const envPath = join(root, ".env");
  if (!existsSync(envPath)) return undefined;
  applyEnvFile(envPath, env);
  return envPath;
}

function applyEnvFile(path: string, env: NodeJS.ProcessEnv): void {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match || !match[1]) continue;
    const key = match[1];
    if (env[key] !== undefined) continue;
    let value = match[2] ?? "";
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
}

function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, item.name);
    if (item.isDirectory()) newest = Math.max(newest, newestMtimeMs(abs));
    else if (item.isFile()) newest = Math.max(newest, statSync(abs).mtimeMs);
  }
  return newest;
}

/**
 * How long a dist and a source file that share one stamp stay untrusted; the same window as the
 * dev hook launcher's `BUILD_TIE_SETTLE_MS`. It outlasts the coarsest timestamp tick a
 * filesystem records (FAT: two seconds).
 */
export const MCP_DIST_TIE_SETTLE_MS = 3_000;

/**
 * Dist is trusted when it is strictly newer than every source file. Equal stamps cannot say
 * whether the edit or the build came last (one timestamp tick, a filesystem with whole-second
 * stamps, a tool that copied or flattened the times), so a tie is decided by its age: while the
 * shared stamp is younger than {@link MCP_DIST_TIE_SETTLE_MS}, or lies in the future, another
 * write can still land on it and dist reads stale; once it is older the pair is settled and
 * dist is trusted, because from then on any new edit carries a strictly newer stamp. A settled
 * tie is not held stale forever: that would launch from source and warn on every start until
 * the next build, on any filesystem or checkout whose stamps are coarse or flattened. Nothing
 * rebuilds on this verdict, so it cannot loop. A source tree with no stamped file has nothing
 * that could be newer than dist.
 */
function mcpDistIsStale(distNewestMs: number, srcNewestMs: number, nowMs: number): boolean {
  if (!(srcNewestMs > 0)) return false;
  if (distNewestMs > srcNewestMs) return false;
  if (distNewestMs !== srcNewestMs) return true;
  return nowMs - distNewestMs < MCP_DIST_TIE_SETTLE_MS;
}

/**
 * `hub mcp serve` imports the package entry unless checkout source is newer than dist, or
 * shares its stamp inside the settle window. Warn on stderr when the source fallback will be
 * used — stdout is the MCP protocol channel. A globally installed `hub` has no src tree and
 * skips the check.
 */
export function warnIfMcpServerDistStale(
  root: string | undefined,
  warn: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
  nowMs: number = Date.now()
): boolean {
  if (!root) return false;
  const srcDir = join(root, "apps", "mcp-server", "src");
  if (!existsSync(srcDir)) return false;
  const distDir = join(root, "apps", "mcp-server", "dist");
  const distMtime = existsSync(distDir) ? newestMtimeMs(distDir) : 0;
  const srcMtime = newestMtimeMs(srcDir);
  if (!mcpDistIsStale(distMtime, srcMtime, nowMs)) return false;
  warn(
    distMtime === 0
      ? "[hub mcp serve] @serai/mcp-server has no dist build; using TypeScript source via tsx. Run `pnpm --filter @serai/mcp-server build` to refresh dist."
      : distMtime === srcMtime
        ? "[hub mcp serve] @serai/mcp-server dist carries the same timestamp as src, so it cannot be shown to be newer; using TypeScript source via tsx. Run `pnpm --filter @serai/mcp-server build` to refresh dist."
      : "[hub mcp serve] @serai/mcp-server dist is older than src; using TypeScript source via tsx instead of stale compiled code. Run `pnpm --filter @serai/mcp-server build` to refresh dist."
  );
  return true;
}

function mcpServerDistEntry(root: string): string {
  return join(root, "apps", "mcp-server", "dist", "index.js");
}

function mcpServerSourceEntry(root: string): string {
  return join(root, "apps", "mcp-server", "src", "index.ts");
}

export type McpServerLaunchPlan =
  | { mode: "package"; specifier: "@serai/mcp-server" }
  | { mode: "source-tsx"; specifier: string };

interface McpLaunchSourceState {
  distNewestAt: string | null;
  srcNewestAt: string | null;
  distStale: boolean;
}

const launchSourceState = new WeakMap<McpServerLaunchPlan, McpLaunchSourceState>();

function isoFromMtimeMs(value: number): string | null {
  return value > 0 && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function inspectMcpLaunchSourceState(root: string | undefined, nowMs: number): McpLaunchSourceState {
  if (!root) return { distNewestAt: null, srcNewestAt: null, distStale: false };
  const srcDir = join(root, "apps", "mcp-server", "src");
  if (!existsSync(srcDir)) return { distNewestAt: null, srcNewestAt: null, distStale: false };
  const distDir = join(root, "apps", "mcp-server", "dist");
  const srcNewestMs = newestMtimeMs(srcDir);
  const distNewestMs = existsSync(distDir) ? newestMtimeMs(distDir) : 0;
  return {
    distNewestAt: isoFromMtimeMs(distNewestMs),
    srcNewestAt: isoFromMtimeMs(srcNewestMs),
    distStale: mcpDistIsStale(distNewestMs, srcNewestMs, nowMs)
  };
}

export function mcpServerLaunchPlan(root: string | undefined, nowMs: number = Date.now()): McpServerLaunchPlan {
  const state = inspectMcpLaunchSourceState(root, nowMs);
  let plan: McpServerLaunchPlan;
  if (root && existsSync(mcpServerSourceEntry(root))) {
    const distFresh =
      existsSync(mcpServerDistEntry(root)) &&
      state.distStale === false;
    if (!distFresh) {
      plan = { mode: "source-tsx", specifier: pathToFileURL(mcpServerSourceEntry(root)).href };
      launchSourceState.set(plan, state);
      return plan;
    }
  }
  plan = { mode: "package", specifier: "@serai/mcp-server" };
  launchSourceState.set(plan, state);
  return plan;
}

export type McpLaunchBundleInfo = Pick<
  HubCliBundleInfo,
  "path" | "embeddedCommit" | "builtAt" | "attestationStatus"
>;

interface McpBundleAttestation {
  kind: "serai-hub-cli-bundle-attestation.v1";
  commit: string;
  builtAt: string;
  bundle: { name: "hub-cli.bundle.mjs"; bytes: number; sha256: string };
}

/** Read the published launch artifact without consulting git or live checkout state. */
export function inspectMcpLaunchBundleInfo(root: string | undefined): McpLaunchBundleInfo {
  const cliRoot = root
    ? join(root, "apps", "cli")
    : dirname(dirname(fileURLToPath(import.meta.url)));
  const path = join(cliRoot, "dist", "hub-cli.bundle.mjs");
  const absent = (): McpLaunchBundleInfo => ({
    path,
    embeddedCommit: null,
    builtAt: null,
    attestationStatus: "missing"
  });
  const attestationPath = join(cliRoot, "dist", "hub-cli.bundle.attestation.json");
  if (!existsSync(path) || !existsSync(attestationPath)) return absent();
  try {
    const bundleStat = lstatSync(path);
    const attestationStat = lstatSync(attestationPath);
    if (!bundleStat.isFile() || bundleStat.isSymbolicLink() || !attestationStat.isFile() || attestationStat.isSymbolicLink()) {
      return { ...absent(), attestationStatus: "unsafe" };
    }
    const bundle = readFileSync(path);
    const parsed = JSON.parse(readFileSync(attestationPath, "utf8")) as Partial<McpBundleAttestation>;
    if (
      parsed.kind !== "serai-hub-cli-bundle-attestation.v1"
      || typeof parsed.commit !== "string"
      || typeof parsed.builtAt !== "string"
      || parsed.bundle?.name !== "hub-cli.bundle.mjs"
      || typeof parsed.bundle.bytes !== "number"
      || typeof parsed.bundle.sha256 !== "string"
    ) return { ...absent(), attestationStatus: "invalid" };
    const sha256 = createHash("sha256").update(bundle).digest("hex");
    if (parsed.bundle.bytes !== bundle.byteLength || parsed.bundle.sha256 !== sha256) {
      return { ...absent(), attestationStatus: "bundle-mismatch" };
    }
    return {
      path,
      embeddedCommit: parsed.commit,
      builtAt: parsed.builtAt,
      attestationStatus: "ok"
    };
  } catch {
    return { ...absent(), attestationStatus: "invalid" };
  }
}

function bundleSha256(bundleInfo: McpLaunchBundleInfo): string | null {
  if (bundleInfo.attestationStatus !== "ok") return null;
  try {
    return createHash("sha256").update(readFileSync(bundleInfo.path)).digest("hex");
  } catch {
    return null;
  }
}

export function buildMcpLaunchBuildContract(
  plan: McpServerLaunchPlan,
  bundleInfo: McpLaunchBundleInfo
): McpLaunchBuildContract {
  const source = launchSourceState.get(plan) ?? {
    distNewestAt: null,
    srcNewestAt: null,
    distStale: plan.mode === "source-tsx"
  };
  return {
    schemaVersion: 1,
    launchMode: plan.mode,
    commit: bundleInfo.embeddedCommit,
    builtAt: bundleInfo.builtAt,
    bundleSha256: bundleSha256(bundleInfo),
    distNewestAt: source.distNewestAt,
    srcNewestAt: source.srcNewestAt,
    distStale: source.distStale,
    launchedAt: new Date().toISOString()
  };
}

export function applyMcpLaunchBuildContract(
  plan: McpServerLaunchPlan,
  bundleInfo: McpLaunchBundleInfo,
  env: NodeJS.ProcessEnv = process.env
): McpLaunchBuildContract {
  const contract = buildMcpLaunchBuildContract(plan, bundleInfo);
  env.SERAI_MCP_BUILD_JSON = JSON.stringify(contract);
  return contract;
}

async function importMcpServer(plan: McpServerLaunchPlan): Promise<void> {
  if (plan.mode === "package") {
    try {
      await import(plan.specifier);
    } catch (error) {
      if (runningFromHubCliBundle()) {
        throw hubCliBundleExternalRuntimeError("hub mcp serve", plan.specifier, error);
      }
      throw error;
    }
    return;
  }
  try {
    const { tsImport } = await import("tsx/esm/api") as {
      tsImport: (specifier: string, options: { parentURL: string }) => Promise<unknown>;
    };
    await tsImport(plan.specifier, { parentURL: import.meta.url });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (runningFromHubCliBundle()) {
      throw hubCliBundleExternalRuntimeError("hub mcp serve from source", plan.specifier, error);
    }
    throw new Error(`Unable to run @serai/mcp-server from source. Run \`pnpm --filter @serai/mcp-server build\` or install workspace dev dependencies. Cause: ${message}`);
  }
}

/**
 * #235 for the MCP server: a harness started from the Dock or Finder launches `hub mcp serve`
 * with no `SERAI_STORE_*` env, exactly like its hooks. Fill the env from the surface's recorded
 * local store, under the hook's rules (`applyScopedLocalStore`): nothing when the process has any
 * backend of its own, nothing unless the repo binding names the recorded workspace.
 *
 * Nothing is guessed. The surface is only the stamp `hub connect` writes into the registration
 * (`SERAI_MCP_SURFACE`); an unstamped launch reads no record. The binding is resolved from the
 * root the server itself pins for its single stdio client (`apps/mcp-server/src/repo-binding.ts`):
 * a stamped `SERAI_REPO_ROOT`, else the git root of the process cwd. A cwd outside git,
 * an unbound or bypassed repository, or a binding without a workspace selects nothing. The
 * repository supplies only that workspace as a match key, never a path, mode or scope.
 */
function applyMcpScopedLocalStore(env: NodeJS.ProcessEnv, homeDir: string, cwd: string): boolean {
  const stampedRoot = env.SERAI_REPO_ROOT?.trim();
  const lookupRoot = stampedRoot ? resolve(cwd, stampedRoot) : findGitRoot(resolve(cwd));
  const binding = lookupRoot ? resolveRepoBinding(lookupRoot, homeDir, { env }) : undefined;
  // Always called, so a store an outer launcher filled for another workspace is withdrawn even
  // when this launch has no surface or no binding of its own.
  return applyScopedLocalStore(
    env,
    homeDir,
    env.SERAI_MCP_SURFACE,
    binding?.state === "bound" ? binding.config?.workspace : undefined
  );
}

/**
 * Run the Serai MCP stdio server in-process. The import has side effects by
 * design: loading @serai/mcp-server registers the bootstrap tool domains and
 * connects the stdio transport. SERAI_MCP_NO_AUTOSTART is cleared first so a
 * leaked test guard can never turn `hub mcp serve` into a silent no-op. The
 * returned promise resolves once the transport is connected; the process then
 * lives exactly as long as the client keeps stdin open.
 */
export interface RunMcpServeDependencies {
  env?: NodeJS.ProcessEnv;
  inspectBundle?: (root: string | undefined) => McpLaunchBundleInfo;
  importServer?: (plan: McpServerLaunchPlan) => Promise<void>;
  homeDir?: string;
  cwd?: string;
}

export async function runMcpServe(
  entry: string | undefined = process.argv[1],
  dependencies: RunMcpServeDependencies = {}
): Promise<void> {
  const env = dependencies.env ?? process.env;
  // The checkout's own .env is loaded first so a backend it names wins over a recorded store.
  loadWorkspaceEnv(entry, env);
  const root = findWorkspaceRoot(entry);
  // One clock reading for the warning and the plan, so they cannot disagree about a tie.
  const freshnessCheckedAtMs = Date.now();
  warnIfMcpServerDistStale(root, undefined, freshnessCheckedAtMs);
  delete env.SERAI_MCP_NO_AUTOSTART;
  applyMcpScopedLocalStore(env, dependencies.homeDir ?? homedir(), dependencies.cwd ?? process.cwd());
  const plan = mcpServerLaunchPlan(root, freshnessCheckedAtMs);
  applyMcpLaunchBuildContract(plan, (dependencies.inspectBundle ?? inspectMcpLaunchBundleInfo)(root), env);
  await (dependencies.importServer ?? importMcpServer)(plan);
}
