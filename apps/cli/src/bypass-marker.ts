// Repository markers request bypass; only an owner-only home registry grants it.
// SERAI_BYPASS=1 remains the explicit operator override.
import { statSync } from "node:fs";
import * as bypassFs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve, sep, win32 as win32Path } from "node:path";

export const BYPASS_REJECTION_REPORTED_ENV = "SERAI_BYPASS_REJECTION_REPORTED";

// Mirrored in bin/dev-hook.mjs; parity tests exercise both launch paths.
export const OWNER_BYPASS_REPORTED_ENV = "SERAI_OWNER_BYPASS_REJECTION_REPORTED";
const DEFAULT_GIT_CONFIG_TIMEOUT_MS = 2000;
let gitConfigTimeoutMs = DEFAULT_GIT_CONFIG_TIMEOUT_MS;

/** Fixture-only seam; never reads an environment override or changes fail-closed handling. */
export function setBypassGitConfigTimeoutForTests(timeoutMs?: number): void {
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new Error("Bypass Git config timeout must be a positive integer.");
  }
  gitConfigTimeoutMs = timeoutMs ?? DEFAULT_GIT_CONFIG_TIMEOUT_MS;
}

/**
 * Fixed, machine-wide Git install locations. This is the whole trust root for every
 * place that runs Git to decide something security-relevant (bundle freshness, bypass
 * consent identity): PATH is never consulted, and neither is any other environment
 * variable. `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%LOCALAPPDATA%` are chosen by
 * whoever controls the process environment, and a per-user install directory is
 * writable without elevation, so candidates derived from them would be PATH again
 * under another name. On Windows only the default administrator-owned install
 * directories on the C: drive are trusted; a Git installed anywhere else is treated
 * as absent, which every caller already handles by failing closed.
 *
 * Shared with bundle-info.ts. It lives in this module, which imports only node: builtins,
 * so the hook and boot import graphs gain no module. Mirrored (same lists, same order) in
 * apps/cli/bin/dev-hook.mjs and apps/web/scripts/build-observation.cjs, which cannot
 * import TypeScript; trusted-git.test.ts pins the identical lists.
 */
export const POSIX_TRUSTED_GIT_CANDIDATES: readonly string[] = Object.freeze(["/usr/bin/git", "/bin/git"]);

export const WIN32_TRUSTED_GIT_CANDIDATES: readonly string[] = Object.freeze([
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files\\Git\\bin\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
  "C:\\Program Files (x86)\\Git\\bin\\git.exe"
]);

export function trustedGitCandidates(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? WIN32_TRUSTED_GIT_CANDIDATES : POSIX_TRUSTED_GIT_CANDIDATES;
}

/**
 * The consent registry is trusted only because its owner and mode are verified
 * (uid, 0600, non-writable parent). Windows reports neither, so a grant written
 * there could never be verified when it is read back; refusing to write one is the
 * honest outcome until an ACL check exists (#259).
 */
export const BYPASS_GRANT_UNSUPPORTED_ON_WINDOWS = "Bypass grants are not supported on Windows yet: the consent registry cannot be permission-verified; tracking issue #259.";

/** Throws on platforms where the consent registry cannot be permission-verified. */
export function assertBypassGrantSupported(platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") throw new Error(BYPASS_GRANT_UNSUPPORTED_ON_WINDOWS);
}

function isRegularExecutableCandidate(candidate: string): boolean {
  try {
    const metadata = bypassFs.lstatSync(candidate);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch { return false; }
}

/**
 * The Git binary and scrubbed environment for the consent identity read. POSIX is
 * the fixed /usr/bin/git with the same literal environment as always. Windows has
 * no /usr/bin, so it takes the first fixed administrator-owned install location
 * (trustedGitCandidates; never PATH or any other environment variable) and fails closed
 * when none exists.
 */
export function bypassGitInvocation(
  bound: string,
  platform: NodeJS.Platform = process.platform,
  isTrusted: (candidate: string) => boolean = isRegularExecutableCandidate
): { executable: string; env: Record<string, string> } {
  if (platform !== "win32") {
    return { executable: "/usr/bin/git", env: { PATH: "/usr/bin:/bin", HOME: bound, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } };
  }
  const executable = trustedGitCandidates(platform).find(isTrusted);
  if (!executable) throw new Error("Cannot resolve repository remote identity.");
  return { executable, env: { PATH: win32Path.dirname(executable), HOME: bound, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" } };
}

type BypassRegistry = { version: 1; grants: Record<string, { root: string; remoteFingerprint: string }> };

function canonicalBypassIdentity(
  startDir: string,
  boundary: string,
  platform: NodeJS.Platform = process.platform
): { key: string; root: string; remoteFingerprint: string } {
  const bound = bypassFs.realpathSync(boundary);
  let root = bypassFs.realpathSync(startDir);
  if (!isWithinBoundary(root, bound)) throw new Error("Bypass path is outside HOME.");
  let cursor = root;
  let markerRoot: string | undefined;
  let gitDir: string | undefined;
  for (;;) {
    if (!markerRoot && bypassFs.existsSync(join(cursor, ".serai-bypass"))) markerRoot = cursor;
    const git = join(cursor, ".git");
    if (bypassFs.existsSync(git)) {
      root = cursor;
      gitDir = bypassFs.statSync(git).isDirectory() ? git
        : resolve(cursor, bypassFs.readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim());
      break;
    }
    if (cursor === bound) { root = markerRoot ?? root; break; }
    cursor = dirname(cursor);
  }
  let remote = "";
  if (gitDir) {
    // Keep the linked worktree's Git directory as the query context so conditional
    // includes retain their gitdir/onbranch semantics while reading common config.
    const originalGitDir = gitDir;
    const common = join(gitDir, "commondir");
    if (bypassFs.existsSync(common)) gitDir = resolve(gitDir, bypassFs.readFileSync(common, "utf8").trim());
    const git = bypassGitInvocation(bound, platform);
    const queryConfig = (file: string, args: string[]): string | undefined => {
      try {
        return execFileSync(git.executable, ["--git-dir", originalGitDir, "config", "--file", file, "--includes", ...args], {
          encoding: "utf8", timeout: gitConfigTimeoutMs, maxBuffer: 1024 * 1024,
          env: git.env,
          stdio: ["ignore", "pipe", "ignore"]
        });
      } catch (error) {
        if ((error as { status?: number }).status === 1) return undefined;
        throw new Error("Cannot resolve repository remote identity.");
      }
    };
    const config = join(gitDir, "config");
    const remoteArgs = ["--null", "--get-regexp", "^remote\\..*\\.url$"];
    let remotes = queryConfig(config, remoteArgs);
    // Git reads config.worktree only when the common config opts into it. Its
    // first URL matters when no earlier URL exists in the common config.
    if (!remotes && queryConfig(config, ["--type=bool", "--get", "extensions.worktreeConfig"])?.trim() === "true") {
      remotes = queryConfig(join(originalGitDir, "config.worktree"), remoteArgs);
    }
    const first = (remotes ?? "").split("\0", 1)[0] ?? "";
    remote = first.slice(first.indexOf("\n") + 1);
  }
  const remoteFingerprint = createHash("sha256").update(remote).digest("hex");
  return { root, remoteFingerprint, key: createHash("sha256").update(root + "\0" + remoteFingerprint).digest("hex") };
}

// The same root selection as canonicalBypassIdentity, on the unresolved path: the
// repository (or loose marker directory) this lookup is lexically bound to.
function lexicalBypassRoot(startDir: string, boundary: string): string | undefined {
  const bound = resolve(boundary);
  let cursor = resolve(startDir);
  let markerRoot: string | undefined;
  for (let depth = 0; depth < 64; depth += 1) {
    if (!markerRoot && bypassFs.existsSync(join(cursor, ".serai-bypass"))) markerRoot = cursor;
    if (bypassFs.existsSync(join(cursor, ".git"))) return cursor;
    const parent = dirname(cursor);
    if (cursor === bound || parent === cursor) return markerRoot;
    cursor = parent;
  }
  return undefined;
}

// Consent may silence only the lexically bound repository, and only when it is
// the granted physical root; unresolvable paths fail closed.
function lexicallyBoundTo(startDir: string, boundary: string, root: string): boolean {
  const lexical = lexicalBypassRoot(startDir, boundary);
  return lexical !== undefined && bypassFs.realpathSync(lexical) === root;
}

function ownerControlled(stat: bypassFs.Stats): boolean {
  return typeof process.getuid === "function" && stat.uid === process.getuid();
}

function readBypassRegistry(boundary: string): BypassRegistry {
  const dir = join(bypassFs.realpathSync(boundary), ".serai");
  const parent = bypassFs.lstatSync(dir);
  if (!parent.isDirectory() || !ownerControlled(parent) || (parent.mode & 0o022) !== 0) throw new Error("Unsafe bypass registry directory.");
  const fd = bypassFs.openSync(join(dir, "bypass.json"), bypassFs.constants.O_RDONLY | bypassFs.constants.O_NOFOLLOW);
  try {
    const stat = bypassFs.fstatSync(fd);
    if (!stat.isFile() || !ownerControlled(stat) || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) throw new Error("Bypass registry must be owner-only (0600).");
    const registry = JSON.parse(bypassFs.readFileSync(fd, "utf8")) as BypassRegistry;
    if (registry.version !== 1 || !registry.grants || typeof registry.grants !== "object" || Array.isArray(registry.grants)) throw new Error("Invalid bypass registry.");
    return registry;
  } finally { bypassFs.closeSync(fd); }
}

/**
 * Explicit local operator action; never called by marker resolution or enrollment.
 *
 * The registry holds every grant the operator has given, so the replacement is flushed before the
 * rename and the directory entry after it. Without the flush, a machine going down mid-grant could
 * leave `bypass.json` present but cut short. Reading that never grants anything (an unreadable
 * registry authorizes no repository), but it would drop every earlier grant at once and make the
 * next `hub bypass --grant` fail on the unreadable file until someone removed it by hand.
 */
export function grantCodebaseBypass(
  startDir: string,
  boundary: string = homedir(),
  platform: NodeJS.Platform = process.platform
): { root: string; registryPath: string } {
  assertBypassGrantSupported(platform);
  const identity = canonicalBypassIdentity(startDir, boundary, platform);
  const dir = join(bypassFs.realpathSync(boundary), ".serai");
  bypassFs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = bypassFs.lstatSync(dir);
  if (!parent.isDirectory() || !ownerControlled(parent) || (parent.mode & 0o022) !== 0) throw new Error("Unsafe bypass registry directory.");
  const registryPath = join(dir, "bypass.json");
  let registry: BypassRegistry = { version: 1, grants: {} };
  try { bypassFs.lstatSync(registryPath); registry = readBypassRegistry(boundary); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  registry.grants[identity.key] = { root: identity.root, remoteFingerprint: identity.remoteFingerprint };
  const temporary = join(dir, ".bypass-" + randomUUID() + ".tmp");
  let fd: number | undefined;
  try {
    fd = bypassFs.openSync(temporary, "wx", 0o600);
    bypassFs.writeFileSync(fd, JSON.stringify(registry, null, 2) + "\n");
    bypassFs.fsyncSync(fd);
    // Forgotten before the close: a close that fails is not attempted a second time.
    const flushed = fd;
    fd = undefined;
    bypassFs.closeSync(flushed);
    bypassFs.renameSync(temporary, registryPath);
  } finally {
    // Reached with the descriptor still open only when the write or the flush threw. That error is
    // the one to report, and the staging file goes whether or not the descriptor can be released.
    if (fd !== undefined) { try { bypassFs.closeSync(fd); } catch { /* the failure above is the one that matters */ } }
    bypassFs.rmSync(temporary, { force: true });
  }
  flushBypassRegistryDirectory(dir);
  return { root: identity.root, registryPath };
}

// The rename above is what a flushed directory entry makes permanent. A filesystem that refuses to
// flush a directory still holds a whole registry, so a refusal here does not undo the grant.
// Grants are refused on Windows before this point, so no platform rule is needed.
function flushBypassRegistryDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = bypassFs.openSync(dir, "r");
    bypassFs.fsyncSync(fd);
  } catch { /* the registry content is already whole */ }
  finally { if (fd !== undefined) { try { bypassFs.closeSync(fd); } catch { /* nothing left to release */ } } }
}

/**
 * Stderr line for a marker no grant can authorize on Windows. The POSIX line tells the operator to
 * run `hub bypass --grant`, which Windows refuses (#259), so that advice would be wrong there.
 */
export const BYPASS_MARKER_IGNORED_ON_WINDOWS = "Serai ignored .serai-bypass: bypass grants are not supported on Windows yet (tracking issue #259). The operator override is SERAI_BYPASS=1.\n";

export function findBypassMarker(
  startDir: string,
  env: NodeJS.ProcessEnv = process.env,
  boundary: string = homedir(),
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (env.SERAI_BYPASS === "1") return "env:SERAI_BYPASS";
  let bound: string;
  let dir: string;
  try { bound = bypassFs.realpathSync(boundary); dir = bypassFs.realpathSync(startDir); }
  catch { return undefined; }
  if (!isWithinBoundary(dir, bound)) return undefined;
  for (;;) {
    const marker = join(dir, ".serai-bypass");
    if (bypassFs.existsSync(marker)) {
      // win32: no grant can exist (assertBypassGrantSupported refuses to write one) and the
      // registry could not be permission-verified if one did, so the outcome is already known.
      // Skip the identity read, which spawns Git, and fail closed directly.
      if (platform !== "win32") {
        try {
          const identity = canonicalBypassIdentity(startDir, boundary, platform);
          const grant = readBypassRegistry(boundary).grants[identity.key];
          if (grant?.root === identity.root && grant.remoteFingerprint === identity.remoteFingerprint
            && lexicallyBoundTo(startDir, boundary, identity.root)) return marker;
        } catch { /* Missing or unsafe registry never grants authority. */ }
      }
      if (env[OWNER_BYPASS_REPORTED_ENV] !== "1") {
        env[OWNER_BYPASS_REPORTED_ENV] = "1";
        env[BYPASS_REJECTION_REPORTED_ENV] = "1";
        process.stderr.write(platform === "win32"
          ? BYPASS_MARKER_IGNORED_ON_WINDOWS
          : "Serai ignored .serai-bypass: no matching owner-only grant; use hub bypass --grant <path>.\n");
      }
      return undefined;
    }
    if (dir === bound) return undefined;
    dir = dirname(dir);
  }
}

export function findRejectedAncestorBypassMarker(
  startDir: string,
  env: NodeJS.ProcessEnv = process.env,
  boundary: string = homedir()
): string | undefined {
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

export function bypassRejectedDiagnostic(marker: string, boundary: string = homedir()): string {
  return `Serai ignored .serai-bypass outside trust boundary: ${marker} is above ${resolve(boundary)}.\n`;
}

// F5 (security-audit-consolidated-2026-07-06 §F5): the codebase-level bypass is a silent, unreceipted
// ungoverned surface. `resolveCodebaseBypass` is the single normalizer every "what governs this tree?"
// surface (mode:show, doctor, status, session-start) reads so the bypass is surfaced LOUDLY instead of
// only in one place. It wraps `findBypassMarker` (the source of truth for the trust-boundary walk) so
// the walk logic is never duplicated, and returns structured fields for JSON consumers plus the bits a
// human warning banner needs.
export interface CodebaseBypassState {
  /** True when a `.serai-bypass` marker or SERAI_BYPASS=1 currently disables governance for this tree. */
  active: boolean;
  /** Where the bypass originates: the SERAI_BYPASS env twin, or a `.serai-bypass` marker file. */
  source?: "env" | "marker";
  /** Absolute path of the `.serai-bypass` marker when source === "marker". Absent for the env twin. */
  markerPath?: string;
}

export function resolveCodebaseBypass(
  startDir: string,
  env: NodeJS.ProcessEnv = process.env,
  boundary: string = homedir()
): CodebaseBypassState {
  const marker = findBypassMarker(startDir, env, boundary);
  if (marker === undefined) return { active: false };
  if (marker === "env:SERAI_BYPASS") return { active: true, source: "env" };
  return { active: true, source: "marker", markerPath: marker };
}

// `dir` is within the boundary when it IS the boundary or a descendant of it. Both paths are already
// resolve()d (absolute, normalized); no realpath/symlink resolution is added here, matching the
// original code's normalization surface.
function isWithinBoundary(dir: string, bound: string): boolean {
  if (dir === bound) return true;
  const prefix = bound.endsWith(sep) ? bound : bound + sep;
  return dir.startsWith(prefix);
}
