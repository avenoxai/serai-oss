#!/usr/bin/env node
import "../startup-color-env.mjs";
// Dev-mode hub launcher. `hub connect` bakes `node <this file> <args>` into hook
// commands when the CLI runs from TypeScript source (install shape 2 in
// hub-invocation.ts) instead of baking `tsx src/index.ts` directly.
//
// Why: hooks fire on every governed tool call, and node-on-dist is ~0.2s faster
// per call than the tsx transform. But a dist that silently goes stale after a
// src edit is worse than any latency win — dev machines edit src constantly. So
// the launcher stats the CLI src tree plus the core source tree on every invocation
// and takes the fast in-process dist path only when dist is STRICTLY newer than that
// source frontier; otherwise it falls back to tsx + src, which always serves current
// code. Equal stamps are the one case the comparison cannot order — see `buildIsFresh`.
// Nothing here rebuilds, so no verdict can loop. The hook bundle inlines @serai/core, so
// core source edits are part of the bundle freshness contract.
import * as bypassFs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep, win32 as win32Path } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(cliRoot, "..", "..");
const distEntry = join(cliRoot, "dist", "index.js");
const srcDir = join(cliRoot, "src");
const coreSrcDir = join(repoRoot, "packages", "core", "src");
const BUFFERED_HARNESS_STDIN_ENV = "SERAI_INTERNAL_HARNESS_STDIN_BASE64";
const BYPASS_REJECTION_REPORTED_ENV = "SERAI_BYPASS_REJECTION_REPORTED";
const UNBOUND_REPO_SESSION_START_OFFER = "This directory isn't connected to Serai. Run `hub connect` to govern it (receipts, memory, approvals), or `hub connect --never` to keep Serai silent here.";

// Hooks fire in whatever environment the harness gives them, which usually lacks the
// repo .env (Supabase runtime vars, SERAI_STORE_PATH). Without those the store silently
// falls back to in-memory and every scoped call dies with "Unknown workspace". Load the
// repo .env non-clobbering: anything already exported by the caller always wins.
export function applyEnvFile(path, env = process.env) {
  let content;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return false; // missing .env is fine — the caller's environment must then carry the vars
  }
  for (const [key, value] of Object.entries(parseEnv(content))) {
    if (env[key] === undefined) env[key] = value;
  }
  return true;
}

function newestSourceMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(path));
    else if (entry.name.endsWith(".ts")) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

// How long a build and a source file that share one stamp stay untrusted. It has to outlast
// the coarsest timestamp tick a filesystem records (FAT: two seconds), because only once that
// tick is over is it certain that any LATER edit carries a newer stamp.
export const BUILD_TIE_SETTLE_MS = 3_000;

/**
 * Whether a build stamped `buildMtimeMs` may run in place of sources whose newest stamp is
 * `newestSrcMs`. Strictly newer is fresh, older is stale. Equal stamps cannot say whether the
 * edit or the build came last (one timestamp tick, a filesystem with whole-second stamps, a
 * tool that copied or flattened the times), so a tie is decided by its age:
 *
 * - while the shared stamp is younger than {@link BUILD_TIE_SETTLE_MS} — or lies in the
 *   future — another write can still land on it, and the build reads STALE;
 * - once it is older, the pair is settled and reads fresh. From then on every new edit gets a
 *   strictly newer stamp and is caught by the plain comparison.
 *
 * A settled tie is trusted on purpose. Reading it as stale forever would send every hook fire
 * down the tsx source path — silently, until someone rebuilds — on any filesystem that stamps
 * in whole seconds and in any checkout whose times an archive or image tool flattened. What
 * remains undetectable is an edit made after the build but inside the same tick, once the
 * window has passed; no comparison of stamps can see that one.
 *
 * The clock is read only on a tie, so the usual verdict costs one comparison.
 */
export function buildIsFresh(buildMtimeMs, newestSrcMs, now = Date.now) {
  if (buildMtimeMs > newestSrcMs) return true;
  if (buildMtimeMs !== newestSrcMs) return false; // older, or a stamp that is not a number
  return now() - buildMtimeMs >= BUILD_TIE_SETTLE_MS;
}

export async function enableCompileCacheBestEffort(cacheDir, loadNodeModule = () => import("node:module")) {
  try {
    const nodeModule = await loadNodeModule();
    if (typeof nodeModule.enableCompileCache === "function") {
      nodeModule.enableCompileCache(cacheDir);
    }
  } catch {
    // Compile caching is an optional optimization. Unsupported runtimes and
    // unwritable cache directories must never prevent CLI dispatch.
  }
}

const OWNER_BYPASS_REPORTED_ENV = "SERAI_OWNER_BYPASS_REJECTION_REPORTED";
// Mirrors trustedGitCandidates, bypassGitInvocation and assertBypassGrantSupported in
// apps/cli/src/bypass-marker.ts: fixed administrator-owned locations only, never PATH or any
// other environment variable; POSIX keeps its literal executable and environment.
const WIN32_TRUSTED_GIT_CANDIDATES = Object.freeze([
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
  "C:\\Program Files (x86)\\Git\\bin\\git.exe"
]);
const BYPASS_GRANT_UNSUPPORTED_ON_WINDOWS = "Bypass grants are not supported on Windows yet: the consent registry cannot be permission-verified; tracking issue #259.";
function isRegularExecutableCandidate(candidate) {
  try {
    const metadata = bypassFs.lstatSync(candidate);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch {
    return false;
  }
}
function bypassGitInvocation(bound, platform = process.platform, isTrusted = isRegularExecutableCandidate) {
  if (platform !== "win32") {
    return { executable: "/usr/bin/git", env: { PATH: "/usr/bin:/bin", HOME: bound, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } };
  }
  const executable = WIN32_TRUSTED_GIT_CANDIDATES.find(isTrusted);
  if (!executable) throw new Error("Cannot resolve repository remote identity.");
  return { executable, env: { PATH: win32Path.dirname(executable), HOME: bound, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" } };
}
function canonicalBypassIdentity(startDir, boundary, platform = process.platform) {
  const bound = bypassFs.realpathSync(boundary);
  let root = bypassFs.realpathSync(startDir);
  if (!isWithinBoundary(root, bound)) throw new Error("Bypass path is outside HOME.");
  let cursor = root;
  let markerRoot;
  let gitDir;
  for (; ; ) {
    if (!markerRoot && bypassFs.existsSync(join(cursor, ".serai-bypass"))) markerRoot = cursor;
    const git = join(cursor, ".git");
    if (bypassFs.existsSync(git)) {
      root = cursor;
      gitDir = bypassFs.statSync(git).isDirectory() ? git : resolve(cursor, bypassFs.readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim());
      break;
    }
    if (cursor === bound) {
      root = markerRoot ?? root;
      break;
    }
    cursor = dirname(cursor);
  }
  let remote = "";
  if (gitDir) {
    const originalGitDir = gitDir;
    const common = join(gitDir, "commondir");
    if (bypassFs.existsSync(common)) gitDir = resolve(gitDir, bypassFs.readFileSync(common, "utf8").trim());
    const git = bypassGitInvocation(bound, platform);
    const queryConfig = (file, args) => {
      try {
        return execFileSync(git.executable, ["--git-dir", originalGitDir, "config", "--file", file, "--includes", ...args], {
          encoding: "utf8",
          timeout: 2e3,
          maxBuffer: 1024 * 1024,
          env: git.env,
          stdio: ["ignore", "pipe", "ignore"]
        });
      } catch (error) {
        if (error.status === 1) return void 0;
        throw new Error("Cannot resolve repository remote identity.");
      }
    };
    const config = join(gitDir, "config");
    const remoteArgs = ["--null", "--get-regexp", "^remote\\..*\\.url$"];
    let remotes = queryConfig(config, remoteArgs);
    if (!remotes && queryConfig(config, ["--type=bool", "--get", "extensions.worktreeConfig"])?.trim() === "true") {
      remotes = queryConfig(join(originalGitDir, "config.worktree"), remoteArgs);
    }
    const first = (remotes ?? "").split("\0", 1)[0] ?? "";
    remote = first.slice(first.indexOf("\n") + 1);
  }
  const remoteFingerprint = createHash("sha256").update(remote).digest("hex");
  return { root, remoteFingerprint, key: createHash("sha256").update(root + "\0" + remoteFingerprint).digest("hex") };
}
function lexicalBypassRoot(startDir, boundary) {
  const bound = resolve(boundary);
  let cursor = resolve(startDir);
  let markerRoot;
  for (let depth = 0; depth < 64; depth += 1) {
    if (!markerRoot && bypassFs.existsSync(join(cursor, ".serai-bypass"))) markerRoot = cursor;
    if (bypassFs.existsSync(join(cursor, ".git"))) return cursor;
    const parent = dirname(cursor);
    if (cursor === bound || parent === cursor) return markerRoot;
    cursor = parent;
  }
  return void 0;
}
function lexicallyBoundTo(startDir, boundary, root) {
  const lexical = lexicalBypassRoot(startDir, boundary);
  return lexical !== void 0 && bypassFs.realpathSync(lexical) === root;
}
function ownerControlled(stat) {
  return typeof process.getuid === "function" && stat.uid === process.getuid();
}
function readBypassRegistry(boundary) {
  const dir = join(bypassFs.realpathSync(boundary), ".serai");
  const parent = bypassFs.lstatSync(dir);
  if (!parent.isDirectory() || !ownerControlled(parent) || (parent.mode & 18) !== 0) throw new Error("Unsafe bypass registry directory.");
  const fd = bypassFs.openSync(join(dir, "bypass.json"), bypassFs.constants.O_RDONLY | bypassFs.constants.O_NOFOLLOW);
  try {
    const stat = bypassFs.fstatSync(fd);
    if (!stat.isFile() || !ownerControlled(stat) || (stat.mode & 511) !== 384 || stat.nlink !== 1) throw new Error("Bypass registry must be owner-only (0600).");
    const registry = JSON.parse(bypassFs.readFileSync(fd, "utf8"));
    if (registry.version !== 1 || !registry.grants || typeof registry.grants !== "object" || Array.isArray(registry.grants)) throw new Error("Invalid bypass registry.");
    return registry;
  } finally {
    bypassFs.closeSync(fd);
  }
}
function grantCodebaseBypass(startDir, boundary = homedir(), platform = process.platform) {
  if (platform === "win32") throw new Error(BYPASS_GRANT_UNSUPPORTED_ON_WINDOWS);
  const identity = canonicalBypassIdentity(startDir, boundary, platform);
  const dir = join(bypassFs.realpathSync(boundary), ".serai");
  bypassFs.mkdirSync(dir, { recursive: true, mode: 448 });
  const parent = bypassFs.lstatSync(dir);
  if (!parent.isDirectory() || !ownerControlled(parent) || (parent.mode & 18) !== 0) throw new Error("Unsafe bypass registry directory.");
  const registryPath = join(dir, "bypass.json");
  let registry = { version: 1, grants: {} };
  try {
    bypassFs.lstatSync(registryPath);
    registry = readBypassRegistry(boundary);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  registry.grants[identity.key] = { root: identity.root, remoteFingerprint: identity.remoteFingerprint };
  const temporary = join(dir, ".bypass-" + randomUUID() + ".tmp");
  // Same publish as src/bypass-marker.ts: the registry holds every grant, so its replacement is
  // flushed before the rename and the directory entry after it.
  let fd;
  try {
    fd = bypassFs.openSync(temporary, "wx", 384);
    bypassFs.writeFileSync(fd, JSON.stringify(registry, null, 2) + "\n");
    bypassFs.fsyncSync(fd);
    // Forgotten before the close: a close that fails is not attempted a second time.
    const flushed = fd;
    fd = void 0;
    bypassFs.closeSync(flushed);
    bypassFs.renameSync(temporary, registryPath);
  } finally {
    // Reached with the descriptor still open only when the write or the flush threw. That error is
    // the one to report, and the staging file goes whether or not the descriptor can be released.
    if (fd !== void 0) {
      try {
        bypassFs.closeSync(fd);
      } catch {
      }
    }
    bypassFs.rmSync(temporary, { force: true });
  }
  flushBypassRegistryDirectory(dir);
  return { root: identity.root, registryPath };
}
function flushBypassRegistryDirectory(dir) {
  let fd;
  try {
    fd = bypassFs.openSync(dir, "r");
    bypassFs.fsyncSync(fd);
  } catch {
    // The registry content is already whole; a refused directory flush does not undo the grant.
  } finally {
    if (fd !== void 0) {
      try {
        bypassFs.closeSync(fd);
      } catch {
      }
    }
  }
}
const BYPASS_MARKER_IGNORED_ON_WINDOWS = "Serai ignored .serai-bypass: bypass grants are not supported on Windows yet (tracking issue #259). The operator override is SERAI_BYPASS=1.\n";
function findBypassMarker(startDir, env = process.env, boundary = homedir(), platform = process.platform) {
  if (env.SERAI_BYPASS === "1") return "env:SERAI_BYPASS";
  let bound;
  let dir;
  try {
    bound = bypassFs.realpathSync(boundary);
    dir = bypassFs.realpathSync(startDir);
  } catch {
    return void 0;
  }
  if (!isWithinBoundary(dir, bound)) return void 0;
  for (; ; ) {
    const marker = join(dir, ".serai-bypass");
    if (bypassFs.existsSync(marker)) {
      if (platform !== "win32") {
        try {
          const identity = canonicalBypassIdentity(startDir, boundary, platform);
          const grant = readBypassRegistry(boundary).grants[identity.key];
          if (grant?.root === identity.root && grant.remoteFingerprint === identity.remoteFingerprint && lexicallyBoundTo(startDir, boundary, identity.root)) return marker;
        } catch {
        }
      }
      if (env[OWNER_BYPASS_REPORTED_ENV] !== "1") {
        env[OWNER_BYPASS_REPORTED_ENV] = "1";
        env[BYPASS_REJECTION_REPORTED_ENV] = "1";
        process.stderr.write(platform === "win32" ? BYPASS_MARKER_IGNORED_ON_WINDOWS : "Serai ignored .serai-bypass: no matching owner-only grant; use hub bypass --grant <path>.\n");
      }
      return void 0;
    }
    if (dir === bound) return void 0;
    dir = dirname(dir);
  }
}
export {
  OWNER_BYPASS_REPORTED_ENV,
  WIN32_TRUSTED_GIT_CANDIDATES,
  bypassGitInvocation,
  findBypassMarker,
  grantCodebaseBypass
};

export function findRejectedAncestorBypassMarker(startDir, env = process.env, boundary = homedir()) {
  if (env.SERAI_BYPASS === "1") return undefined;
  const bound = resolve(boundary);
  const dir = resolve(startDir);
  if (!isWithinBoundary(dir, bound)) return undefined;
  let cursor = dirname(bound);
  for (;;) {
    const marker = join(cursor, ".serai-bypass");
    try {
      statSync(marker);
      return marker;
    } catch {
      // keep walking up
    }
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

export function bypassRejectedDiagnostic(marker, boundary = homedir()) {
  return `Serai ignored .serai-bypass outside trust boundary: ${marker} is above ${resolve(boundary)}.\n`;
}

// `dir` is within the boundary when it IS the boundary or a descendant of it. Both paths are already
// resolve()d (absolute, normalized); no realpath/symlink resolution is added here.
function isWithinBoundary(dir, bound) {
  if (dir === bound) return true;
  const prefix = bound.endsWith(sep) ? bound : bound + sep;
  return dir.startsWith(prefix);
}

function findNearestGitRoot(startDir) {
  let dir = resolve(startDir);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      statSync(join(dir, ".git"));
      return dir;
    } catch {
      // keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

function hasValidRepoBinding(startDir, gitRoot) {
  let dir = resolve(startDir);
  for (let depth = 0; depth < 64; depth += 1) {
    const candidate = join(dir, ".serai", "config.json");
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.project === "string" && parsed.project.trim()) {
        return true;
      }
    } catch {
      // missing or invalid configs do not bind a repository
    }
    if (dir === gitRoot) return false;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

// Dependency-free mirror of resolveRepoBinding() for the pre-.env launcher seam.
function resolveLauncherRepoBinding(startDir, env = process.env, home = homedir()) {
  const root = findNearestGitRoot(startDir);
  if (findBypassMarker(startDir, env, home) !== undefined) {
    return { state: "bypassed", root: root ?? resolve(startDir) };
  }
  if (root && hasValidRepoBinding(startDir, root)) return { state: "bound", root };
  return { state: "unbound", root: root ?? resolve(startDir) };
}

function readHarnessPayloadBuffer() {
  if (process.stdin.isTTY) return Buffer.alloc(0);
  try {
    return readFileSync(0);
  } catch {
    return Buffer.alloc(0);
  }
}

function payloadCwd(buffer, fallback) {
  try {
    const parsed = JSON.parse(buffer.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.cwd === "string" && parsed.cwd.trim()) {
      return resolve(parsed.cwd);
    }
  } catch {
    // Malformed/empty payloads retain the launcher's cwd fallback.
  }
  return resolve(fallback);
}

function emitUnboundSessionStartOffer(root, home = homedir()) {
  const normalizedRoot = resolve(root);
  const offeredPath = join(home, ".serai", "offered.json");
  let offered = [];
  try {
    const parsed = JSON.parse(readFileSync(offeredPath, "utf8"));
    if (Array.isArray(parsed)) {
      offered = [...new Set(parsed.filter((item) => typeof item === "string" && item.trim()).map((item) => resolve(item)))];
    }
  } catch {
    // First offer, or corrupt UX-only state: rebuild from an empty list.
  }
  if (offered.includes(normalizedRoot)) return;
  mkdirSync(join(home, ".serai"), { recursive: true });
  writeFileSync(offeredPath, `${JSON.stringify([...offered, normalizedRoot], null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(offeredPath, 0o600);
  } catch {
    // Best effort: offer state never blocks a hook.
  }
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: UNBOUND_REPO_SESSION_START_OFFER } })}\n`);
}


// Dispatch only when executed as a binary; importing this module (tests) is side-effect free.
const isMain = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const command = process.argv[2];
  const lifecycleCommand =
    typeof command === "string" &&
    (command.startsWith("hook-") || command === "session-start" || command === "start");
  const harnessInvocation =
    lifecycleCommand && process.argv.some((token) => token === "--harness" || token === "--harness=true");
  let bufferedHarnessStdin;
  delete process.env[BUFFERED_HARNESS_STDIN_ENV];
  if (harnessInvocation) {
    // The event payload is the first filesystem authority. Buffer fd0 before
    // dotenv or source freshness touches A, then cheaply classify payload root B.
    bufferedHarnessStdin = readHarnessPayloadBuffer();
    const projectRoot = payloadCwd(bufferedHarnessStdin, process.cwd());
    const home = homedir();
    const binding = resolveLauncherRepoBinding(projectRoot, process.env, home);
    const sessionStart = command === "session-start" || command === "start" || command === "hook-start";
    if (binding.state === "bypassed") process.exit(0);
    if (binding.state === "unbound") {
      if (sessionStart) emitUnboundSessionStartOffer(binding.root, home);
      process.exit(0);
    }

    if (process.env[BYPASS_REJECTION_REPORTED_ENV] !== "1") {
      const rejectedMarker = findRejectedAncestorBypassMarker(projectRoot, process.env, home);
      if (rejectedMarker !== undefined) {
        process.env[BYPASS_REJECTION_REPORTED_ENV] = "1";
        process.stderr.write(bypassRejectedDiagnostic(rejectedMarker, home));
      }
    }

    // Relative store paths and every imported process.cwd() consumer now resolve
    // from B. A failed chdir must never fall through and reopen A.
    try {
      process.chdir(projectRoot);
    } catch (error) {
      process.stderr.write(`[serai] dev-hook: cannot enter payload cwd ${projectRoot}: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  }
  applyEnvFile(process.env.SERAI_ENV_FILE ?? join(repoRoot, ".env"));
  delete process.env[BUFFERED_HARNESS_STDIN_ENV];

  // Constant-fire harness hooks (hook-pretool / hook-start / ...) run the SLIM `hub-hook`
  // entrypoint, which imports only the oclif-free decision core instead of the ~9.5k-line
  // command graph — a materially faster cold start on the agent's hot loop. Everything else
  // baked through this launcher (mcp serve, ...) stays on the full `index` entrypoint. The
  // freshness check is identical: hub-hook.ts transitively pulls most of CLI src, and the
  // bundle inlines the @serai/core source closure, so either source tree can restale it.
  // Only the installed wire hook (`--harness`) owns surface-native stdout semantics. Manual
  // `hub hook-stop --json ...` calls must reach the full CLI so they emit the typed JSON envelope;
  // routing every hook-* verb through hub-hook made a successful manual Stop exit 0 with no bytes.
  const slimHook = harnessInvocation && typeof command === "string" && command.startsWith("hook-");
  if (slimHook) process.env.SERAI_TOKENIZER_FAST_ESTIMATE ??= "1";
  const distTarget = slimHook ? join(cliRoot, "dist", "hub-hook.js") : distEntry;
  const srcTarget = join(srcDir, slimHook ? "hub-hook.ts" : "index.ts");

  // Compute the staleness frontier once; Infinity ⇒ unreadable source, treat all dist as stale.
  let newestSrc = Infinity;
  try {
    newestSrc = Math.max(newestSourceMtime(srcDir), newestSourceMtime(coreSrcDir));
  } catch {
    newestSrc = Infinity;
  }

  // Fastest path for constant-fire hooks: the prebuilt single-file bundle
  // (dist/hub-hook.bundle.mjs) + V8 compile cache. The bundle collapses the whole
  // @serai/core import graph into ONE compile unit and the compile cache reuses its bytecode
  // across fires — together ~40% off hook wall time vs the multi-module dist (measured:
  // dist p50 ~210ms → bundle+cache ~120ms). Used only when fresh; any src edit restales it
  // (same mtime guard as the dist path), so it never serves stale decision logic — and it is
  // byte-identical to the dist hook decision (bundle-parity.test.ts).
  const bundleTarget = join(cliRoot, "dist", "hub-hook.bundle.mjs");
  let bundleIsFresh = false;
  if (slimHook) {
    try {
      bundleIsFresh = buildIsFresh(statSync(bundleTarget).mtimeMs, newestSrc);
    } catch {
      bundleIsFresh = false;
    }
  }

  let distIsFresh = false;
  try {
    distIsFresh = buildIsFresh(statSync(distTarget).mtimeMs, newestSrc);
  } catch {
    distIsFresh = false; // missing dist or unreadable src — serve current code via tsx
  }

  // Bundle/dist run in-process after fd0 was consumed. The shared stdin helper
  // takes this base64 seam exactly once and deletes it immediately. Source mode
  // receives the original bytes through a pipe instead.
  if ((bundleIsFresh || distIsFresh) && bufferedHarnessStdin !== undefined) {
    process.env[BUFFERED_HARNESS_STDIN_ENV] = bufferedHarnessStdin.toString("base64");
  }

  if (bundleIsFresh) {
    // Enable the on-disk V8 compile cache BEFORE importing the bundle so the bundle's
    // bytecode is cached on first fire and reused after. Best-effort: the cache is a pure
    // optimization (keyed on content, so a rebuild auto-invalidates) and its absence on an
    // older Node must never block the hook decision.
    await enableCompileCacheBestEffort(join(cliRoot, "dist", ".compile-cache"));
    process.argv = [process.argv[0], bundleTarget, ...process.argv.slice(2)];
    await import(pathToFileURL(bundleTarget).href);
  } else if (distIsFresh) {
    // In-process import: the dist entry dispatches on import, so patching argv is
    // equivalent to `node <distTarget> <args>` without a second process spawn.
    await enableCompileCacheBestEffort(join(cliRoot, "dist", ".compile-cache"));
    process.argv = [process.argv[0], distTarget, ...process.argv.slice(2)];
    await import(pathToFileURL(distTarget).href);
  } else {
    const tsxCli = locateTsxCli();
    if (!tsxCli) {
      process.stderr.write(
        `[serai] dev-hook: ${slimHook ? "dist/hub-hook.js" : "dist/index.js"} is stale and no tsx install was found; run \`pnpm build\` or \`pnpm install\`.\n`
      );
      process.exit(1);
    }
    // The loaded .env rides process.env into the child, so both dispatch shapes see it.
    // Source fallback must resolve workspace packages from source when dist is absent.
    process.env.TSX_TSCONFIG_PATH = resolveTsxTsconfigPath(process.env.TSX_TSCONFIG_PATH);
    // HUBREV-P4: the hook deadline counts from when the host spawned this launcher, not from
    // when the tsx child finishes compiling (hook-budgets.ts `hookProcessElapsedMs`).
    process.env.SERAI_HOOK_STARTED_AT = String(Math.round(performance.timeOrigin));
    const childOptions = bufferedHarnessStdin === undefined
      ? { stdio: "inherit" }
      : { input: bufferedHarnessStdin, stdio: ["pipe", "inherit", "inherit"] };
    const result = spawnSync(process.execPath, [tsxCli, srcTarget, ...process.argv.slice(2)], childOptions);
    process.exit(result.status ?? 1);
  }
}

/**
 * The tsconfig tsx must use for the source fallback.
 *
 * `??=` used to let an INHERITED value win, and apps/cli/package.json's dev/dev:hook scripts
 * export exactly the poisonous shape — a cwd-RELATIVE `TSX_TSCONFIG_PATH=tsconfig.source.json`
 * — into every descendant process. A `hub` invoked from a fleet lane worktree under that
 * inherited env therefore made tsx resolve `tsconfig.source.json` against the LANE cwd, where
 * it does not exist, and the CLI died before it could run anything (G041, triage-0821).
 *
 * The cliRoot-absolute path is the only spelling that is correct from every cwd, so it wins by
 * default. An inherited value is honored only when it is both absolute AND present on disk —
 * a deliberate override (tests, alternate tsconfig) still works; a relative or dangling one
 * can never poison a descendant again.
 */
export function resolveTsxTsconfigPath(inherited, fallback = join(cliRoot, "tsconfig.source.json")) {
  if (typeof inherited === "string" && inherited.trim() && isAbsolute(inherited) && existsSync(inherited)) {
    return inherited;
  }
  return fallback;
}

// Mirror hub-invocation.ts's locateTsxBin: each package may carry its own tsx,
// but pnpm workspaces often hoist it to the repo root.
function locateTsxCli() {
  let dir = cliRoot;
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(dir, "node_modules", "tsx", "dist", "cli.mjs");
    try {
      statSync(candidate);
      return candidate;
    } catch {
      // keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
