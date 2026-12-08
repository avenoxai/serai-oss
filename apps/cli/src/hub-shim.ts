import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, win32 } from "node:path";

import { forbiddenGeneratedPath } from "./connect-config.js";
import { displayShellQuotable, displayShellQuote } from "./hub-invocation.js";

const MANAGED_MARKER = "Managed by Serai local hub shim";

export type HubShimName = "hub" | "hub-hook";

export interface HubShimResult {
  name: HubShimName;
  path: string;
  action: "write" | "skip-unchanged" | "skip-existing";
  reason: string;
}

/**
 * What kind of checkout a shim's baked `REPO_ROOT` names. `persistent` is the only
 * fit class: everything else either disappears (taking the machine-wide `hub`
 * entrypoint with it) or executes unreviewed branch code on every governed call.
 */
export type HubShimRepoRootClass =
  | "persistent"
  | "temp"
  | "fleet-cache"
  | "agent-worktree"
  | "linked-worktree"
  | "missing";

/** Human-readable class labels shared by the write guard and the doctor readout. */
export const HUB_SHIM_REPO_ROOT_CLASS_LABEL: Record<HubShimRepoRootClass, string> = {
  persistent: "a persistent checkout",
  temp: "a temporary directory (/tmp or /var/folders)",
  "fleet-cache": "a fleet lane worktree under .serai/cache/fleets",
  "agent-worktree": "an agent worktree under .claude/worktrees",
  "linked-worktree": "a linked git worktree",
  missing: "a checkout that no longer exists"
};

/**
 * Which checkout an installed shim actually execs. Reported by class rather than by
 * path: the class is what decides the remediation, and doctor output is quoted into
 * receipts and shared terminals.
 */
export interface HubShimTarget {
  /** The file on disk carries the Serai managed marker, so Serai owns its REPO_ROOT. */
  managed: boolean;
  /** Present only for a managed shim whose REPO_ROOT could be read back. */
  repoRootClass?: HubShimRepoRootClass;
  /** True when a managed shim points at anything but a persistent checkout. */
  drifted: boolean;
}

export interface HubCommandEntry {
  path: string;
  installed: boolean;
  resolvable: boolean;
  resolvedPath?: string;
  /**
   * The file at `path` — the managed location this entry is keyed on. Computed from
   * that file and NOT from whatever PATH resolves, because publishing a PATH-resolved
   * verdict under the managed path's key states something false about the managed file
   * whenever another `hub` shadows it.
   */
  shim: HubShimTarget;
  /** The binary PATH resolves first, present only when it is NOT the file at `path`. */
  resolvedShim?: HubShimTarget;
}

export interface HubCommandAvailability {
  localBinDir: string;
  pathIncludesLocalBin: boolean;
  hub: HubCommandEntry;
  hubHook: HubCommandEntry;
  remediation: string[];
}

/** The shim a bare `hub` (or the installed-path fallback) would actually execute. */
export function effectiveHubShimTarget(entry: HubCommandEntry): HubShimTarget {
  return entry.resolvedShim ?? entry.shim;
}

export interface EnsureLocalHubShimsOptions {
  /**
   * Test and demo installs may intentionally run from a throwaway checkout. Real
   * installs must leave this unset, mirroring `ConnectConfigOptions.allowTransientPaths`
   * for hook/MCP wiring.
   */
  allowTransientPaths?: boolean;
}

const TRANSIENT_REPO_ROOT_CLASSES: readonly HubShimRepoRootClass[] = [
  "temp",
  "fleet-cache",
  "agent-worktree",
  "linked-worktree"
];

/** Worktree containers whose parent path is the primary checkout they were cut from. */
const WORKTREE_CONTAINER_MARKERS = ["/.serai/cache/fleets/", "/.claude/worktrees/"] as const;

/**
 * Classify a candidate `REPO_ROOT`. Path shape is checked before filesystem state so a
 * torn-down fleet lane still reports `fleet-cache` (the actionable class) rather than the
 * generic `missing`.
 *
 * The `linked-worktree` probe is the load-bearing one: `forbiddenGeneratedPath` covers
 * `/tmp`, `/var/folders` and `.serai/cache/fleets`, but a worktree at any ordinary path
 * slips through it. A linked worktree carries a `.git` FILE (a `gitdir:` pointer); a
 * primary checkout's `.git` is a directory.
 */
export function classifyHubShimRepoRoot(repoRoot: string): HubShimRepoRootClass {
  const absolute = resolve(repoRoot);
  // The container markers below are written with forward slashes; judge that spelling.
  const spellings = [absolute.replace(/\\/g, "/")];
  // Keep the lexical spelling for torn-down transient paths, but also inspect the
  // physical target: a stable-looking symlink must not hide a temporary checkout.
  try {
    spellings.push(realpathSync(absolute).replace(/\\/g, "/"));
  } catch {
    // Missing/unreadable targets retain the existing lexical and existence checks.
  }

  if (spellings.some((path) => path.includes("/.serai/cache/fleets/"))) return "fleet-cache";
  if (spellings.some((path) => path.includes("/.claude/worktrees/"))) return "agent-worktree";
  if (spellings.some((path) => forbiddenGeneratedPath(path))) return "temp";
  try {
    if (statSync(join(absolute, ".git")).isFile()) return "linked-worktree";
  } catch {
    // No .git at all (or unreadable): fall through to the existence check.
  }
  if (!existsSync(absolute)) return "missing";
  return "persistent";
}

/** Read a file only if it is readable; never throws, and a directory reads as undefined. */
function readFileIfReadable(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

const LINKED_WORKTREE_GITDIR = /^gitdir:\s*(.+?)\s*$/m;

/**
 * The persistent checkout a transient `repoRoot` was cut from, when it can be derived —
 * the one place a repair can actually be run from.
 *
 * Two derivations, both structural: a fleet lane or agent worktree lives under
 * `<primary>/.serai/cache/fleets/…` / `<primary>/.claude/worktrees/…`, and a linked
 * worktree names its primary in the `gitdir:` pointer its `.git` file carries
 * (`<primary>/.git/worktrees/<name>`). A `/tmp` copy or a torn-down checkout has no
 * derivable parent, which is why the return is optional. The candidate is only returned
 * after it classifies `persistent`, so this never hands back another transient path.
 */
export function persistentPrimaryCheckoutFor(repoRoot: string): string | undefined {
  const native = resolve(repoRoot);
  // Marker matching runs on a separator-normalized copy (WORKTREE_CONTAINER_MARKERS are written
  // POSIX-style), but every candidate is sliced from the NATIVE path: the copy is `native` with
  // separator characters substituted 1:1, so one index is valid in both. Slicing the copy handed
  // back a `C:/…` spelling on win32, which no caller's `resolve()` produces, and on POSIX turned a
  // literal backslash in a directory name into a separator, naming a checkout that does not exist.
  const normalized = native.replace(/\\/g, "/");
  const candidates: string[] = [];
  for (const marker of WORKTREE_CONTAINER_MARKERS) {
    const index = normalized.indexOf(marker);
    if (index > 0) candidates.push(native.slice(0, index));
  }
  const pointer = readFileIfReadable(join(native, ".git"));
  const gitdir = pointer === undefined ? undefined : LINKED_WORKTREE_GITDIR.exec(pointer)?.[1];
  if (gitdir !== undefined) {
    const index = gitdir.replace(/\\/g, "/").indexOf("/.git/worktrees/");
    if (index > 0) candidates.push(gitdir.slice(0, index));
  }
  return candidates.find((candidate) => classifyHubShimRepoRoot(candidate) === "persistent");
}

/** Transports the shim itself prefers, in the same order, rooted at a repair checkout. */
const REPAIR_ENTRY_RELATIVE: readonly (readonly string[])[] = [
  ["apps", "cli", "bin", "dev-hook.mjs"],
  ["apps", "cli", "dist", "hub-cli.bundle.mjs"]
];

export interface HubShimRepairInvocationOptions {
  /** Platform the repair command will be displayed for. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/**
 * A `node <entry>` prefix that reaches the CLI of the persistent checkout a drifted shim
 * was cut from, or undefined when no such checkout is derivable or it carries no runnable
 * entry. This is the only invocation that can repair the machine-wide shim from a lane:
 * both `hub …` and the running CLI's own path re-enter the drifted checkout, where the
 * write guard refuses.
 */
export function hubShimRepairInvocation(
  shimPath: string | undefined,
  execPath: string,
  options?: HubShimRepairInvocationOptions
): string | undefined {
  if (!shimPath) return undefined;
  const baked = readManagedShimRepoRoot(shimPath);
  if (baked === undefined) return undefined;
  const primary = persistentPrimaryCheckoutFor(baked);
  if (primary === undefined) return undefined;
  const platform = options?.platform ?? process.platform;
  for (const parts of REPAIR_ENTRY_RELATIVE) {
    const entry = join(primary, ...parts);
    if (!existsSync(entry)) continue;
    // Rather than print a line one of the operator's shells would evaluate or mangle, offer no
    // command: the drift remediation still names what to repair.
    if (![execPath, entry].every((token) => displayShellQuotable(token, platform))) return undefined;
    return [execPath, entry].map((token) => displayShellQuote(token, platform)).join(" ");
  }
  return undefined;
}

export interface HubShimFixPrefixInput {
  /** Whether the shim that will actually run is drifted. */
  drifted: boolean;
  /** The checkout the running CLI itself lives in (`defaultRepoRoot()`). */
  selfRepoRoot: string;
  /** An invocation that reaches the running CLI without going through PATH. */
  selfInvocation: string;
  /** The shim file whose baked REPO_ROOT names the drifted checkout. */
  shimPath?: string;
  /** Node binary used to render a repair invocation (`process.execPath`). */
  execPath: string;
  /** Platform the repair command will be displayed for. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/**
 * The prefix doctor should put in front of its own fix commands while the shim is
 * drifted, or undefined to leave them as the plain `hub …` form.
 *
 * A drifted shim still resolves on PATH, so prefixing with `hub` would dispatch the
 * repair through the very binary doctor just called broken. Resolving away from PATH is
 * only an answer when the CLI doing the resolving is ITSELF in a persistent checkout:
 * reached through the drifted shim it is not, and the emitted command would land back in
 * the transient checkout the write guard refuses — an agent acting on the machine-readable
 * `fix` would loop on a command that can never succeed. In that case the repair has to
 * come from the checkout the lane was cut from, and if even that is not derivable the
 * fixes are left alone so the remediation line is the only instruction on offer.
 */
export function hubShimDoctorFixPrefix(input: HubShimFixPrefixInput): string | undefined {
  if (!input.drifted) return undefined;
  if (classifyHubShimRepoRoot(input.selfRepoRoot) === "persistent") return input.selfInvocation;
  return hubShimRepairInvocation(input.shimPath, input.execPath, { platform: input.platform });
}

/**
 * Refuse to bake a transient checkout into the machine-wide shim.
 *
 * `~/.local/bin/hub` and `~/.local/bin/hub-hook` are the single entrypoint every session,
 * every documented skill command, and every hook invocation on this machine goes through,
 * so a lane's own CLI running `connect`/`update` would silently repoint all of them at its
 * uncommitted branch code — and keep doing so until the worktree is torn down, after which
 * every governed call exits 127. Recorded live as backlog DB31-7.
 *
 * `missing` is deliberately NOT refused here: only the shape of the path is a write-time
 * hazard, and a not-yet-materialized `--repoRoot` is a caller's business. `missing` is still
 * reported as drift on the read side, where a torn-down target is exactly the fault.
 */
export function assertPersistentRepoRoot(
  repoRoot: string,
  options: EnsureLocalHubShimsOptions = {}
): HubShimRepoRootClass {
  const repoRootClass = classifyHubShimRepoRoot(repoRoot);
  if (options.allowTransientPaths === true) return repoRootClass;
  if (!TRANSIENT_REPO_ROOT_CLASSES.includes(repoRootClass)) return repoRootClass;
  throw new Error(
    `Refusing to point the machine-wide hub shim at ${HUB_SHIM_REPO_ROOT_CLASS_LABEL[repoRootClass]} `
      + `(${repoRoot}): ~/.local/bin/hub and ~/.local/bin/hub-hook run every governed call on this `
      + `machine, so a transient checkout would execute unreviewed branch code and break once it is `
      + `torn down. Run hub connect or hub update from the persistent primary checkout instead. `
      + `Whatever this run already wired (hooks, MCP entries, skills, repo binding) stays applied; `
      + `only the machine-wide shim was withheld.`
  );
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function shimPath(homeDir: string, name: HubShimName): string {
  return join(homeDir, ".local", "bin", name);
}

function shimContent(repoRoot: string): string {
  const quotedRepoRoot = shellSingleQuote(repoRoot);
  return [
    "#!/usr/bin/env sh",
    `# ${MANAGED_MARKER}. Safe to regenerate with hub connect or hub update.`,
    "set -eu",
    'if [ "${NO_COLOR+x}" = x ]; then',
    "  unset FORCE_COLOR",
    "else",
    '  for arg in "$@"; do',
    '    if [ "$arg" = "--json" ]; then unset FORCE_COLOR; break; fi',
    "  done",
    "fi",
    `REPO_ROOT=${quotedRepoRoot}`,
    "CALLER_CWD=$(pwd -P)",
    'CLI_ROOT="$REPO_ROOT/apps/cli"',
    'TSX_BIN="$CLI_ROOT/node_modules/.bin/tsx"',
    'DEV_LAUNCHER="$REPO_ROOT/apps/cli/bin/dev-hook.mjs"',
    'BUNDLE="$REPO_ROOT/apps/cli/dist/hub-cli.bundle.mjs"',
    'if [ -f "$DEV_LAUNCHER" ]; then',
    '  exec node "$DEV_LAUNCHER" "$@"',
    "fi",
    'if [ -f "$BUNDLE" ]; then',
    '  exec node "$BUNDLE" "$@"',
    "fi",
    'if [ ! -x "$TSX_BIN" ]; then',
    '  echo "Serai CLI fallback is unavailable: $TSX_BIN is missing; run pnpm install in $REPO_ROOT." >&2',
    "  exit 127",
    "fi",
    'cd "$CALLER_CWD"',
    'exec env TSX_TSCONFIG_PATH="$CLI_ROOT/tsconfig.source.json" "$TSX_BIN" --env-file-if-exists="$CLI_ROOT/../../.env" "$CLI_ROOT/src/index.ts" "$@"',
    ""
  ].join("\n");
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const MANAGED_REPO_ROOT_LINE = /^REPO_ROOT=(.*)$/m;

/** Inverse of {@link shellSingleQuote}; returns undefined for anything it did not emit. */
function unquoteShellSingleQuoted(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length < 2 || !trimmed.startsWith("'") || !trimmed.endsWith("'")) return undefined;
  return trimmed.slice(1, -1).replace(/'\\''/g, "'");
}

/** Read the `REPO_ROOT` back out of shim content Serai owns. */
function parseManagedShimRepoRoot(content: string): string | undefined {
  if (!content.includes(MANAGED_MARKER)) return undefined;
  const raw = MANAGED_REPO_ROOT_LINE.exec(content)?.[1];
  if (raw === undefined) return undefined;
  return unquoteShellSingleQuoted(raw);
}

/**
 * Which checkout an installed shim will exec, read straight off disk. Nothing else in the
 * CLI ever reads the baked `REPO_ROOT` back, which is why a shim pointing at a deleted
 * worktree used to stay `installed: true, resolvable: true` with empty remediation.
 * Never throws: doctor calls it on every run.
 */
export function readManagedShimRepoRoot(path: string): string | undefined {
  let content: string | undefined;
  try {
    content = readIfExists(path);
  } catch {
    return undefined;
  }
  return content === undefined ? undefined : parseManagedShimRepoRoot(content);
}

function managedShimDrift(content: string): HubShimRepoRootClass | undefined {
  const repoRoot = parseManagedShimRepoRoot(content);
  if (repoRoot === undefined) return undefined;
  const repoRootClass = classifyHubShimRepoRoot(repoRoot);
  return repoRootClass === "persistent" ? undefined : repoRootClass;
}

function inspectShimTarget(path: string | undefined): HubShimTarget {
  if (!path) return { managed: false, drifted: false };
  const repoRoot = readManagedShimRepoRoot(path);
  if (repoRoot === undefined) return { managed: false, drifted: false };
  const repoRootClass = classifyHubShimRepoRoot(repoRoot);
  return { managed: true, repoRootClass, drifted: repoRootClass !== "persistent" };
}

function ensureShim(path: string, name: HubShimName, content: string): HubShimResult {
  const existing = readIfExists(path);
  if (existing === content) {
    chmodSync(path, 0o755);
    return { name, path, action: "skip-unchanged", reason: "managed shim already up to date" };
  }
  if (existing !== undefined && !existing.includes(MANAGED_MARKER)) {
    return { name, path, action: "skip-existing", reason: "existing non-Serai command left untouched" };
  }
  // A managed shim is still overwritten unconditionally — that overwrite IS the repair path
  // for a drifted target. Name the repair so connect/update output says what it healed.
  const drift = existing === undefined ? undefined : managedShimDrift(existing);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
  return {
    name,
    path,
    action: "write",
    reason: existing === undefined
      ? "installed managed shim"
      : drift
        ? `repaired managed shim drift (${drift})`
        : "refreshed managed shim"
  };
}

/** Same directory, allowing for a symlinked or otherwise aliased spelling of it. */
function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Whether this install actually targets the machine-wide entrypoint.
 *
 * The persistence rule exists to protect `~/.local/bin/hub` — the one binary every
 * session, documented skill command, and hook invocation on the machine goes through.
 * That binary is the one under the process's OWN home: an explicit `--homeDir` pointing
 * somewhere else (what the CLI suite and lane-scoped homes pass) writes a shim reachable
 * only from that home's PATH, so it cannot repoint anything and the rule does not apply.
 *
 * Deliberately an identity check rather than a shape heuristic on the home path: a
 * shape test would infer "throwaway" from the path looking temporary, which couples the
 * guard to wherever TMPDIR happens to point — this repo has live history of lanes
 * redirecting TMPDIR under the operator's home, which would invert the test.
 */
function targetsMachineWideShims(homeDir: string): boolean {
  return samePath(homeDir, homedir());
}

export function ensureLocalHubShims(
  homeDir: string,
  repoRoot: string,
  options: EnsureLocalHubShimsOptions = {}
): HubShimResult[] {
  // Guard first: a refusal must leave the machine-wide entrypoint exactly as it was.
  if (targetsMachineWideShims(homeDir)) assertPersistentRepoRoot(repoRoot, options);
  const content = shimContent(repoRoot);
  return [
    ensureShim(shimPath(homeDir, "hub"), "hub", content),
    ensureShim(shimPath(homeDir, "hub-hook"), "hub-hook", content)
  ];
}

function pathEntries(rawPath: string | undefined): string[] {
  if (!rawPath) return [];
  return rawPath.split(delimiter).filter(Boolean);
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function findExecutableOnPath(command: string, rawPath: string | undefined): string | undefined {
  for (const entry of pathEntries(rawPath)) {
    const candidate = join(entry, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** One win32 directory spelling: either separator, any letter case, an optional trailing separator. */
function win32DirectoryKey(directory: string): string {
  const normalized = win32.normalize(directory);
  // `C:\` is a drive root and `C:` is that drive's current directory: keep the root's separator.
  const trimmed = /^[A-Za-z]:\\$/.test(normalized) ? normalized : normalized.replace(/\\+$/, "");
  return trimmed.toLowerCase();
}

/**
 * Whether `target` is one of the directories `rawPath` lists.
 *
 * POSIX compares entries exactly, as it always has: there a backslash is an ordinary file-name
 * character and case is significant, so any folding would report a directory that is not on PATH.
 * On win32 one directory has many spellings, and PATH is routinely written with forward slashes,
 * another letter case or a trailing separator, so entries are compared by `win32DirectoryKey`.
 * `platform` is injectable because the win32 rules cannot be exercised on a POSIX host otherwise.
 */
export function pathContains(
  rawPath: string | undefined,
  target: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== "win32") return pathEntries(rawPath).includes(target);
  // An empty target names no directory (and would normalize to "."), as in the exact comparison.
  if (!rawPath || !target) return false;
  const wanted = win32DirectoryKey(target);
  return rawPath.split(win32.delimiter).some((entry) => entry !== "" && win32DirectoryKey(entry) === wanted);
}

/**
 * Build one command's entry. `shim` describes the managed file this entry is keyed on;
 * `resolvedShim` is added only when PATH resolves a DIFFERENT binary, so a shadowed
 * managed shim is reported as itself instead of being described by whatever runs instead.
 */
function buildCommandEntry(path: string, resolvedPath: string | undefined): HubCommandEntry {
  const installed = existsSync(path);
  const shadowed = resolvedPath !== undefined && !samePath(resolvedPath, path);
  return {
    path,
    installed,
    resolvable: Boolean(resolvedPath),
    ...(resolvedPath ? { resolvedPath } : {}),
    shim: inspectShimTarget(installed ? path : undefined),
    ...(shadowed ? { resolvedShim: inspectShimTarget(resolvedPath) } : {})
  };
}

const DRIFT_REPAIR_SENTENCE =
  "repair it from the persistent primary checkout's own CLI — running hub would re-enter the drifted checkout";

function driftRemediation(
  entry: HubCommandEntry,
  name: HubShimName,
  execPath: string,
  options?: HubShimRepairInvocationOptions
): string[] {
  if (!entry.shim.drifted && !entry.resolvedShim?.drifted) return [];
  const lines: string[] = [];
  const repair = hubShimRepairInvocation(entry.resolvedShim?.drifted ? entry.resolvedPath : entry.path, execPath, options);
  const suffix = repair ? ` (e.g. ${repair} connect)` : "";
  if (entry.shim.drifted && entry.shim.repoRootClass) {
    // `name`, not a literal "hub": `hub` and `hub-hook` are written independently, so a
    // foreign binary occupying one of them leaves the other as the only drifted file, and
    // naming the wrong one sends the operator to inspect a file that is fine.
    lines.push(
      `Managed ${name} shim points at ${HUB_SHIM_REPO_ROOT_CLASS_LABEL[entry.shim.repoRootClass]}; `
        + `${DRIFT_REPAIR_SENTENCE}${suffix}.`
    );
  }
  if (entry.resolvedShim?.drifted && entry.resolvedShim.repoRootClass) {
    lines.push(
      `The ${name} on PATH (${entry.resolvedPath}) is a managed shim pointing at `
        + `${HUB_SHIM_REPO_ROOT_CLASS_LABEL[entry.resolvedShim.repoRootClass]}; ${DRIFT_REPAIR_SENTENCE}${suffix}.`
    );
  }
  if (entry.resolvedShim && (entry.shim.drifted || entry.resolvedShim.drifted)) {
    lines.push(
      `${entry.resolvedPath} shadows ${entry.path} on PATH, so the two can name different checkouts.`
    );
  }
  return lines;
}

export function inspectHubCommandAvailability(
  homeDir: string,
  rawPath: string | undefined = process.env.PATH,
  execPath: string = process.execPath,
  options?: HubShimRepairInvocationOptions
): HubCommandAvailability {
  const localBinDir = join(homeDir, ".local", "bin");
  const hubPath = shimPath(homeDir, "hub");
  const hubHookPath = shimPath(homeDir, "hub-hook");
  const pathIncludesLocalBin = pathContains(rawPath, localBinDir);
  const remediation: string[] = [];
  const hub = buildCommandEntry(hubPath, findExecutableOnPath("hub", rawPath));
  const hubHook = buildCommandEntry(hubHookPath, findExecutableOnPath("hub-hook", rawPath));

  if (!hub.resolvable) {
    remediation.push(
      hub.installed
        ? `Add ${localBinDir} to PATH, or run ${hubPath} directly.`
        : `Run hub connect or hub update from this checkout to install ${hubPath}.`
    );
  }
  if (!pathIncludesLocalBin) {
    remediation.push(`Add ${localBinDir} to PATH for new shells and GUI agent clients.`);
  }
  // Shim drift is invisible to the checks above: a shim pointing at a torn-down worktree is
  // still an executable file on PATH, so installed/resolvable both stay true while every
  // governed call it fronts exits 127.
  remediation.push(...driftRemediation(hub, "hub", execPath, options), ...driftRemediation(hubHook, "hub-hook", execPath, options));

  return {
    localBinDir,
    pathIncludesLocalBin,
    hub,
    hubHook,
    remediation: [...new Set(remediation)]
  };
}
