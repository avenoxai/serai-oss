import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * B-SEC-LANE-LOGIN-SHELL: how every fleet shell starts.
 *
 * Lane launches, the provider-binary probe, provisioning, conductor gates and program-host
 * commands used to run as login shells (`sh -lc` / `bash -lc`). A login shell sources startup
 * files from `$HOME`, and most of these spawns run with HOME at the lane's own
 * `<worktree>/.serai/lane-home`, which the lane (an untrusted agent) can write. A planted
 * `.profile` / `.bash_profile` / `.bash_login` then ran on the conductor's next launch, probe or
 * gate. So every fleet shell now starts NON-login and non-interactive, by absolute path, with
 * the startup-file environment removed. The one thing the login shell was there for, PATH
 * resolution the way the operator's own login shell does it (scratchpad 5ecebbc2: the lane must
 * execute the provider and node the operator's shell resolves), is computed once per spawn by
 * a login shell whose HOME is the operator's, never a lane-writable one, and handed to the
 * non-login child as an explicit PATH.
 */

/**
 * The POSIX shell every fleet `sh` spawn runs. Absolute, because a bare `sh` is looked up on
 * the CHILD's PATH, whose first entry is the lane-writable node-shim dir.
 */
export const FLEET_POSIX_SHELL = "/bin/sh";

/** Fallback when no bash is found on the trusted PATH; a missing binary fails the spawn as before. */
const FLEET_FALLBACK_BASH = "/bin/bash";

/**
 * HOME for the PATH probe when no trusted operator home is available: absent and not creatable
 * without root, so only the system profile (path_helper on macOS, /etc/profile on Linux) runs.
 */
const FLEET_SYSTEM_ONLY_LOGIN_HOME = "/nonexistent";

const FLEET_LOGIN_PATH_PROBE_TIMEOUT_MS = 5_000;

/**
 * Environment names through which sh, dash, bash or zsh read startup code or turn on
 * code-executing options before the command runs: `ENV` (POSIX interactive startup file),
 * `BASH_ENV` (read by every non-interactive `bash -c`), `ZDOTDIR` (relocates zsh's startup
 * files), `SHELLOPTS` + `PS4` (bash, also as `sh`, imports `xtrace` and expands PS4's command
 * substitutions), `BASHOPTS`, and `PROMPT_COMMAND`. Exported bash functions (`BASH_FUNC_*`)
 * are stripped by prefix: bash imports them and they shadow builtins.
 */
export const FLEET_SHELL_STARTUP_ENV_VARS = [
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "PROMPT_COMMAND"
] as const;

const FLEET_SHELL_STARTUP_ENV_NAMES: ReadonlySet<string> = new Set(FLEET_SHELL_STARTUP_ENV_VARS);
const BASH_EXPORTED_FUNCTION_PREFIX = "BASH_FUNC_";
const LANE_SCOPED_HOME_SEGMENT = `${sep}.serai${sep}lane-home${sep}`;

/** A copy of `env` without any variable a starting shell reads code or code-executing options from. */
export function sanitizeFleetShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (FLEET_SHELL_STARTUP_ENV_NAMES.has(name) || name.startsWith(BASH_EXPORTED_FUNCTION_PREFIX)) continue;
    sanitized[name] = value;
  }
  return sanitized;
}

function pathIsWithin(root: string, target: string): boolean {
  const fromRoot = relative(root, target);
  return fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot));
}

function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/**
 * True when `path` is, or sits inside, a lane-scoped home or one of the lane-writable roots,
 * compared both lexically and through symlinks (macOS `/tmp` and `/var/folders` are links).
 * A filesystem root is never a lane root: a daemon running from `/` would otherwise distrust
 * every path on the host.
 */
function isLaneWritableShellPath(path: string, untrustedRoots: readonly string[]): boolean {
  const roots = untrustedRoots
    .flatMap((root) => [resolve(root), canonicalPath(root)])
    .filter((root) => dirname(root) !== root);
  const candidates = [resolve(path), canonicalPath(path)];
  return candidates.some((candidate) =>
    `${candidate}${sep}`.includes(LANE_SCOPED_HOME_SEGMENT)
    || roots.some((root) => pathIsWithin(root, candidate))
  );
}

/**
 * The operator HOME the PATH probe may run a login shell under, or undefined when `candidate`
 * is missing, relative, a lane-scoped home, or inside a lane-writable root (a conductor started
 * from inside a lane inherits that lane's HOME; its startup files are still lane-controlled).
 */
export function fleetTrustedLoginHome(
  candidate: string | undefined,
  untrustedRoots: readonly string[]
): string | undefined {
  const home = candidate?.trim();
  if (!home || !isAbsolute(home)) return undefined;
  return isLaneWritableShellPath(home, untrustedRoots) ? undefined : resolve(home);
}

/**
 * PATH as the operator's login shell resolves it from `path`: one `sh -l` whose HOME is the
 * trusted operator home (or no home at all), with the startup-file environment and any
 * lane-scoped temp dir removed, run from `/`. Only the PATH it prints after the profiles ran is
 * kept. Best effort: a probe that fails, times out or prints no PATH leaves `path` unchanged.
 */
export function resolveFleetLoginPath(input: {
  path: string | undefined;
  env: NodeJS.ProcessEnv;
  trustedHome: string | undefined;
  untrustedRoots: readonly string[];
}): string | undefined {
  const home = fleetTrustedLoginHome(input.trustedHome, input.untrustedRoots) ?? FLEET_SYSTEM_ONLY_LOGIN_HOME;
  const probeEnv = sanitizeFleetShellEnv(input.env);
  // A lane's TMPDIR points into lane-writable space; the probe uses the system default instead.
  delete probeEnv.TMPDIR;
  delete probeEnv.TMP;
  delete probeEnv.TEMP;
  probeEnv.HOME = home;
  if (input.path === undefined) delete probeEnv.PATH;
  else probeEnv.PATH = input.path;
  // A profile may print (nvm banners, motd), so the PATH travels behind a per-probe sentinel.
  const sentinel = `__serai_login_path_${randomBytes(8).toString("hex")}__=`;
  try {
    const probe = spawnSync(FLEET_POSIX_SHELL, ["-l", "-c", 'printf "%s%s\\n" "$1" "$PATH"', "sh", sentinel], {
      cwd: "/",
      env: probeEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: FLEET_LOGIN_PATH_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL"
    });
    if (probe.status !== 0 || typeof probe.stdout !== "string") return input.path;
    const line = probe.stdout.split("\n").filter((candidate) => candidate.startsWith(sentinel)).at(-1);
    const resolved = line?.slice(sentinel.length);
    return resolved ? resolved : input.path;
  } catch {
    return input.path;
  }
}

/**
 * The environment a non-login fleet shell starts with: `childEnv` without the startup-file
 * variables, and PATH resolved by the operator's login shell. `pathPrefix` (the lane-writable
 * node-shim dir) is kept out of the probe, since profiles run bare-name commands on the PATH they
 * inherit, and is put back first afterwards. `childEnv.HOME` is left alone: the lane still runs
 * with its scoped HOME, it just no longer executes anything from it at shell startup.
 */
export function buildFleetShellEnv(
  childEnv: NodeJS.ProcessEnv,
  options: {
    /** Lane-writable trees (worktree, gate cwd) a trusted HOME must not sit inside. */
    untrustedRoots: readonly string[];
    /** Dir pinned first on PATH after resolution; the pinned-Node shim when the lane has one. */
    pathPrefix?: string;
    /** The operator HOME whose login shell resolves PATH; defaults to this process's HOME. */
    trustedHome?: string;
  }
): NodeJS.ProcessEnv {
  const env = sanitizeFleetShellEnv(childEnv);
  const prefix = options.pathPrefix;
  const basePath = prefix && env.PATH !== undefined
    ? env.PATH.split(delimiter).filter((entry) => entry !== prefix).join(delimiter)
    : env.PATH;
  const loginPath = resolveFleetLoginPath({
    path: basePath,
    env,
    trustedHome: options.trustedHome ?? process.env.HOME,
    untrustedRoots: options.untrustedRoots
  });
  const path = prefix ? (loginPath ? `${prefix}${delimiter}${loginPath}` : prefix) : loginPath;
  if (path === undefined || path === "") delete env.PATH;
  else env.PATH = path;
  return env;
}

/**
 * First executable `name` on `pathValue`, skipping relative entries, lane-scoped homes and
 * entries inside the lane-writable roots. Used to pick the gate's bash from the conductor's own
 * PATH rather than letting the spawn look it up on the child PATH behind the node shim.
 */
export function resolveFleetTrustedExecutable(
  name: string,
  pathValue: string | undefined,
  untrustedRoots: readonly string[]
): string | undefined {
  for (const entry of (pathValue ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry) || isLaneWritableShellPath(entry, untrustedRoots)) continue;
    const candidate = join(entry, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here; keep looking
    }
  }
  return undefined;
}

/** The bash a conductor gate runs: from the trusted PATH, else `/bin/bash`. */
export function resolveFleetGateBash(trustedPath: string | undefined, untrustedRoots: readonly string[]): string {
  return resolveFleetTrustedExecutable("bash", trustedPath, untrustedRoots) ?? FLEET_FALLBACK_BASH;
}

/** argv for a non-login, non-interactive bash that reads neither profile nor rc files. */
export function fleetGateBashArgs(command: string): string[] {
  return ["--noprofile", "--norc", "-c", command];
}
