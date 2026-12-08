import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

export interface GitCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface EnsureVaultCheckoutInput {
  repoUrl: string;
  cacheDir: string;
  branch?: string;
}

// Variables that point Git at a repository, index, object store or configuration other than the
// one the vault checkout holds. A hook or wrapper exports them for ITS repository (a pre-push hook
// run from a linked worktree exports GIT_DIR); inherited here, a vault fetch, reset, commit or push
// would act on that repository instead of the vault cache named by `cwd`.
const REPOSITORY_REDIRECTING_GIT_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  // The rest of the set Git itself clears before it runs a command in another repository
  // (`git rev-parse --local-env-vars`): each describes the caller's repository, not the vault's.
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_INTERNAL_SUPER_PREFIX"
]);

/**
 * The environment a vault Git command runs in: the caller's, minus every variable that redirects
 * Git to another repository (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, ...) or
 * injects configuration (GIT_CONFIG, GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_GLOBAL/SYSTEM,
 * GIT_CONFIG_PARAMETERS, ...).
 *
 * Everything else passes through untouched, on purpose: a vault remote is private, so the
 * credential plumbing the operator set up has to keep working (GIT_SSH, GIT_SSH_COMMAND,
 * GIT_SSH_VARIANT, GIT_ASKPASS, SSH_ASKPASS, SSH_AUTH_SOCK, GIT_TERMINAL_PROMPT, proxy settings).
 * Names are matched case-insensitively because Windows environment names are.
 */
export function vaultGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    const name = key.toUpperCase();
    if (REPOSITORY_REDIRECTING_GIT_ENV.has(name) || name === "GIT_CONFIG" || name.startsWith("GIT_CONFIG_")) continue;
    env[key] = value;
  }
  return env;
}

function runGit(args: string[], cwd?: string): GitCommandResult {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: vaultGitEnv() });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}

function assertGitOk(result: GitCommandResult, action: string): void {
  if (result.status === 0) return;
  throw new Error(`${action} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`}`);
}

// DOS device names. Windows resolves them in ANY directory, in any case, with any extension and
// with trailing spaces before the extension (`C:\vault\NUL .txt` is the NUL device), so a segment
// is judged by its stem. COM0/LPT0 are reserved too, and the superscript digits are real aliases
// of COM1-3 / LPT1-3.
const WIN32_RESERVED_DEVICE_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])$/i;
// A `:` past the drive is an alternate data stream; the rest Windows forbids in a name.
const WIN32_FORBIDDEN_IN_NAMES = /[\u0000-\u001f<>:"|?*]/;

/** One path segment Windows will not alias to something else: no trailing dot/space, no device name. */
function isPlainWindowsSegment(segment: string): boolean {
  if (segment.endsWith(".") || segment.endsWith(" ")) return false;
  return !WIN32_RESERVED_DEVICE_STEM.test(segment.split(".")[0]!.trimEnd());
}

/**
 * A fully qualified Windows drive path in the one shape a vault folder needs: `X:\a\b` or
 * `X:/a/b`, at most one trailing separator.
 *
 * Refused on purpose, because each is either not a plain folder or resolves somewhere other than
 * where it reads:
 * - UNC (`\\server\share`), device (`\\.\`) and verbatim (`\\?\`) forms never match: they do not
 *   start with a drive letter. Naming a host makes Windows authenticate to it.
 * - Drive-relative `C:vault` (resolved against a per-drive cwd) and a bare `C:`.
 * - `.` / `..` segments and empty segments: the path is hashed into the source identity as
 *   written, so only one spelling per folder is accepted.
 * - Segments ending in a dot or space (Windows strips them, aliasing another name).
 * - Reserved device names in any segment (`CON`, `NUL.txt`, `COM1`, ...).
 * - A second `:` (alternate data stream, `::$DATA`), wildcards, quotes, pipes, angle brackets
 *   and control characters.
 */
function isWindowsDriveVaultPath(value: string): boolean {
  if (!/^[A-Za-z]:[\\/]/.test(value)) return false;
  const rest = value.slice(3);
  if (WIN32_FORBIDDEN_IN_NAMES.test(rest)) return false;
  if (rest === "") return true;
  const segments = rest.split(/[\\/]/);
  if (segments[segments.length - 1] === "") segments.pop();
  return segments.every((segment) => segment !== "" && isPlainWindowsSegment(segment));
}

/**
 * The `/x`, `./x` and `../x` forms as Windows reads them. They stay accepted (Git for Windows
 * spells a drive path `/c/Users/me/Vault`), but both separators count there, so the forms must
 * not be a second door to what the drive rule refuses: a double-separator prefix is UNC or a
 * device namespace (`//server/share`, `/\server\share`, `//./pipe/x`, `//?/C:/x`), and a segment may
 * not be a device name, carry a stream, or end in a dot or space. `.` and `..` segments are the
 * point of the relative forms and stay allowed.
 */
function isWindowsSlashFormVaultPath(value: string): boolean {
  if (/^[\\/]{2}/.test(value) || WIN32_FORBIDDEN_IN_NAMES.test(value)) return false;
  return value.split(/[\\/]/).every((segment) => segment === "" || segment === "." || segment === ".." || isPlainWindowsSegment(segment));
}

/**
 * A `file://` URL on Windows: only the local, host-less form. `file://server/share` and
 * `file:////server/share` are UNC, so Git would make Windows authenticate to the named host; any
 * host is refused, `localhost` included. The path after the host is held to the rules above.
 */
function isWindowsLocalFileUrl(value: string): boolean {
  const afterScheme = value.slice("file://".length);
  if (!afterScheme.startsWith("/")) return false;
  const path = afterScheme.slice(1);
  if (/^[\\/]/.test(path)) return false;
  return /^[A-Za-z]:/.test(path) ? isWindowsDriveVaultPath(path) : isWindowsSlashFormVaultPath(`/${path}`);
}

/**
 * Whether a vault location names a local path rather than a remote URL. Off Windows that is the
 * `/`, `./` and `../` prefixes and nothing else, exactly as before. On Windows (issue #330) a
 * fully qualified drive path is local too, and the slash forms are held to the Windows naming
 * rules. The platform is a parameter so the win32 rules are testable as data.
 */
export function isLocalVaultPath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  const slashForm = value.startsWith("/") || value.startsWith("./") || value.startsWith("../");
  if (platform !== "win32") return slashForm;
  return slashForm ? isWindowsSlashFormVaultPath(value) : isWindowsDriveVaultPath(value);
}

export function assertSafeRepoUrl(repoUrl: string, platform: NodeJS.Platform = process.platform): string {
  const value = repoUrl.trim();
  if (!value || /[\0\r\n]/.test(value)) throw new Error("Vault repo URL must be a non-empty single-line value.");
  const win32 = platform === "win32";
  const fileUrl = /^file:\/\//i.test(value);
  if (fileUrl && (!win32 || isWindowsLocalFileUrl(value))) return value;
  if (!fileUrl && (/^https?:\/\//i.test(value) || /^ssh:\/\//i.test(value) || /^[A-Za-z0-9_.-]+@[^:]+:.+/.test(value))) return value;
  if (!fileUrl && isLocalVaultPath(value, platform)) return value;
  throw new Error(
    win32
      ? "Vault repo URL must be https, ssh, git@host:path, file://, or a local path. On Windows a local path is a fully qualified drive path such as C:\\Users\\me\\Vault; UNC, device and drive-relative paths are not accepted, nor are reserved device names or a file:// URL that names a host."
      : "Vault repo URL must be https, ssh, git@host:path, file://, or a local path."
  );
}

export function assertSafeVaultBranch(branch: string): string {
  const value = branch.trim();
  // spawnSync uses argv (no shell), so this is not command injection — but a branch beginning with
  // `-` is read by `git checkout <branch>` as an OPTION (e.g. --upload-pack=...), not a ref. Require
  // a conservative ref allowlist with no leading dash and no path-walk / control chars.
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes("..")) {
    throw new Error(`Unsafe vault branch name ${JSON.stringify(branch)}: use letters, digits, '.', '_', '/', '-' with no leading dash.`);
  }
  return value;
}

export function defaultVaultCacheDir(homeDir: string, contextSourceId: string): string {
  return join(homeDir || homedir(), ".serai", "vault-cache", contextSourceId);
}

export function ensureVaultCheckout(input: EnsureVaultCheckoutInput): { root: string; head?: string } {
  const repoUrl = assertSafeRepoUrl(input.repoUrl);
  const branch = input.branch ? assertSafeVaultBranch(input.branch) : undefined;
  const cacheDir = resolve(input.cacheDir);
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
    const cloneArgs = ["clone", "--no-tags", "--depth=1"];
    if (branch) cloneArgs.push("--branch", branch);
    cloneArgs.push(repoUrl, cacheDir);
    assertGitOk(runGit(cloneArgs), "git clone vault");
  } else if (branch) {
    // A `--depth=1` clone configures a SINGLE-branch fetch refspec, so a plain `git fetch` never
    // retrieves a DIFFERENT branch than the one originally cloned — the subsequent checkout/reset
    // then fail with `pathspec ... did not match`. Fetch the requested branch explicitly so a later
    // sync can switch branches against the same cache.
    assertGitOk(runGit(["fetch", "--prune", "--no-tags", "--depth=1", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], cacheDir), "git fetch vault branch");
    // `git checkout <branch>` does NOT auto-create a local branch from a freshly-fetched
    // remote-tracking ref on a single-branch clone (the DWIM is disabled), so use `-B` to
    // create/reset the local branch directly at origin/<branch>, then hard-reset to be pristine.
    assertGitOk(runGit(["checkout", "-B", branch, `origin/${branch}`], cacheDir), "git checkout vault branch");
    assertGitOk(runGit(["reset", "--hard", `origin/${branch}`], cacheDir), "git reset vault cache");
  } else {
    assertGitOk(runGit(["fetch", "--prune", "--no-tags", "origin"], cacheDir), "git fetch vault");
    assertGitOk(runGit(["reset", "--hard", "origin/HEAD"], cacheDir), "git reset vault cache");
  }
  return { root: cacheDir, head: gitHead(cacheDir) };
}

export function gitHead(repoRoot: string): string | undefined {
  const result = runGit(["rev-parse", "HEAD"], repoRoot);
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export function gitCurrentBranch(repoRoot: string): string | undefined {
  const result = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export function gitIsAncestor(repoRoot: string, ancestor: string, descendant: string): boolean {
  return runGit(["merge-base", "--is-ancestor", ancestor, descendant], repoRoot).status === 0;
}

/**
 * Whether `sha` is present as a commit object in this (possibly shallow) repo. Exits 0 for present
 * objects and non-zero for absent ones, so it cleanly distinguishes "missing from the shallow repo"
 * (e.g. after a cache eviction + fresh `--depth=1` re-clone) from "known but not an ancestor".
 */
export function gitHasCommit(repoRoot: string, sha: string): boolean {
  return runGit(["cat-file", "-e", `${sha}^{commit}`], repoRoot).status === 0;
}

// Stage ONLY the hub-owned namespace folder and commit. Returns false when the namespace holds no
// changes (re-running a converged export must be a no-op, not an empty commit). The pathspec is
// prefixed with `--` so a namespace can never be parsed as an option.
export function gitCommitNamespace(repoRoot: string, namespace: string, message: string): boolean {
  assertGitOk(runGit(["add", "-A", "--", namespace], repoRoot), "git add vault export namespace");
  const staged = runGit(["diff", "--cached", "--quiet", "--", namespace], repoRoot);
  if (staged.status === 0) return false;
  assertGitOk(
    runGit(["-c", "user.name=Serai Hub", "-c", "user.email=hub@serai.run", "commit", "-m", message, "--", namespace], repoRoot),
    "git commit vault export"
  );
  return true;
}

// Push the current HEAD to origin. Pushing an already-pushed branch is a cheap no-op, which is what
// makes a re-run after a failed push converge instead of wedging.
export function gitPushHead(repoRoot: string, branch?: string): void {
  const target = branch ? assertSafeVaultBranch(branch) : gitCurrentBranch(repoRoot);
  if (!target || target === "HEAD") throw new Error("Vault export cannot push from a detached HEAD; pass --branch.");
  assertGitOk(runGit(["push", "origin", `HEAD:refs/heads/${target}`], repoRoot), "git push vault export");
}

export function gitHooksPath(repoRoot: string): string {
  const result = runGit(["config", "--get", "core.hooksPath"], repoRoot);
  const configured = result.status === 0 ? result.stdout.trim() : "";
  if (!configured) return join(repoRoot, ".git", "hooks");
  return configured.startsWith("/") ? configured : join(repoRoot, configured);
}
