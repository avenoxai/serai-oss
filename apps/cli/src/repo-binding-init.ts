import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { findGitRoot, readHubInitConfig, type HubInitConfig } from "./agent-config.js";
import { writePrivateConfigFile } from "./private-config-file.js";

export function discoverGitRemoteOrigin(cwd: string): string | undefined {
  try {
    const result = spawnSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" });
    if (result.status !== 0) return undefined;
    const url = (result.stdout ?? "").trim();
    return url || undefined;
  } catch {
    return undefined;
  }
}

export function normalizeGitRemoteUrl(url: string): string {
  let stripped = url.trim().replace(/\.git$/i, "");
  stripped = stripped.replace(/^[^@]+@([^:]+):/, "$1/");
  stripped = stripped.replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?/i, "");
  return stripped.toLowerCase();
}

export function gitRemoteToSlug(url: string): string {
  const normalized = normalizeGitRemoteUrl(url);
  return normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function projectIdForSlug(slug: string): string {
  const safe = slug.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `proj_${safe || "default"}`;
}

/**
 * Choose the id and slug for a project `hub init` is about to create.
 *
 * A local store keeps the readable `proj_<slug>` id, exactly as before. A hosted store cannot:
 * `projects.id` is a UUID column, so the store would persist a derived UUID while
 * `.serai/config.json` kept `proj_<slug>`, and the next command would fail its binding check.
 * There the project gets a real UUID up front, so the binding file and the store name the same id.
 *
 * A fresh UUID never collides by id, so the hosted branch guards the slug instead: `projects` is
 * unique on (workspace_id, slug), and a retry after a partial failure would otherwise mint a
 * second project and die on that index. Both branches refuse with the id to pass to `--project`.
 */
export function planNewInitProject(input: {
  workspaceId: string;
  desiredSlug: string;
  workspaceProjects: readonly { id: string; slug: string }[];
  hostedStore: boolean;
  newUuid: () => string;
}): { id: string; slug: string } {
  const slug = input.desiredSlug || "default";
  if (!input.hostedStore) {
    const id = projectIdForSlug(input.desiredSlug);
    if (input.workspaceProjects.some((item) => item.id === id)) {
      throw new Error(`Cannot create project ${id}: id already exists. Pass --project ${id} to bind to it.`);
    }
    return { id, slug };
  }
  const sameSlug = input.workspaceProjects.find((item) => item.slug === slug);
  if (sameSlug) {
    throw new Error(
      `Cannot create project "${slug}": project ${sameSlug.id} already uses that slug in workspace ${input.workspaceId}. ` +
        `Pass --project ${sameSlug.id} to bind to it.`
    );
  }
  return { id: input.newUuid(), slug };
}

export function writeHubInitConfig(filePath: string, config: HubInitConfig): void {
  const existing = readHubInitConfig(filePath);
  const selected = !Object.hasOwn(config, "localStore") && existing?.localStore
    ? { ...config, localStore: existing.localStore }
    : config;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(selected, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
}

/** The store's refusal for a project id that another workspace or owner already holds. */
const PROJECT_ID_TAKEN = /cannot be written: its id is already bound to a different workspace or owner/;

/**
 * Write the repo binding only once the project it names is durable.
 *
 * A hosted store queues the project write, so `appendProject` returning says nothing about whether
 * the row landed. Writing `.serai/config.json` first left a refused or failed create with a
 * binding to a project that does not exist, and every later command died on "Project not found".
 * The flush runs first; on any failure the binding file is left exactly as it was.
 */
export async function bindInitProject(input: {
  configPath: string;
  config: HubInitConfig;
  /** Present only when `hub init` is creating the project; absent when it binds an existing one. */
  create?: { append: () => void; flush: () => Promise<void> };
}): Promise<void> {
  if (input.create) {
    try {
      input.create.append();
      await input.create.flush();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!PROJECT_ID_TAKEN.test(message)) throw error;
      throw new Error(
        `${message} The repo binding was left unchanged. This project id cannot be used from this workspace: ` +
          "create the project in the web hub (it gets a fresh id), then re-run with `--project <that id>` to bind this repository to it.",
        { cause: error }
      );
    }
  }
  writeHubInitConfig(input.configPath, input.config);
}

export interface ConnectRepoBindingResult {
  path: string;
  action: "write" | "skip-unchanged" | "skip-global" | "skip-no-project";
  config?: HubInitConfig;
}

/** Persist the project selected by the repository-aware connect/init flow. */
export function applyConnectRepoBinding(opts: {
  projectRoot: string;
  global: boolean;
  workspaceId: string;
  projectId?: string;
  localStore?: HubInitConfig["localStore"];
}): ConnectRepoBindingResult {
  const path = join(opts.projectRoot, ".serai", "config.json");
  if (opts.global) return { path, action: "skip-global" };
  if (!opts.projectId) return { path, action: "skip-no-project" };
  const config: HubInitConfig = { workspace: opts.workspaceId, project: opts.projectId, schemaVersion: 1, ...(opts.localStore ? { localStore: opts.localStore } : {}) };
  const existing = readHubInitConfig(path);
  if (existing) {
    if (existing.project === config.project && (existing.workspace ?? config.workspace) === config.workspace) {
      if (config.localStore && existing.localStore?.mode !== config.localStore.mode) {
        const selected = { ...existing, localStore: config.localStore };
        writeHubInitConfig(path, selected);
        return { path, action: "write", config: selected };
      }
      return { path, action: "skip-unchanged", config: existing };
    }
    throw new Error(
      `Refusing to overwrite repo binding ${existing.workspace ?? "(workspace omitted)"}/${existing.project} ` +
      `with ${config.workspace}/${config.project}; select the repository project with \`hub init --force\` first.`
    );
  }
  writeHubInitConfig(path, config);
  return { path, action: "write", config };
}

/**
 * What `hub disconnect` remembers about the binding it removed, so a later `hub connect` /
 * `hub init` in the same repository can go back to the same project.
 *
 * A repository without an `origin` remote has nothing in the store that names it: the project's
 * slug came from the directory name, and matching on a directory name would hand one repository
 * another repository's project. Without this record the reconnect could only try to create the
 * project again and die on "id already exists". The record lives in the operator's private
 * `~/.serai` (mode 0600, never in the repository, never committed).
 *
 * It is a hint, not authority: {@link recordedBindingCandidates} uses it only when the
 * workspace the caller authenticated into is the recorded workspace AND that workspace still
 * holds the recorded project. It never widens what the caller's token can reach.
 *
 * A path is not a repository. A different repository cloned or `git init`ed at a path that was
 * disconnected earlier must not inherit the old project, so every record carries a fingerprint
 * of the repository it was written for and is reused only on an exact match:
 *  - `origin` is always "none". Only a repository with no `origin` remote is remembered and only
 *    one is offered its record: a repository with an origin is named by its remote slug, and
 *    when no project matches that slug it gets a project of its own, as it always did.
 *  - `git` is the device, inode and birth time of the repository's `.git` entry (for a linked
 *    worktree, of the primary checkout's `.git` directory it shares). Device and
 *    inode stay the same for as long as that entry exists, through commits, renames of the
 *    working tree's parent and remounts of the same volume, and deleting and recreating the
 *    repository yields a new inode. Some filesystems hand a freed inode number to the next
 *    file, so the birth time is compared as well. mtime and ctime are not used: both move
 *    with ordinary git activity. Values are decimal strings (they exceed 2^53 on some
 *    filesystems). Where the platform reports no birth time the field is "0" on both sides and
 *    device plus inode decide; where it reports one that is not stable the match fails.
 * Every mismatch leaves the caller on the path it had before the record existed.
 *
 * The file is bounded: entries older than {@link DISCONNECTED_BINDING_MAX_AGE_MS} are ignored
 * on read and dropped on the next write, a write also drops every entry whose repository
 * directory no longer exists, and it keeps the {@link DISCONNECTED_BINDINGS_MAX_ENTRIES} newest.
 *
 * Writes are an atomic replace (`writePrivateConfigFile`) but the read-modify-write is not
 * locked: the private writer offers no lock, and two disconnects finishing at once in different
 * repositories can leave the file with only one of the two entries. That is accepted. A lost
 * entry, like a refused or failed write, costs only the convenience: that repository's reconnect
 * gets the old "pass --project" refusal. It can never select a wrong project, because a record
 * that is absent selects nothing.
 */
export const DISCONNECTED_BINDINGS_FILE = "disconnected.json";
export const DISCONNECTED_BINDINGS_MAX_ENTRIES = 50;
export const DISCONNECTED_BINDING_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** Identity of a repository's `.git` entry; see the fingerprint notes above. */
export interface GitEntryFingerprint {
  dev: string;
  ino: string;
  birthtimeNs: string;
}

export interface DisconnectedBinding {
  workspace: string;
  project: string;
  disconnectedAt: string;
  origin: "none";
  git: GitEntryFingerprint;
}

type DisconnectedBindings = Record<string, DisconnectedBinding>;

export function disconnectedBindingsPath(home: string): string {
  return join(home, ".serai", DISCONNECTED_BINDINGS_FILE);
}

function gitRootFor(repoRoot: string): string {
  return findGitRoot(resolve(repoRoot)) ?? resolve(repoRoot);
}

/** A pointer file Git writes is one short line; anything larger or not a regular file is not one. */
function readGitPointerFile(path: string): string | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4096) return undefined;
  return readFileSync(path, "utf8").trim() || undefined;
}

/**
 * The primary checkout behind a linked worktree, when the primary repository itself says this
 * directory is one of its worktrees. Nothing is taken on the worktree's word alone.
 *
 * A linked worktree's `.git` is a file naming an administrative directory, which Git keeps at
 * `<primary>/.git/worktrees/<name>`; that directory's `commondir` names the shared `.git`, and
 * its `gitdir` file points back at the worktree's `.git` file. All three must agree:
 *  - the administrative directory is a direct child of `<common .git>/worktrees`, so it is
 *    inside the primary repository, which a foreign directory cannot write to;
 *  - the common directory is a real directory named `.git` (a bare repository or a separate git
 *    dir has no primary checkout to share a record with);
 *  - the back-pointer resolves to this very `.git` file.
 * A `.git` file dropped into an unrelated directory can name any path it likes, but it cannot
 * make that repository point back at it, so it resolves to nothing here. So does a submodule
 * (no `commondir`), a worktree that was moved by hand (stale back-pointer) and anything
 * unreadable. Every "no" leaves the directory to be treated as its own repository, as before.
 */
function linkedWorktreePrimaryRoot(gitRoot: string): string | undefined {
  try {
    const entry = join(gitRoot, ".git");
    const pointer = readGitPointerFile(entry)?.match(/^gitdir:\s*(.+)$/)?.[1]?.trim();
    if (!pointer) return undefined;
    const adminDir = realpathSync(resolve(gitRoot, pointer));
    const common = readGitPointerFile(join(adminDir, "commondir"));
    if (!common) return undefined;
    const commonGitDir = realpathSync(resolve(adminDir, common));
    if (basename(commonGitDir) !== ".git" || dirname(adminDir) !== join(commonGitDir, "worktrees")) return undefined;
    if (!lstatSync(commonGitDir).isDirectory()) return undefined;
    const backPointer = readGitPointerFile(join(adminDir, "gitdir"));
    if (!backPointer || realpathSync(resolve(adminDir, backPointer)) !== realpathSync(entry)) return undefined;
    const primaryRoot = dirname(commonGitDir);
    return primaryRoot === realpathSync(gitRoot) ? undefined : primaryRoot;
  } catch {
    return undefined;
  }
}

/**
 * The checkout that stands for the repository in the disconnect record: the primary checkout for
 * a verified linked worktree, the git root itself for everything else. A repository has one
 * record however many worktrees it has, so a disconnect in one checkout is found again from any
 * other checkout of the same repository.
 */
function recordRootFor(repoRoot: string): string {
  const root = gitRootFor(repoRoot);
  return linkedWorktreePrimaryRoot(root) ?? root;
}

/** One key per repository: its record root, with symlinks resolved when the directory exists. */
function disconnectedBindingKey(repoRoot: string): string {
  const root = recordRootFor(repoRoot);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/**
 * The `.git` entry of the record root, never what it points at. For a primary checkout that is
 * its `.git` directory; a verified linked worktree is fingerprinted by that same directory (the
 * git common dir), so it matches the record its primary checkout wrote. A `.git` pointer file
 * that is not a verified worktree link (a submodule, a forged or stale pointer) is fingerprinted
 * as the file it is.
 */
function gitEntryFingerprint(repoRoot: string): GitEntryFingerprint | undefined {
  try {
    const entry = lstatSync(join(recordRootFor(repoRoot), ".git"), { bigint: true });
    return { dev: String(entry.dev), ino: String(entry.ino), birthtimeNs: String(entry.birthtimeNs) };
  } catch {
    return undefined;
  }
}

function parseGitEntryFingerprint(value: unknown): GitEntryFingerprint | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<Record<keyof GitEntryFingerprint, unknown>>;
  const decimal = (field: unknown): field is string => typeof field === "string" && /^\d{1,40}$/.test(field);
  if (!decimal(record.dev) || !decimal(record.ino) || !decimal(record.birthtimeNs)) return undefined;
  return { dev: record.dev, ino: record.ino, birthtimeNs: record.birthtimeNs };
}

function sameGitEntry(left: GitEntryFingerprint, right: GitEntryFingerprint): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

/** Age of an entry; an unreadable or future timestamp counts as expired. */
function disconnectedBindingIsFresh(entry: DisconnectedBinding, nowMs: number): boolean {
  const at = Date.parse(entry.disconnectedAt);
  return Number.isFinite(at) && at <= nowMs && nowMs - at <= DISCONNECTED_BINDING_MAX_AGE_MS;
}

/** Keys an object map must never take from a file. */
const UNSAFE_RECORD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Every well-formed entry in the file, on a prototype-less map. An entry that is not complete
 * (no fingerprint, an origin other than "none") or whose key is not an absolute path is not an
 * entry; it selects nothing and is not written back.
 */
function readDisconnectedBindings(home: string): DisconnectedBindings {
  const out: DisconnectedBindings = Object.create(null) as DisconnectedBindings;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(disconnectedBindingsPath(home), "utf8"));
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const root of Object.keys(parsed as object)) {
    if (UNSAFE_RECORD_KEYS.has(root) || !isAbsolute(root)) continue;
    const value = (parsed as Record<string, unknown>)[root];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Partial<Record<keyof DisconnectedBinding, unknown>>;
    const workspace = typeof record.workspace === "string" ? record.workspace.trim() : "";
    const project = typeof record.project === "string" ? record.project.trim() : "";
    const git = parseGitEntryFingerprint(record.git);
    if (!workspace || !project || !git || record.origin !== "none") continue;
    out[root] = {
      workspace,
      project,
      disconnectedAt: typeof record.disconnectedAt === "string" ? record.disconnectedAt : "",
      origin: "none",
      git
    };
  }
  return out;
}

/**
 * Whether the directory a record is keyed by is still there. A record for a path that is gone can
 * never be offered again: a reconnect needs the `.git` entry it was written for, and a directory
 * recreated at that path has a new one. Only a definite "no such path" counts as gone; a path
 * that cannot be examined (permissions, an I/O error) keeps its record.
 */
function recordedRootExists(root: string): boolean {
  try {
    lstatSync(root);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * Drop expired entries and entries whose repository directory no longer exists, keep the newest
 * up to the cap, replace the file atomically.
 */
function writeDisconnectedBindings(home: string, bindings: DisconnectedBindings, nowMs: number): void {
  const path = disconnectedBindingsPath(home);
  const kept = Object.keys(bindings)
    .filter((root) => disconnectedBindingIsFresh(bindings[root]!, nowMs) && recordedRootExists(root))
    .sort((left, right) => Date.parse(bindings[right]!.disconnectedAt) - Date.parse(bindings[left]!.disconnectedAt))
    .slice(0, DISCONNECTED_BINDINGS_MAX_ENTRIES);
  if (kept.length === 0) {
    rmSync(path, { force: true });
    return;
  }
  const out: DisconnectedBindings = Object.create(null) as DisconnectedBindings;
  for (const root of kept) out[root] = bindings[root]!;
  writePrivateConfigFile(path, `${JSON.stringify(out, null, 2)}\n`, { stagingStem: "disconnected.json" });
}

/** The unexpired record for this repository's path, whatever repository it was written for. */
export function readDisconnectedBinding(home: string, repoRoot: string, now: () => number = Date.now): DisconnectedBinding | undefined {
  const entry = readDisconnectedBindings(home)[disconnectedBindingKey(repoRoot)];
  return entry && disconnectedBindingIsFresh(entry, now()) ? entry : undefined;
}

/** Drop the record for one repository. Best effort: it is reconnect convenience, never a blocker. */
export function forgetDisconnectedBinding(home: string, repoRoot: string, now: () => number = Date.now): boolean {
  try {
    const bindings = readDisconnectedBindings(home);
    const key = disconnectedBindingKey(repoRoot);
    if (!(key in bindings)) return false;
    delete bindings[key];
    writeDisconnectedBindings(home, bindings, now());
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a repository's binding file for `hub disconnect` and report whether one was there.
 *
 * A plain disconnect of a repository without an `origin` remote, whose binding names its
 * workspace, is remembered for the reconnect. Everything else forgets: `--purge` returns the home
 * to a pre-connect state (and on a local store retires the workspace the record would point at),
 * a binding without a workspace cannot prove which workspace owned the project, a repository
 * with an origin is found again through its remote slug, and `--global` removes machine
 * management state that no repository reconnect reads.
 */
export function retireRepoBinding(input: {
  home: string;
  bindingPath: string;
  global: boolean;
  purge: boolean;
  now?: () => number;
}): boolean {
  const now = input.now ?? Date.now;
  const removed = existsSync(input.bindingPath);
  const binding = removed ? readHubInitConfig(input.bindingPath) : undefined;
  rmSync(input.bindingPath, { force: true });
  if (input.global) return removed;
  const repoRoot = dirname(dirname(input.bindingPath));
  if (input.purge) {
    forgetDisconnectedBinding(input.home, repoRoot, now);
    return removed;
  }
  // A repeated disconnect finds no binding file; the earlier record stays as it is.
  if (!removed) return removed;
  try {
    const git = gitEntryFingerprint(repoRoot);
    const hasOrigin = discoverGitRemoteOrigin(gitRootFor(repoRoot)) !== undefined;
    if (binding?.workspace && git && !hasOrigin) {
      const bindings = readDisconnectedBindings(input.home);
      bindings[disconnectedBindingKey(repoRoot)] = {
        workspace: binding.workspace,
        project: binding.project,
        disconnectedAt: new Date(now()).toISOString(),
        origin: "none",
        git
      };
      writeDisconnectedBindings(input.home, bindings, now());
    } else {
      forgetDisconnectedBinding(input.home, repoRoot, now);
    }
  } catch {
    // The binding is already gone, which is what disconnect promised. Failing to remember it
    // only means the reconnect needs `--project`, as it did before this record existed.
  }
  return removed;
}

/**
 * The project `hub disconnect` recorded for this repository, as the only candidate, when the
 * record is still true: the repository has no origin (`originSlug` is the caller's remote slug),
 * the record is unexpired and was written for this very `.git` entry, the caller is in the
 * recorded workspace, and that workspace still holds the project. Anything else yields no
 * candidate and the caller creates or refuses as before.
 */
export function recordedBindingCandidates<P extends { id: string; workspaceId: string }>(input: {
  home: string;
  repoRoot: string;
  workspaceId: string;
  workspaceProjects: readonly P[];
  originSlug?: string;
  now?: () => number;
}): P[] {
  if (input.originSlug) return [];
  const recorded = readDisconnectedBinding(input.home, input.repoRoot, input.now);
  if (!recorded || recorded.workspace !== input.workspaceId) return [];
  const current = gitEntryFingerprint(input.repoRoot);
  if (!current || !sameGitEntry(recorded.git, current)) return [];
  return input.workspaceProjects.filter(
    (project) => project.id === recorded.project && project.workspaceId === input.workspaceId
  );
}
