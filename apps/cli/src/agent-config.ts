import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir, hostname, platform, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findBypassMarker } from "./bypass-marker.js";
import { detectInvokingSurface } from "./surface-detect.js";
import { sweepPrivateStagingFiles, writePrivateConfigFile } from "./private-config-file.js";

// Local persistence for the durable agent token. Companion to `enrollAgent` /
// `reissueClaimCode` in `@serai/core`: the agent identity lives server-side, but
// the bearer token is cached here so a fresh CLI invocation can re-resolve scope
// without re-enrolling. Mode 0600 file under a 0700 parent — the secret never
// leaves disk and is never echoed past the one-time stdout print on enroll.

export interface AgentConfig {
  token: string;
  agentId: string;
  enrollmentId: string;
  surface: string;
  claimCodePreview?: string;
  claimExpiresAt?: string;
  hubUrl: string;
  createdAt: string;
  machineLabel?: string;
  /** Local store this surface connected with; see `ScopedLocalStore` (#235). */
  localStore?: ScopedLocalStore;
}

/**
 * The sqlite/jsonl store a surface connected with, kept on that surface's own identity file
 * rather than in machine-wide env (#235). A harness launched from the Dock or Finder inherits no
 * `SERAI_STORE_*` env, so its hooks read this record instead, but only when the process has no
 * backend of its own and the repo binding names the recorded local workspace. A repo bound to a
 * hosted workspace never names that workspace, so it keeps its own backend.
 */
export interface ScopedLocalStore {
  mode: "sqlite" | "jsonl";
  path: string;
  workspaceId: string;
}

export const AGENT_CONFIG_DIR_REL = ".serai";
/**
 * Legacy machine-wide token file. Before surface-aware identity (one agent per
 * machine) every surface read and wrote this single file, so whichever harness
 * enrolled first owned the identity and a second surface (e.g. Claude Code on a
 * box Codex had already wired) silently resolved the *first* agent's token. We
 * keep reading it as a fallback so existing single-surface installs keep working
 * until they re-enroll, but new writes go to a per-surface file.
 */
export const AGENT_CONFIG_FILE = "agent.json";
const warnedDivergentEnrollmentPairs = new Set<string>();

export function agentConfigDir(homeDir: string): string {
  return join(homeDir, AGENT_CONFIG_DIR_REL);
}

/**
 * Per-surface token filename. `agent.<surface>.json` so Codex, Claude Code,
 * Cursor, Hermes... each keep a distinct identity on the same machine. Surface
 * is slugged defensively (it originates from a `--surface` flag) so it can never
 * escape the `.serai` dir. Omitting `surface` yields the legacy `agent.json`.
 */
export function agentConfigFileName(surface?: string): string {
  // Surfaces are a known enum (codex, claude-code, cursor, hermes, ...); dots and
  // slashes are stripped so the surface can never alter the filename shape or
  // escape the `.serai` dir.
  const slug = surface?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug ? `agent.${slug}.json` : AGENT_CONFIG_FILE;
}

export function agentConfigPath(homeDir: string, surface?: string): string {
  return join(homeDir, AGENT_CONFIG_DIR_REL, agentConfigFileName(surface));
}

function readAgentConfigFile(path: string): AgentConfig | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<AgentConfig>;
    if (typeof record.token !== "string" || !record.token) return undefined;
    if (typeof record.agentId !== "string" || !record.agentId) return undefined;
    if (typeof record.enrollmentId !== "string" || !record.enrollmentId) return undefined;
    return record as AgentConfig;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the cached agent config for a surface. Preference order:
 *   1. the surface-specific file (`agent.<surface>.json`);
 *   2. the legacy `agent.json` — but ONLY when it belongs to this surface (or is
 *      unlabeled). This is the crux: it lets a pre-existing single-surface install
 *      keep working without re-enrolling, while refusing to hand a *different*
 *      surface the first agent's identity (the bug this whole change fixes).
 * With no `surface` the legacy file is read directly (back-compat for callers
 * that don't know their surface, e.g. "is anything connected" checks).
 */
export function readAgentConfig(homeDir: string, surface?: string): AgentConfig | undefined {
  if (!surface) return readAgentConfigFile(agentConfigPath(homeDir));
  const direct = readAgentConfigFile(agentConfigPath(homeDir, surface));
  if (direct) return direct;
  const legacy = readAgentConfigFile(agentConfigPath(homeDir));
  if (legacy && (!legacy.surface || legacy.surface === surface)) return legacy;
  return undefined;
}

export function readAgentTokenFromConfig(homeDir: string, surface?: string): string | undefined {
  return readAgentConfig(homeDir, surface)?.token;
}

export function writeAgentConfig(homeDir: string, record: AgentConfig, surface?: string): void {
  // New writes always land in a per-surface file. Derive the target from the
  // explicit surface arg, else the record's own surface — never the legacy path.
  const filePath = agentConfigPath(homeDir, surface ?? record.surface);
  writePrivateConfigFile(filePath, `${JSON.stringify(withLocalStoreForWrite(filePath, record), null, 2)}\n`);
}

/**
 * The `localStore` an identity write ends up with (#235). Enrollment and join build a fresh
 * identity object that knows nothing about the store record, so a rewrite used to drop it and put
 * the surface's hooks back on the no-backend path until the next `hub connect`.
 *
 * - No `localStore` key on the incoming object: the record already in the TARGET file is carried
 *   forward, re-validated (an invalid or non-canonical one is dropped, never copied) and only
 *   while the hub is unchanged: a different `hubUrl` is a different backend. A new token or agent
 *   on the same hub keeps it; the binding-workspace match in `scopedLocalStoreEnv` stays the guard.
 * - A `localStore` key, even `undefined`, is the writer's own decision and is validated the same
 *   way; nothing is taken from disk.
 *
 * This never creates a record: only `recordScopedLocalStore` does, and its drop (a hosted connect
 * or join) runs after the identity write, so it wins. Another surface's file and the legacy
 * `agent.json` are never consulted.
 */
function withLocalStoreForWrite(filePath: string, record: AgentConfig): AgentConfig {
  const { localStore: given, ...identity } = record;
  let store: ScopedLocalStore | undefined;
  if (Object.hasOwn(record, "localStore")) {
    store = parseScopedLocalStore(given);
  } else {
    const existing = readAgentConfigFile(filePath);
    store = existing && existing.hubUrl === record.hubUrl ? parseScopedLocalStore(existing.localStore) : undefined;
  }
  return store ? { ...identity, localStore: store } : identity;
}

export function deleteAgentConfig(homeDir: string, surface?: string): boolean {
  const filePath = agentConfigPath(homeDir, surface);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  return true;
}

function parseScopedLocalStore(value: unknown): ScopedLocalStore | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<Record<keyof ScopedLocalStore, unknown>>;
  if (record.mode !== "sqlite" && record.mode !== "jsonl") return undefined;
  if (!isCanonicalStorePath(record.path)) return undefined;
  if (typeof record.workspaceId !== "string" || !record.workspaceId.trim()) return undefined;
  return { mode: record.mode, path: record.path, workspaceId: record.workspaceId.trim() };
}

/**
 * The record is used verbatim as `SERAI_STORE_PATH`, with no expansion of any kind, so only the
 * exact shape `hub connect` writes (`resolve()` output) is accepted: absolute and already
 * normalized. `~/x`, `$HOME/x`, a relative path, `..` or `.` segments and NUL bytes all read as
 * "no record", which leaves the hook on its fail-closed no-backend path.
 */
function isCanonicalStorePath(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0") && isAbsolute(value) && resolve(value) === value;
}

/**
 * Store env for a recorded local store, or undefined unless the binding names the recorded
 * workspace. A binding without a workspace never matches. jsonl is selected by path alone because
 * `SERAI_STORE_MODE=jsonl` is not an explicit mode in the store runtime.
 */
export function scopedLocalStoreEnv(
  record: unknown,
  bindingWorkspace: string | undefined
): { SERAI_STORE_MODE?: "sqlite"; SERAI_STORE_PATH: string } | undefined {
  const store = parseScopedLocalStore(record);
  const workspace = bindingWorkspace?.trim();
  if (!store || !workspace || store.workspaceId !== workspace) return undefined;
  return store.mode === "sqlite"
    ? { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: store.path }
    : { SERAI_STORE_PATH: store.path };
}

/**
 * The hub launcher's backend check, plus one stricter rule: any explicit `SERAI_STORE_MODE` is
 * the process's own store choice. A record must never be combined with it (a jsonl path under an
 * inherited `sqlite` mode would open the journal as a database), so the process keeps whatever
 * its own env selects, including the runtime's "sqlite requires SERAI_STORE_PATH" refusal.
 */
function processHasWorkspaceBackend(env: NodeJS.ProcessEnv): boolean {
  if (env.SERAI_RUNTIME_MODE === "demo") return true;
  if (env.SERAI_STORE_PATH?.trim()) return true;
  if (env.SERAI_STORE_MODE?.trim()) return true;
  const supabaseUrl = env.SUPABASE_URL?.trim() || env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  return Boolean(supabaseUrl && env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

/**
 * Set by the hub launcher next to the store env it filled from a record, naming the workspace it
 * matched. The launcher finds its binding from the process cwd, the hook from the payload cwd; if
 * they name different workspaces the launcher's store env is withdrawn here.
 */
export const SCOPED_STORE_WORKSPACE_ENV = "SERAI_SCOPED_STORE_WORKSPACE";

/**
 * Whether the store env is exactly what the launcher writes for `fill`. The launcher only runs
 * with no `SERAI_STORE_PATH` and no non-blank `SERAI_STORE_MODE` in the process, then sets the
 * path verbatim and the mode only for sqlite. Any other store env is the caller's own export.
 */
function storeEnvIsLauncherFill(
  env: NodeJS.ProcessEnv,
  fill: { SERAI_STORE_MODE?: "sqlite"; SERAI_STORE_PATH: string } | undefined
): boolean {
  if (!fill || env.SERAI_STORE_PATH !== fill.SERAI_STORE_PATH) return false;
  return fill.SERAI_STORE_MODE ? env.SERAI_STORE_MODE === fill.SERAI_STORE_MODE : !env.SERAI_STORE_MODE?.trim();
}

/**
 * Fill `env` from the surface's recorded local store for a hook in a bound repo. A no-op when
 * the process already has a backend, the surface has no record, or the workspaces differ.
 *
 * Returns true only when the store env now in `env` is this surface's recorded store for
 * `bindingWorkspace`, whether this call or the launcher put it there.
 *
 * The marker is always removed, and it is the launcher's signature only together with the store
 * env the launcher would have written: what this surface's valid record yields for the marker's
 * workspace. Only that env is withdrawn when the binding names another workspace. A marker next
 * to any other store env (an exported path or mode, an identity file that is not valid, a record
 * rewritten since, no surface to read a record for) proves nothing, so the env stays as the
 * process's own backend and the record is not applied.
 */
export function applyScopedLocalStore(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  surface: string | undefined,
  bindingWorkspace: string | undefined
): boolean {
  const launcherWorkspace = env[SCOPED_STORE_WORKSPACE_ENV]?.trim();
  if (launcherWorkspace !== undefined) delete env[SCOPED_STORE_WORKSPACE_ENV];
  const hasSurface = Boolean(surface?.trim());
  // Read at most once, and not at all for a process that has its own backend and no marker.
  let record: unknown;
  let recordRead = false;
  const readRecord = (): unknown => {
    if (!recordRead) {
      record = hasSurface ? readAgentConfigFile(agentConfigPath(homeDir, surface))?.localStore : undefined;
      recordRead = true;
    }
    return record;
  };
  // The launcher only ever writes a non-empty workspace; an empty marker is not its signature.
  if (launcherWorkspace) {
    const fill = scopedLocalStoreEnv(readRecord(), launcherWorkspace);
    if (storeEnvIsLauncherFill(env, fill)) {
      if (launcherWorkspace === bindingWorkspace?.trim()) return true;
      if (fill?.SERAI_STORE_MODE) delete env.SERAI_STORE_MODE;
      delete env.SERAI_STORE_PATH;
    }
  }
  if (!hasSurface || processHasWorkspaceBackend(env)) return false;
  const scoped = scopedLocalStoreEnv(readRecord(), bindingWorkspace);
  if (!scoped) return false;
  Object.assign(env, scoped);
  return true;
}

/**
 * Verbs that choose, replace or drop the backend themselves, plus `mcp` (`hub mcp serve` resolves
 * its binding from the root the server pins, under its own rule in `mcp-serve.ts`). They keep
 * exactly the env they were started with.
 */
const PLAIN_VERB_SCOPED_STORE_EXEMPT = new Set(["connect", "init", "join", "disconnect", "mcp"]);

/**
 * `hub vault connect` is the space form of `vault:connect`, a plain verb that writes a context
 * source to the store; only its subcommand shares a name with the exempt top-level `connect`.
 * It is excused only in command position (the first two arguments), so a flag value spelled
 * `vault` in front of a top-level `connect`, or flags before the topic, keep the exemption.
 */
function isTopicSubcommandInCommandPosition(args: readonly string[], index: number): boolean {
  return index === 3 && args[2] === "vault" && args[3] === "connect";
}

/**
 * The value of a flag this function parses itself (`--surface`, `--projectRoot`) is not a verb:
 * `mcp` is a valid surface, and a bound directory may be named like an exempt verb. Any other
 * flag's value keeps the context-free exemption, since what it means is not known here.
 */
function isValueOfParsedFlag(args: readonly string[], index: number): boolean {
  return args[index - 1] === "--surface" || args[index - 1] === "--projectRoot";
}

/**
 * `--name value` or `--name=value`. A flag that is present without a usable value, or present
 * more than once, is `invalid`: oclif keeps the LAST occurrence, so guessing one here could read
 * another surface's record than the one the verb then runs as.
 */
function plainVerbFlag(args: readonly string[], name: string): { value?: string; invalid?: true } {
  let found: { value?: string; invalid?: true } | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    let occurrence: { value?: string; invalid?: true } | undefined;
    if (token === name) {
      const value = args[index + 1];
      occurrence = value !== undefined && !value.startsWith("-") && value.trim() ? { value } : { invalid: true };
    } else if (token.startsWith(`${name}=`)) {
      const value = token.slice(name.length + 1);
      occurrence = value.trim() ? { value } : { invalid: true };
    }
    if (!occurrence) continue;
    if (found) return { invalid: true };
    found = occurrence;
  }
  return found ?? {};
}

/**
 * Issue #330: the scoped local store for a PLAIN verb (`hub session-start --surface <s> --json`,
 * `hub doctor`, `hub memory`, ...). Hooks and `hub mcp serve` already found a connected local
 * store with no `SERAI_STORE_*` env; a plain verb did not, so the documented bootstrap command
 * failed with `unknown_workspace` on a local install unless the user exported the env by hand.
 *
 * Same rule as the hook (`applyScopedLocalStore`), nothing wider: the process has no backend of
 * its own, the surface has a valid identity with a canonical record, and the repo binding names
 * the recorded workspace. The repository supplies only that workspace as a match key.
 *
 * It runs before flags are parsed (the runtime store is built at import time), so argv is read
 * directly and every doubt selects nothing, which is the behaviour before this existed:
 * - The surface is an explicit `--surface`, else the one the harness stamped on the process
 *   (`detectInvokingSurface`). A bare terminal has neither and gets no record: which identity a
 *   surface-less human invocation should borrow is not decided here.
 * - The binding comes from `--projectRoot` when given, else the working directory, as scope
 *   resolution does.
 * - A present flag without a value, a repeated flag, a flag after a bare `--`, and the exempt
 *   verbs select nothing. A command in the first argument establishes the top-level verb, so
 *   later flag values and subcommands never exempt it. With leading flags, the verb scan stays
 *   conservative because this function does not know the arity of every CLI flag. Two exceptions,
 *   before `--` only: `hub vault connect` in command position is
 *   the vault verb, not the top-level connect (`isTopicSubcommandInCommandPosition`), and the
 *   values of the two flags parsed here are not verbs (`isValueOfParsedFlag`).
 * - A record whose file is gone selects nothing: opening a missing SQLite store throws while the
 *   module loads, which would replace a structured problem with a stack trace for every verb.
 */
let plainVerbStoreSelectionMissingSurface = false;

/**
 * I330-2: whether the last {@link applyPlainVerbScopedLocalStore} call in this process selected no
 * store because the command named no surface (no `--surface`, no harness marker). Scope is never
 * borrowed from another surface's record; the unset-store problems use this to say that no store
 * was selected and to name `--surface`. Process-local on purpose: an environment variable would
 * be inherited by child processes that made no such selection.
 */
export function plainVerbStoreSelectionMissedSurface(): boolean {
  return plainVerbStoreSelectionMissingSurface;
}

export function applyPlainVerbScopedLocalStore(input: {
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  cwd: string;
  homeDir: string;
}): boolean {
  plainVerbStoreSelectionMissingSurface = false;
  const { env, homeDir } = input;
  const terminator = input.argv.indexOf("--");
  const args = terminator >= 0 ? input.argv.slice(0, terminator) : input.argv;
  const first = input.argv[2];
  const commandInFirstPosition = first !== undefined && !first.startsWith("-");
  // With leading flags the fallback scan reads the whole argv: oclif can make the first token
  // after `--` the command (`hub --surface mcp -- connect`), so it must remain exempt.
  // The two excuses apply only before `--`, where this function also reads its flags.
  if (commandInFirstPosition ? PLAIN_VERB_SCOPED_STORE_EXEMPT.has(first) : input.argv.some((token, index) =>
    PLAIN_VERB_SCOPED_STORE_EXEMPT.has(token)
    && !(index < args.length && (isTopicSubcommandInCommandPosition(args, index) || isValueOfParsedFlag(args, index))))) {
    return false;
  }
  if (env[SCOPED_STORE_WORKSPACE_ENV] === undefined && processHasWorkspaceBackend(env)) return false;
  const surfaceFlag = plainVerbFlag(args, "--surface");
  const rootFlag = plainVerbFlag(args, "--projectRoot");
  if (surfaceFlag.invalid || rootFlag.invalid) return false;
  const surface = surfaceFlag.value ?? detectInvokingSurface(env);
  if (!surface) {
    // A bare terminal command can explain how to select its recorded store. Once `--` delegates
    // parsing to another command, this launcher cannot safely classify the missing surface.
    plainVerbStoreSelectionMissingSurface = terminator < 0;
    return false;
  }
  const binding = resolveRepoBinding(rootFlag.value ? resolve(input.cwd, rootFlag.value) : input.cwd, homeDir, { env });
  const workspace = binding.state === "bound" ? binding.config?.workspace : undefined;
  const fill = scopedLocalStoreEnv(readAgentConfigFile(agentConfigPath(homeDir, surface))?.localStore, workspace);
  if (fill && !existsSync(fill.SERAI_STORE_PATH)) return false;
  if (!applyScopedLocalStore(env, homeDir, surface, workspace)) return false;
  // Mark the fill exactly as the launcher marks its own (the workspace it matched), so a hook
  // check later in this process, or a child started in another repo, withdraws it when its
  // binding names a different workspace instead of inheriting it as an exported backend. A
  // `true` above always means the store env is this surface's record for `workspace`.
  env[SCOPED_STORE_WORKSPACE_ENV] = workspace!.trim();
  return true;
}

function rewriteLocalStore(
  homeDir: string,
  surface: string,
  next: (current: ScopedLocalStore | undefined) => ScopedLocalStore | undefined
): void {
  const filePath = agentConfigPath(homeDir, surface);
  const config = readAgentConfigFile(filePath);
  if (!config) return;
  const current = parseScopedLocalStore(config.localStore);
  const updated = next(current);
  if (updated === undefined && config.localStore === undefined) return;
  if (updated && current && JSON.stringify(updated) === JSON.stringify(current)) return;
  const { localStore: _previous, ...rest } = config;
  writePrivateConfigFile(filePath, `${JSON.stringify(updated ? { ...rest, localStore: updated } : rest, null, 2)}\n`);
}

/**
 * Record (or, with `store` undefined, drop) the local store on each surface identity that
 * already exists. Connect calls this after binding the repo; it never creates an identity file.
 * The record belongs to the identity, not to one repo: other repos bound to the same local
 * workspace share it, so a plain `hub disconnect` keeps it (the removed binding already stops
 * that repo from matching) and `--purge` removes it with the identity file.
 */
export function recordScopedLocalStore(homeDir: string, surfaces: readonly string[], store: ScopedLocalStore | undefined): void {
  const parsed = parseScopedLocalStore(store);
  for (const surface of surfaces) rewriteLocalStore(homeDir, surface, () => parsed);
}


/**
 * `hub disconnect --purge` reaps agent staging orphans REGARDLESS of age, so it must be
 * narrowed to the agent stem: its directory (`~/.serai`) is also the harness manifest's
 * staging directory, and a stem-blind age-zero sweep would unlink a concurrent
 * `writeInstalled`'s in-flight staging file and report an agent credential removed when the
 * only thing reaped belonged to another writer.
 */
export function purgeAgentConfigStaging(homeDir: string): string[] {
  return sweepPrivateStagingFiles(agentConfigDir(homeDir), { olderThanMs: 0, stems: ["agent.json"] });
}

/**
 * Every cached identity on this machine: the legacy `agent.json` plus each
 * `agent.<surface>.json`. Used by `hub disconnect --purge` to revoke and remove
 * all of them, and by "is anything connected" checks.
 */
export function listAgentConfigs(homeDir: string): { surface?: string; path: string; config: AgentConfig }[] {
  const dir = agentConfigDir(homeDir);
  if (!existsSync(dir)) return [];
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  const out: { surface?: string; path: string; config: AgentConfig }[] = [];
  for (const name of entries) {
    const match = /^agent(?:\.([a-z0-9._-]+))?\.json$/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    const config = readAgentConfigFile(path);
    if (config) out.push({ surface: match[1], path, config });
  }
  return out;
}

export function agentConfigMode(homeDir: string, surface?: string): number | undefined {
  const filePath = agentConfigPath(homeDir, surface);
  if (!existsSync(filePath)) return undefined;
  try { return statSync(filePath).mode & 0o777; } catch { return undefined; }
}

export function agentConfigDirMode(homeDir: string): number | undefined {
  const dirPath = agentConfigDir(homeDir);
  if (!existsSync(dirPath)) return undefined;
  try { return statSync(dirPath).mode & 0o777; } catch { return undefined; }
}

/**
 * Resolve the durable agent token from the standard sources, in priority order:
 *   1. `SERAI_AGENT_TOKEN` env var (MCP / headless / testing)
 *   2. the requested surface's enrollment, or the newest per-surface enrollment
 *      when no surface is known;
 *   3. legacy `~/.serai/agent.json` only when no per-surface enrollment exists.
 *
 * Callers that also need to honor `SERAI_HUB_TOKEN` (the short-lived JWT path)
 * should check that first themselves — this helper resolves *agent* identity.
 */
export function resolvePersistedAgentToken(homeDir: string, surface?: string): string | undefined {
  if (surface) return readAgentTokenFromConfig(homeDir, surface);
  const perSurface = listAgentConfigs(homeDir)
    .filter((entry) => entry.surface !== undefined)
    .sort((left, right) => {
      const leftCreatedAt = Date.parse(left.config.createdAt);
      const rightCreatedAt = Date.parse(right.config.createdAt);
      const leftTimestamp = Number.isFinite(leftCreatedAt) ? leftCreatedAt : statSync(left.path).mtimeMs;
      const rightTimestamp = Number.isFinite(rightCreatedAt) ? rightCreatedAt : statSync(right.path).mtimeMs;
      return rightTimestamp - leftTimestamp || left.path.localeCompare(right.path);
    });
  const legacy = readAgentConfig(homeDir);
  const selected = perSurface[0];
  if (!selected) return legacy?.token;
  if (legacy && legacy.agentId !== selected.config.agentId) {
    const legacyPath = agentConfigPath(homeDir);
    const warningKey = `${legacyPath}\0${selected.path}`;
    if (!warnedDivergentEnrollmentPairs.has(warningKey)) {
      warnedDivergentEnrollmentPairs.add(warningKey);
      console.error(
        `Serai found divergent agent enrollments in ${legacyPath} and ${selected.path}; using ${selected.path} (newest per-surface enrollment).`
      );
    }
  }
  return selected.config.token;
}

export function resolveAgentToken(homeDir: string, surface?: string): string | undefined {
  const fromEnv = process.env.SERAI_AGENT_TOKEN?.trim();
  return fromEnv || resolvePersistedAgentToken(homeDir, surface);
}

export function defaultHubUrl(): string {
  return (
    process.env.SERAI_HUB_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim() ||
    "https://app.serai.run"
  );
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return left === right;
  }
}

/**
 * The hub a join may contact when its agent token exists only in the process environment.
 *
 * A stored identity records the hub it was minted for, and its token goes nowhere else. A token
 * that only came from `SERAI_AGENT_TOKEN` records no origin, so the environment is all that names
 * its destination, and only a variable that exists to name the hub may do that. `SERAI_HUB_URL`
 * is that variable. `NEXT_PUBLIC_APP_URL` is a web-app setting that many unrelated projects
 * export; `defaultHubUrl()` still honours it for display and for stored identities, but it never
 * chooses where an environment-only token is sent. So the enrollment's hub is used unless
 * `NEXT_PUBLIC_APP_URL` is what names it, in which case the answer is `SERAI_HUB_URL` when set
 * and the default hub otherwise.
 */
export function hubUrlForEnvOnlyToken(enrollmentHubUrl?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.SERAI_HUB_URL?.trim();
  const ambient = env.NEXT_PUBLIC_APP_URL?.trim();
  const candidate = enrollmentHubUrl?.trim();
  if (candidate && !(ambient && sameOrigin(candidate, ambient))) return candidate;
  return explicit || "https://app.serai.run";
}

export function buildClaimUrl(hubUrl: string, claimCode: string): string {
  const trimmed = hubUrl.replace(/\/+$/, "");
  return `${trimmed}/agents#code=${encodeURIComponent(claimCode)}`;
}

/**
 * Resolve the ambient project marker for the repository containing `startDir`.
 * The walk is strictly bounded by the nearest git root: a parent checkout (or
 * `~/.serai/config.json`) can never activate a nested/unrelated repository, and
 * loose non-git directories have no ambient project authority.
 */
export function findProjectConfigPath(startDir: string): string | undefined {
  const repoRoot = findGitRoot(resolve(startDir));
  if (!repoRoot) return undefined;
  let current = resolve(startDir);
  // 64 levels is far more than any sane checkout — guards against symlink loops.
  for (let i = 0; i < 64; i += 1) {
    const candidate = join(current, ".serai", "config.json");
    if (existsSync(candidate)) return candidate;
    if (current === repoRoot) return undefined;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Per-repo project binding shape (`.serai/config.json`, written by `hub init`/`connect`).
 * Workspace is optional (the agent token resolves it when omitted); project is required.
 */
export interface HubInitConfig {
  workspace?: string;
  project: string;
  schemaVersion: number;
  localStore?: { mode: "sqlite" };
}

/** Parse a `.serai/config.json` binding file, tolerant of partial/legacy shapes. */
export function readHubInitConfig(filePath: string): HubInitConfig | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<HubInitConfig>;
    const project = typeof record.project === "string" ? record.project.trim() : "";
    if (!project) return undefined;
    const workspace = typeof record.workspace === "string" ? record.workspace.trim() : "";
    return {
      workspace: workspace || undefined,
      project,
      schemaVersion: Number(record.schemaVersion ?? 1),
      ...(record.localStore?.mode === "sqlite" ? { localStore: { mode: "sqlite" as const } } : {})
    };
  } catch {
    return undefined;
  }
}

/** Resolve the project binding for the repo enclosing `cwd`, if any. */
export function projectBindingFromCwd(cwd: string): HubInitConfig | undefined {
  const configPath = findProjectConfigPath(cwd);
  return configPath ? readHubInitConfig(configPath) : undefined;
}

export type RepoBindingState = "bound" | "unbound" | "bypassed";

export interface RepoBinding {
  state: RepoBindingState;
  config?: HubInitConfig;
  root: string;
  tokenPresent: boolean;
  insideGitRepo: boolean;
  reason: "config" | "bypass-marker" | "no-config-in-repo" | "no-binding";
}

export interface RepoUnboundScope {
  code: "repo_unbound";
  reason: RepoBinding["reason"];
  root: string;
  tokenPresent: boolean;
  insideGitRepo: boolean;
  hint: string;
}

export type RepoScopeDecision =
  | { kind: "bound"; binding: RepoBinding; workspace?: string; project: string }
  | { kind: "unbound"; binding: RepoBinding; unbound?: RepoUnboundScope }
  | { kind: "bypassed"; binding: RepoBinding };


export function insideGitRepo(cwd: string): { inside: boolean; root: string } {
  const root = findGitRoot(cwd);
  return root ? { inside: true, root } : { inside: false, root: cwd };
}

/**
 * Verbs that must keep working on an unbound repo and are therefore exempt from the
 * `repo_unbound` short-circuit in `resolveAuthenticatedScope`. These are identity,
 * onboarding, diagnostics, and local artifact verbs: they establish or remove a
 * binding, repair surface wiring, return the static bootstrap contract, or inspect /
 * write only local skill files. None reads or records governed workspace/project
 * state, so exempting them cannot turn a durable identity token into ambient scope.
 * Governed verbs (context, invoke-tool, approval, memory, worklog, session-start,
 * hook-*) are intentionally NOT here.
 */
export const REPO_UNBOUND_EXEMPT_COMMANDS: ReadonlySet<string> = new Set([
  "connect",
  "init",
  "disconnect",
  "doctor",
  "update",
  "identify-agent",
  "hub-token",
  "enroll",
  "claim-code",
  "commands",
  "agent-first",
  "onboard",
  "skill-install",
  "skill-validate",
  "help"
]);

/**
 * Commands whose result depends only on static contracts or local files, and which therefore skip
 * scoped authentication entirely. Membership is a real claim about the handler: none of these reads
 * or writes a workspace, project, actor, receipt, or the runtime store. `update` qualifies — it
 * reconciles harness files from the repo into the home directory — and needs the exemption most
 * exactly where authentication is unavailable: a machine with no durable agent token whose harness
 * wiring is the thing that has to be repaired.
 */
export const LOCAL_UNSCOPED_COMMANDS: ReadonlySet<string> = new Set([
  "agent-first",
  "onboard",
  "skill-install",
  "skill-validate",
  "update"
]);


export function commandExemptFromRepoUnbound(command: string): boolean {
  return REPO_UNBOUND_EXEMPT_COMMANDS.has(command);
}

function durableAgentTokenPresent(homeDir: string): boolean {
  return listAgentConfigs(homeDir).length > 0;
}

export function resolveRepoBinding(
  cwd: string,
  home: string,
  opts: { env?: NodeJS.ProcessEnv } = {}
): RepoBinding {
  const env = opts.env ?? process.env;
  const repo = insideGitRepo(cwd);
  const tokenPresent = durableAgentTokenPresent(home);
  const bypass = findBypassMarker(cwd, env, home);
  if (bypass !== undefined) {
    return {
      state: "bypassed",
      root: repo.root,
      tokenPresent,
      insideGitRepo: repo.inside,
      reason: "bypass-marker"
    };
  }
  if (repo.inside) {
    const configPath = findProjectConfigPath(cwd);
    const config = configPath ? readHubInitConfig(configPath) : undefined;
    if (config) {
      return {
        state: "bound",
        config,
        root: repo.root,
        tokenPresent,
        insideGitRepo: true,
        reason: "config"
      };
    }
    return {
      state: "unbound",
      root: repo.root,
      tokenPresent,
      insideGitRepo: true,
      reason: "no-config-in-repo"
    };
  }
  return {
    state: "unbound",
    root: resolve(cwd),
    tokenPresent,
    insideGitRepo: false,
    reason: "no-binding"
  };
}

// --- Flag provenance (reads process.argv directly; identical across the oclif `hub`
// CLI and the slim `hub-hook` bin, since both receive the same baked hook args). ----
// Only tokens before a bare `--` count: both parsers stop reading flags there, so a flag-shaped
// operand behind it is data and must never be reported as a scope the caller chose. Same rule as
// `flagWasProvided` in dispatch/helpers.ts and `applyPlainVerbScopedLocalStore` above.
export function flagWasProvided(name: string): boolean {
  const argv = process.argv.slice(2);
  const terminator = argv.indexOf("--");
  return (terminator < 0 ? argv : argv.slice(0, terminator))
    .some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

export function surfaceFlagWasProvided(): boolean {
  return flagWasProvided("surface");
}

export function projectFlagWasProvided(): boolean {
  return flagWasProvided("project");
}

export function workspaceFlagWasProvided(): boolean {
  return flagWasProvided("workspace");
}

export function actorFlagWasProvided(): boolean {
  return flagWasProvided("actor");
}


export const ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV = "SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO";

function envFlagEnabled(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true";
}

function bindingTargetsDemoScope(binding: HubInitConfig): boolean {
  const workspaceLooksDemo = !binding.workspace || binding.workspace.startsWith("ws_");
  const projectLooksDemo = binding.project.startsWith("proj_");
  return workspaceLooksDemo && projectLooksDemo;
}

function demoScopeAllowedInBoundRepo(env: NodeJS.ProcessEnv = process.env): boolean {
  // Vitest sets NODE_ENV=test; keep fixture-heavy CLI tests on the deterministic
  // demo dataset without making a live connected repo default to ws_demo.
  return env.NODE_ENV === "test" || envFlagEnabled(env[ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV]);
}

export function shouldIgnoreBindingInDemoMode(
  binding: HubInitConfig,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.SERAI_RUNTIME_MODE !== "demo") return false;
  if (bindingTargetsDemoScope(binding)) return false;
  return demoScopeAllowedInBoundRepo(env);
}

function stringFlag(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function explicitDemoScopeWasRequested(flags: Record<string, unknown>): boolean {
  const workspace = stringFlag(flags.workspace);
  const project = stringFlag(flags.project);
  return (
    (workspaceFlagWasProvided() && !!workspace?.startsWith("ws_")) ||
    (projectFlagWasProvided() && !!project?.startsWith("proj_"))
  );
}

export function repoUnboundCopy(reason: RepoBinding["reason"]): { message: string; hint: string } {
  if (reason === "bypass-marker") {
    return {
      message: "Serai is bypassed for this directory.",
      // Names what to look at. This hint is printed by `hub doctor` too, so "inspect it with
      // `hub doctor`" alone sent the reader back to the command that had just said it.
      hint: "A granted .serai-bypass marker or SERAI_BYPASS=1 disables governance here. Check whether SERAI_BYPASS is set in this shell, and look for a .serai-bypass file in this directory or a parent directory up to your home directory (its grant is recorded in ~/.serai/bypass.json); `hub doctor --json` reports the active source and marker path under `bypass`. Remove the marker or unset SERAI_BYPASS to restore governance."
    };
  }
  return {
    message: "This directory isn't a Serai project.",
    hint: "This directory isn't a Serai project. Run `hub connect` to govern it, or `hub connect --never` to silence Serai here."
  };
}

function repoUnboundScope(binding: RepoBinding): RepoUnboundScope {
  return {
    code: "repo_unbound",
    reason: binding.reason,
    root: binding.root,
    tokenPresent: binding.tokenPresent,
    insideGitRepo: binding.insideGitRepo,
    hint: repoUnboundCopy(binding.reason).hint
  };
}

export function repoBindingIsUnbound(
  _flags: Record<string, unknown>,
  cwd: string,
  home: string,
  opts: { env?: NodeJS.ProcessEnv } = {}
): RepoBinding | undefined {
  const env = opts.env ?? process.env;
  const binding = resolveRepoBinding(cwd, home, { env });
  if (binding.state !== "unbound") return undefined;
  // Demo fixtures deliberately exercise explicit synthetic scopes without
  // creating git-bound config. Production has no flag-based escape hatch.
  if (env.SERAI_RUNTIME_MODE === "demo") return undefined;
  return binding;
}

export function resolveScopeDecision(
  flags: Record<string, unknown>,
  cwd: string,
  home: string,
  opts: { env?: NodeJS.ProcessEnv } = {}
): RepoScopeDecision {
  const env = opts.env ?? process.env;
  const binding = resolveRepoBinding(cwd, home, { env });
  if (binding.state === "bypassed") return { kind: "bypassed", binding };
  if (binding.state === "unbound") {
    return { kind: "unbound", binding, unbound: repoBindingIsUnbound(flags, cwd, home, { env }) ? repoUnboundScope(binding) : undefined };
  }
  const config = binding.config!;
  return { kind: "bound", binding, workspace: config.workspace, project: config.project };
}

function assertDemoScopeAllowedForBinding(flags: Record<string, unknown>, binding: HubInitConfig): void {
  if (process.env.SERAI_RUNTIME_MODE !== "demo") return;
  if (bindingTargetsDemoScope(binding)) return;
  if (demoScopeAllowedInBoundRepo()) return;
  if (!explicitDemoScopeWasRequested(flags)) return;

  throw new Error(
    [
      "Refusing demo scope in a repo bound to a live Serai workspace/project.",
      `Repo binding: workspace ${binding.workspace ?? "(token-resolved)"}, project ${binding.project}.`,
      "Drop --workspace/--project to use the repo binding, pass --global to ignore repo binding,",
      `or set ${ALLOW_DEMO_SCOPE_IN_BOUND_REPO_ENV}=1 for an explicit fixture smoke.`
    ].join(" ")
  );
}

/**
 * The CLI's default runtime scope when neither --workspace/--project nor an agent
 * token resolves one. These ARE the oclif `--workspace`/`--project` flag defaults
 * (index.ts references these constants) — a single source of truth so the slim
 * `hub-hook` bin, which parses argv itself instead of going through oclif, defaults
 * identically. In demo mode they alias to the seeded demo scope; in production they
 * fall through to the fail-closed empty-store path (an agent token overrides them;
 * dogfood-recon R3).
 */
export const DEFAULT_WORKSPACE_FLAG = "ws_demo";
export const DEFAULT_PROJECT_FLAG = "proj_serai";

/**
 * Apply the oclif `--workspace`/`--project` flag defaults to a raw flag bag. The
 * oclif `hub` CLI gets these from the flag definitions; the slim `hub-hook` bin
 * calls this to match, because `resolveAuthenticatedScope` reads
 * `String(flags.workspace)` and an absent value would otherwise stringify to the
 * literal "undefined". --actor has no default by design (P0.R1: resolve from
 * --surface, never silently attribute the session to a fixed actor).
 */
export function applyScopeFlagDefaults(flags: Record<string, unknown>): Record<string, unknown> {
  return {
    ...flags,
    workspace: flags.workspace ?? DEFAULT_WORKSPACE_FLAG,
    project: flags.project ?? DEFAULT_PROJECT_FLAG
  };
}

/**
 * Apply the repository-local project binding (`.serai/config.json`) as the
 * default workspace/project when the caller passed neither flag nor `--global`.
 * Home config is management state only and is never ambient project authority.
 */
export function applyProjectBindingDefault(flags: Record<string, unknown>): Record<string, unknown> {
  if (flags.global === true) return flags;
  const cwd = flags.projectRoot ? String(flags.projectRoot) : process.cwd();
  const home = flags.homeDir ? String(flags.homeDir) : homedir();
  const decision = resolveScopeDecision(flags, cwd, home);
  if (decision.kind !== "bound") return flags;
  const binding = decision.binding.config!;
  assertDemoScopeAllowedForBinding(flags, binding);
  if (shouldIgnoreBindingInDemoMode(binding)) return flags;
  return {
    ...flags,
    ...(binding.workspace && !workspaceFlagWasProvided() ? { workspace: binding.workspace } : {}),
    ...(!projectFlagWasProvided() ? { project: binding.project } : {})
  };
}

/**
 * Walk up from `startDir` looking for a `.git` entry (a directory in normal
 * checkouts, a file in worktrees/submodules) and return the containing dir.
 * Project-level writes (repo binding, AGENTS.md/CLAUDE.md memory blocks) must
 * land at the repo root, not wherever the process happened to start — a
 * `pnpm --filter` invocation runs with cwd inside the package, and a binding
 * planted there shadows the root one for every later command (dogfood F1).
 */
const IPV4_LABEL = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Human-stable machine label for enrollment identity (display name, actor
 * label). `os.hostname()` can resolve to the DHCP-assigned LAN IP (dogfood F5:
 * the display name became "Agent (<LAN IP>, codex)"), which is neither stable nor
 * recognizable. Fall back to `<username>-<platform>` whenever the hostname is
 * IP-shaped (v4 dotted quad or anything containing a v6 colon) or empty.
 */
export function resolveMachineLabel(rawHostname: string = hostname()): string {
  const trimmed = rawHostname.trim();
  if (!trimmed || IPV4_LABEL.test(trimmed) || trimmed.includes(":")) {
    return `${userInfo().username}-${platform()}`;
  }
  return trimmed;
}

export function findGitRoot(startDir: string): string | undefined {
  let current = startDir;
  for (let i = 0; i < 64; i += 1) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * Resolve the primary checkout behind a linked Git worktree without spawning Git.
 * Linked worktrees carry a `.git` file whose gitdir owns a `commondir` pointer back
 * to the primary checkout's `.git` directory. Submodules do not carry that
 * `commondir`, so they deliberately remain independent repositories.
 */
function linkedWorktreePrimaryRoot(startDir: string): string | undefined {
  const worktreeRoot = findGitRoot(resolve(startDir));
  if (!worktreeRoot) return undefined;
  const gitEntry = join(worktreeRoot, ".git");
  try {
    if (!statSync(gitEntry).isFile()) return undefined;
    const marker = readFileSync(gitEntry, "utf8").match(/^\s*gitdir:\s*(.+?)\s*$/m);
    if (!marker?.[1]) return undefined;
    const gitDir = resolve(worktreeRoot, marker[1]);
    const commonDirFile = join(gitDir, "commondir");
    if (!statSync(commonDirFile).isFile()) return undefined;
    const commonGitDir = resolve(gitDir, readFileSync(commonDirFile, "utf8").trim());
    const primaryRoot = dirname(commonGitDir);
    if (resolve(primaryRoot, ".git") !== commonGitDir || !statSync(commonGitDir).isDirectory()) return undefined;
    return primaryRoot === worktreeRoot ? undefined : primaryRoot;
  } catch {
    return undefined;
  }
}

/**
 * A linked worktree may share the primary checkout's cache only when both
 * committed bindings name the exact same workspace/project. A branch that
 * intentionally changes its binding keeps a separate cache and can never replace
 * another project's snapshot.
 */
function sharedWorktreeProjectConfigPath(
  startDir: string,
  projectConfigPath: string
): string | undefined {
  const worktreeRoot = findGitRoot(resolve(startDir));
  const primaryRoot = linkedWorktreePrimaryRoot(startDir);
  if (!worktreeRoot || !primaryRoot) return undefined;
  const configRelativePath = relative(worktreeRoot, projectConfigPath);
  if (!configRelativePath || isAbsolute(configRelativePath) || configRelativePath === ".." || configRelativePath.startsWith(`..${sep}`)) {
    return undefined;
  }
  const primaryConfigPath = join(primaryRoot, configRelativePath);
  const localBinding = readHubInitConfig(projectConfigPath);
  const primaryBinding = readHubInitConfig(primaryConfigPath);
  if (
    !localBinding?.workspace ||
    !primaryBinding?.workspace ||
    localBinding.workspace !== primaryBinding.workspace ||
    localBinding.project !== primaryBinding.project
  ) {
    return undefined;
  }
  return primaryConfigPath;
}



/**
 * Resolve the project cache used by the local-first hook mirror
 * (snapshot/outbox/sync-state). Linked Git worktrees with the same exact binding
 * converge on the primary checkout's cache; divergent bindings stay isolated.
 * `SERAI_CONTEXT_CACHE_PATH=off` disables every cache and `SERAI_CACHE_DIR`
 * overrides the location. Returns undefined for an unbound directory so scoped
 * non-hook commands retain durable-store precedence.
 */
export function resolveSeraiCacheDir(startDir: string = process.cwd()): string | undefined {
  const disabled = process.env.SERAI_CONTEXT_CACHE_PATH;
  if (disabled && ["0", "false", "off", "disabled"].includes(disabled.toLowerCase())) return undefined;
  const projectConfigPath = findProjectConfigPath(startDir);
  if (!projectConfigPath) return undefined;
  const override = process.env.SERAI_CACHE_DIR;
  if (override) return resolve(override);
  const canonicalConfigPath = sharedWorktreeProjectConfigPath(startDir, projectConfigPath) ?? projectConfigPath;
  return join(dirname(canonicalConfigPath), "cache");
}

const CACHE_GITIGNORE_ENTRY = ".serai/cache/";

/**
 * Resolve the `.gitignore` entry that covers the *actual* cache dir relative to the
 * repo root. The cache location is overridable via `SERAI_CACHE_DIR` (see
 * {@link resolveSeraiCacheDir}); when that override points at an in-repo path, the
 * hardcoded `.serai/cache/` entry would not cover it and the override could become
 * commit-eligible. Returns the repo-relative, POSIX-style entry when the cache lives
 * inside `repoRoot`, or undefined when it sits outside the tree (out-of-tree caches
 * cannot be committed, so there is nothing to ignore) — callers fall back to the
 * default entry. Passing an undefined `cacheDir` (unbound, no override) also yields
 * the default via that fallback.
 */
export function cacheGitignoreEntry(repoRoot: string, cacheDir: string | undefined): string | undefined {
  if (!cacheDir) return undefined;
  const rel = relative(repoRoot, cacheDir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined; // outside the repo tree
  return `${rel.split(sep).join("/")}/`;
}

/**
 * Idempotently ensure the repo-root `.gitignore` ignores the local-first cache dir
 * so the snapshot/outbox/sync-state never get committed. Creates `.gitignore` when
 * absent, appends the single entry only when missing, and never reorders or
 * rewrites existing lines. The `entry` defaults to the standard `.serai/cache/` but
 * callers pass the {@link cacheGitignoreEntry}-derived path so a `SERAI_CACHE_DIR`
 * override is also covered. Returns what it did so connect/doctor can report it.
 */
export function ensureSeraiCacheGitignore(
  repoRoot: string,
  entry: string = CACHE_GITIGNORE_ENTRY
): { action: "created" | "appended" | "present"; path: string } {
  const path = join(repoRoot, ".gitignore");
  const slashless = entry.endsWith("/") ? entry.slice(0, -1) : entry;
  if (!existsSync(path)) {
    writeFileSync(path, `${entry}\n`, "utf8");
    return { action: "created", path };
  }
  const content = readFileSync(path, "utf8");
  const alreadyIgnored = content
    .split("\n")
    .some((line) => line.trim() === entry || line.trim() === slashless);
  if (alreadyIgnored) return { action: "present", path };
  const needsNewline = content.length > 0 && !content.endsWith("\n");
  writeFileSync(path, `${content}${needsNewline ? "\n" : ""}${entry}\n`, "utf8");
  return { action: "appended", path };
}

/**
 * Read-only companion to {@link ensureSeraiCacheGitignore}: report whether the
 * repo-root `.gitignore` already ignores the local-first cache dir. `hub doctor`
 * surfaces this so a misconfigured ignore (cache at risk of being committed) is
 * diagnosable without mutating anything. `entry` defaults to `.serai/cache/`; callers
 * pass the {@link cacheGitignoreEntry}-derived path so the check reflects the real
 * cache location under a `SERAI_CACHE_DIR` override.
 */
export function seraiCacheGitignored(repoRoot: string, entry: string = CACHE_GITIGNORE_ENTRY): boolean {
  const path = join(repoRoot, ".gitignore");
  if (!existsSync(path)) return false;
  const slashless = entry.endsWith("/") ? entry.slice(0, -1) : entry;
  return readFileSync(path, "utf8")
    .split("\n")
    .some((line) => line.trim() === entry || line.trim() === slashless);
}

// Machine-global supervision artifacts for the persistent local-first sync daemon
// (ADR adr-local-first-hook-sync-v1 §8). One set per box, beside the per-surface
// agent tokens under ~/.serai: the pidfile single-flights the daemon and the scope
// registry lists the (workspace, project) cache dirs it multiplexes. Paths take an
// explicit homeDir so tests and the --homeDir flag can redirect them.
export const SYNC_DAEMON_PIDFILE = "serai-sync.pid";
export const SYNC_DAEMON_LOGFILE = "serai-sync.log";
export const SYNC_SCOPE_REGISTRY_FILE = "serai-sync.scopes.json";

export function daemonPidfilePath(homeDir: string): string {
  return join(agentConfigDir(homeDir), SYNC_DAEMON_PIDFILE);
}

export function daemonLogPath(homeDir: string): string {
  return join(agentConfigDir(homeDir), SYNC_DAEMON_LOGFILE);
}

export function syncScopeRegistryPath(homeDir: string): string {
  return join(agentConfigDir(homeDir), SYNC_SCOPE_REGISTRY_FILE);
}
