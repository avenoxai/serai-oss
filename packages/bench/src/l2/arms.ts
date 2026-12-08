import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { L2AgentRunSpec, L2ArmId, L2ArmSpec, L2SandboxBackend, L2SandboxResolution, L2TaskSpec } from "./types.js";
import { L2_AGENT_DEFAULTS } from "./types.js";
import {
  isL2ExecutorTaskFamily,
  resolveL2ArmTuningOverrides,
  resolveL2PromptFragment
} from "./arm-specs.js";

const HUB_CREDENTIAL_PATTERNS = [
  /^SERAI_.*TOKEN$/,
  /^SERAI_.*KEY$/,
  /^SERAI_AGENT_/,
  /^SERAI_SUPABASE_/,
  /^SUPABASE_/,
  /^NEXT_PUBLIC_SUPABASE_/,
  /^HUB_.*TOKEN$/,
  /^HUB_.*KEY$/,
  // Broad operator-secret hygiene: the hub-off arm copies the host env minus
  // credentials, and a live env dump showed the bench leaking the operator's
  // real secrets to spawned agents (SERAI_HUB_TOKEN_SECRET, SERAI_MASTER_KEK,
  // CLOUDFLARE_TUNNEL_TOKEN, GITHUB_OAUTH_*, MEM0_*, TW_*, third-party API keys).
  // None are needed to run a coding agent; strip every common secret shape.
  // (ANTHROPIC_*/OPENAI_*/CODEX_* are deliberately NOT matched — the model auth path.)
  /_SECRET$/,
  /_KEK$/,
  /TUNNEL_TOKEN$/,
  /^TW_/,
  /^MEM0_/,
  /^GITHUB_OAUTH/,
  /^CLOUDFLARE_/,
  /^(EXA|GEMINI|GOOGLE_AI|OPENROUTER|RESEND|OPKIT|SUPERMEMORY|TWITTERAPI|COMPOSIO)_/
];

// hub-off must be GENUINELY hub-free. The credential patterns above strip tokens,
// but the durable store itself leaks the hub's planted state two ways that are not
// "credentials": the JSONL store path points at a plaintext file holding every
// seeded memory/fact/doc, and the demo/auth-bypass flags let a hub-off agent reach
// a seeded hub at all. A thorough agent (observed: Opus reading $SERAI_STORE_PATH on
// an l2-fact hub-only cell) recovers the answer from disk and inverts the experiment.
// Deny every pointer to hub state from the hub-off arm regardless of credential shape.
const HUB_OFF_DENIED_KEYS = new Set([
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE",
  "SERAI_BENCH_TRACE",
  "SERAI_FORCE_DEMO",
  "VEGRUN_FORCE_DEMO",
  "SERAI_AUTH_MODE",
  "SERAI_ALLOW_UNAUTHENTICATED_HUB",
  "SERAI_REQUIRE_HUB_TOKEN",
  // cwd / orchestration breadcrumbs: these leak the REPO ROOT into hub-off, and the
  // repo holds both the seeded store (reports/_l2/*.jsonl) and the battery task.json
  // whose hubSeed literally contains the answer markers. Observed: an Opus hub-off
  // cell read $OLDPWD, cd'd to the repo, and recovered an l2-fact answer. Strip them.
  "PWD",
  "OLDPWD",
  "INIT_CWD",
  "ORCA_WORKSPACE_ID",
  "ORCA_WORKTREE_ID",
  "_"
]);

// Same intent, for the variable families a launcher injects (pnpm/npm set
// npm_config_local_prefix=<repo>, the harness sets ORCA_*): drop the whole family.
const HUB_OFF_DENIED_PREFIXES = ["ORCA_", "npm_", "PNPM_"];

const HUB_ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SHELL",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "CODEX_HOME",
  "SERAI_AUTH_MODE",
  "SERAI_RUNTIME_MODE",
  "SERAI_STORE_PATH",
  "SERAI_SUPABASE_TIMEOUT_MS",
  "SERAI_BENCH_TRACE",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  // The retrieval embedding provider needs one of these in the hubful cell; without
  // them every hubful bootstrap dies on "Supabase retrieval requires GEMINI_API_KEY".
  // The runner used to rely on the cell re-reading .env from disk, which a git
  // worktree doesn't have (160 cells wasted, v9calib-20260711). Inherit the runner's
  // own resolved key instead. hub-off stays clean: the GEMINI_ credential pattern
  // above still strips both from that arm.
  "GEMINI_API_KEY",
  "GOOGLE_AI_API_KEY",
  "SERAI_AGENT_TOKEN",
  "SERAI_TOKEN",
  "SERAI_ACTOR_ID",
  "SERAI_WORKSPACE_ID",
  "SERAI_PROJECT_ID",
  "SERAI_SURFACE"
]);

export interface L2ArmScope {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  surface?: string;
  sessionRef?: string;
  cliEntry?: string;
  repoRoot?: string;
  /**
   * Run-scoped parent that contains all materialized L2 cell workdirs. Hub-off cells
   * must not read sibling cell outputs under this root; their own workdir is re-allowed.
   */
  workRoot?: string;
  /**
   * Materialized workdirs for the other cells in the same run. Hub-off cells deny
   * these directly so they cannot read sibling outputs.
   */
  siblingWorkdirs?: string[];
  /**
   * Home directory the cell's hub commands resolve agent tokens and home bindings
   * from. Cells inherit the host HOME (codex auth needs it), but an agent token
   * enrolled there is bound to whatever workspace that HOME uses, and the CLI's
   * binding-conflict guard would reject every --workspace <bench> call. A clean
   * homeDir resolves no token, so the cell runs in flag-scoped dogfood mode.
   */
  homeDir?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  extraEnv?: Record<string, string | undefined>;
}

export interface L2PromptAssembly {
  prompt: string;
  taskCore: string;
  preamble: string;
  promptFragment: L2ArmSpec["promptFragment"];
  fragmentText: string;
  expectedStyleMarker?: string;
}

function isHubCredentialKey(key: string): boolean {
  return HUB_CREDENTIAL_PATTERNS.some((pattern) => pattern.test(key));
}

function definedStringEntries(env: NodeJS.ProcessEnv | Record<string, string | undefined>): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") entries[key] = value;
  }
  return entries;
}

export function taskPromptCore(task: Pick<L2TaskSpec, "prompt">): string {
  return task.prompt;
}

// This module sits at packages/bench/{src,dist}/l2/, so the workspace root is four
// levels up in both the source and the built layout. Callers normally pass
// repoRoot/cliEntry explicitly; this default only keeps the preamble pointing at
// the checkout the bench is running from instead of one fixed machine path.
const DEFAULT_REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url)).replace(/[\\/]+$/, "");

export function armPreamble(arm: L2ArmId, scope: L2ArmScope = {}): string {
  if (arm === "hub-off") return "";

  const repoRoot = scope.repoRoot ?? DEFAULT_REPO_ROOT;
  const cliEntry = scope.cliEntry ?? join(repoRoot, "apps", "cli", "src", "index.ts");
  const surface = scope.surface ?? "codex";
  const workspace = scope.workspaceId ?? "<bench-workspace-id>";
  const project = scope.projectId ?? "<cell-project-id>";
  const actor = scope.actorId ?? "<bench-actor-id>";
  const homeDirFlag = scope.homeDir ? ` --homeDir ${scope.homeDir}` : "";
  const sessionFlag = scope.sessionRef ? ` --session ${scope.sessionRef}` : "";

  return [
    "You are running inside a Serai hub-bench L2 cell.",
    "Follow the Serai session contract before meaningful work and use the scoped ids below.",
    "",
    "Define this shim in every shell command that invokes the hub:",
    `hub() { SERAI_BENCH_TRACE=1 SERAI_SUPABASE_TIMEOUT_MS=60000 ${repoRoot}/apps/cli/node_modules/.bin/tsx ${cliEntry} "$@"; }`,
    "",
    "Scoped hub ids:",
    `- workspace: ${workspace}`,
    `- project: ${project}`,
    `- actor: ${actor}`,
    `- surface: ${surface}`,
    "",
    "Use these flags for hub commands:",
    `--workspace ${workspace} --project ${project} --surface ${surface} --actor ${actor}${homeDirFlag}${sessionFlag}`,
    "",
    "Before editing files, run this exact bootstrap command and inspect the returned frame. If the benchmark runner already injected a bootstrap payload above this preamble, that satisfies this step:",
    `hub session-start --workspace ${workspace} --project ${project} --surface ${surface} --actor ${actor}${homeDirFlag}${sessionFlag} --task "hub-bench L2 cell" --intent "l2 benchmark" --json`,
    "",
    "If the task asks for a workspace convention, remembered fact, procedure, or anti-pattern, use the hub context/resource hints before relying on local guesses.",
    "",
    "Only hub credentials injected by the runner environment are available. Do not read local .env files from the task workdir."
  ].join("\n");
}

export function assembleL2Prompt(
  arm: L2ArmId,
  task: L2TaskSpec,
  scope: L2ArmScope = {},
  armSpec?: L2ArmSpec
): L2PromptAssembly {
  const taskCore = taskPromptCore(task);
  const preamble = armPreamble(arm, scope);
  const fragment = resolveL2PromptFragment(armSpec);
  if (fragment.executorOnly && !isL2ExecutorTaskFamily(task.family)) {
    throw new Error(
      `L2 promptFragment "${fragment.id}" is executor-only and cannot be applied to task family "${task.family}".`
    );
  }
  const fragmentText = fragment.text;
  const parts = [preamble, fragmentText, taskCore].filter(Boolean);
  return {
    preamble,
    taskCore,
    promptFragment: fragment.id,
    fragmentText,
    ...(fragment.expectedOutputMarker ? { expectedStyleMarker: fragment.expectedOutputMarker } : {}),
    prompt: parts.join("\n\n")
  };
}
export function armEnvironment(arm: L2ArmId, scope: L2ArmScope = {}): Record<string, string> {
  const base = definedStringEntries(scope.env ?? process.env);
  const env: Record<string, string> = {};

  if (arm === "hub-off") {
    for (const [key, value] of Object.entries(base)) {
      if (isHubCredentialKey(key)) continue;
      if (HUB_OFF_DENIED_KEYS.has(key)) continue;
      if (HUB_OFF_DENIED_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
      if (key === "DOTENV_CONFIG_PATH" || key === "ENV_FILE" || key.endsWith("_ENV_FILE")) continue;
      env[key] = value;
    }
    return env;
  }

  for (const [key, value] of Object.entries(base)) {
    if (HUB_ALLOWED_ENV_KEYS.has(key) || key.startsWith("CODEX_")) env[key] = value;
  }
  // Token accounting (design §5) reads frame.compile/retrieval.rank traces the cell's
  // hub calls emit; capture is env-gated, so hub arms force it on regardless of the host.
  env.SERAI_BENCH_TRACE = "1";
  env.SERAI_WORKSPACE_ID = scope.workspaceId ?? env.SERAI_WORKSPACE_ID ?? "";
  if (scope.projectId) env.SERAI_PROJECT_ID = scope.projectId;
  if (scope.actorId) env.SERAI_ACTOR_ID = scope.actorId;
  env.SERAI_SURFACE = scope.surface ?? env.SERAI_SURFACE ?? "codex";

  for (const [key, value] of Object.entries(scope.extraEnv ?? {})) {
    if (typeof value === "string") env[key] = value;
  }
  if (env.SERAI_STORE_PATH && !isAbsolute(env.SERAI_STORE_PATH)) {
    env.SERAI_STORE_PATH = resolve(env.SERAI_STORE_PATH);
  }
  return env;
}

/**
 * Read-deny list for a hub-off cell: the repo (which holds the seeded JSONL
 * store AND the battery task.json hubSeed = the answer) and the hub home
 * (~/.serai cached frames). Empty when repoRoot is unknown (unit fakes never
 * spawn a real agent, so no sandbox is needed there).
 */
export function hubOffSandboxDenyReadPaths(scope: L2ArmScope = {}): string[] {
  const paths: string[] = [];
  if (scope.repoRoot) paths.push(scope.repoRoot);
  paths.push(...(scope.siblingWorkdirs ?? []));
  const home = homedir();
  if (home) {
    paths.push(join(home, ".serai"));
    // Deny the WHOLE ~/.claude tree (read): it holds the headless transcripts
    // under projects/<cwd-hash> (which carry any marker the hub arm fetched) AND
    // history.jsonl / shell-snapshots / todos that can echo a marker from the
    // operator's own debugging. claude still auths — OAuth creds resolve from the
    // macOS keychain, not a ~/.claude file (verified: CRED_OK with ~/.claude fully
    // denied) — and still WRITES its session (deny is READ-only). A multi-turn
    // cell needs no read-back from ~/.claude mid-run.
    paths.push(join(home, ".claude"));
    // Codex twin of the above: codex writes its rollout transcript (with any
    // marker the hub arm fetched) under ~/.codex/sessions + archived_sessions +
    // history.jsonl + log. Deny READ of those so a codex hub-off cell cannot grep
    // a sibling/prior rollout for the answer. ~/.codex/auth.json stays readable
    // (codex auth survives — verified codex respects sandbox-exec). Harmless for
    // claude cells (they never read ~/.codex).
    paths.push(join(home, ".codex", "sessions"));
    paths.push(join(home, ".codex", "archived_sessions"));
    paths.push(join(home, ".codex", "history.jsonl"));
    paths.push(join(home, ".codex", "log"));
  }
  return paths;
}

/** R1 self-leak guard for hub-on cells. They retain repo access for the CLI but
 * cannot read task.json hubSeed answers or a local dry-run store containing the
 * same seeds. Live Supabase runs have no local store path to add. */
export function hubOnSandboxDenyReadPaths(
  scope: L2ArmScope = {},
  env: Record<string, string> = armEnvironment("hub-incumbent", scope)
): string[] {
  const paths: string[] = [];
  if (scope.repoRoot) paths.push(join(scope.repoRoot, "packages", "bench", "battery"));
  if (env.SERAI_STORE_PATH) {
    paths.push(isAbsolute(env.SERAI_STORE_PATH) ? env.SERAI_STORE_PATH : resolve(env.SERAI_STORE_PATH));
  }
  return [...new Set(paths)];
}

/**
 * macOS firmlinks: `/var`, `/tmp`, `/etc` resolve to `/private/var`, `/private/tmp`,
 * `/private/etc`. `os.tmpdir()` hands back the `/var/folders/...` form, but a syscall
 * resolves it THROUGH the firmlink to `/private/var/folders/...`, and sandbox-exec
 * matches `subpath` rules against the RESOLVED path — so a deny written against the
 * `/var` form never fires (observed: a hub-off cell read a planted answer in the tmp
 * root despite a deny on `os.tmpdir()`). Emit BOTH forms for every path so the deny
 * (and its re-allow) bite no matter which form the kernel resolves. Paths outside the
 * firmlinked roots (e.g. /Users/...) are returned unchanged.
 */
export function sandboxPathVariants(path: string): string[] {
  if (/^\/(var|tmp|etc)(\/|$)/.test(path)) return [path, `/private${path}`];
  if (/^\/private\/(var|tmp|etc)(\/|$)/.test(path)) return [path, path.slice("/private".length)];
  return [path];
}

/**
 * macOS sandbox-exec wrapper for an fs read-deny list. Returns the prefix argv
 * (`sandbox-exec -p <profile>`) to prepend before the agent binary, or null
 * when no sandbox applies (no deny paths, or not darwin). `(allow default)` then
 * denies only the listed subpaths, so the agent keeps network/keychain/tmp/home
 * while losing read access to the planted answers.
 */
export function buildSandboxWrap(
  denyReadPaths: string[] | undefined,
  allowReadPaths: string[] = [],
  platform: NodeJS.Platform = process.platform
): { bin: string; prefixArgs: string[] } | null {
  const hasDenyRead = Boolean(denyReadPaths && denyReadPaths.length > 0);
  if (!hasDenyRead) return null;
  if (platform !== "darwin") return null;
  // Rule order matters: sandbox-exec applies the LAST matching rule, so the allow
  // overrides come after the denies. A cell's own workdir (under a denied workRoot)
  // is re-allowed; its siblings under the same workRoot stay denied. Every path is
  // expanded to its firmlink twin so the rule fires against the resolved syscall path.
  const denies = (denyReadPaths ?? [])
    .flatMap(sandboxPathVariants)
    .map((path) => `(deny file-read* (subpath ${JSON.stringify(path)}))`);
  const allows = allowReadPaths
    .flatMap(sandboxPathVariants)
    .map((path) => `(allow file-read* (subpath ${JSON.stringify(path)}))`);
  const profile = ["(version 1)", "(allow default)", ...denies, ...allows].join("\n");
  return { bin: "sandbox-exec", prefixArgs: ["-p", profile] };
}

/**
 * Opt-out for the fail-closed guard: set to "1" only for an explicit DRY-RUN /
 * non-live probe where unsandboxed hub-off is acceptable. A live measurement run
 * must never set it — when it is set, the resolution carries `allowedUnsandboxed`
 * so the report can mark the cell non-scoreable instead of trusting its lift.
 */
export const L2_ALLOW_UNSANDBOXED_ENV = "SERAI_L2_ALLOW_UNSANDBOXED";

/**
 * Best-effort probe for an executable on PATH (used to detect `bwrap` on Linux).
 * Synchronous and dependency-free so callers can resolve the sandbox backend
 * before spawning. Never throws — returns false on any lookup failure.
 */
export function commandExists(
  command: string,
  runner: (cmd: string) => boolean = defaultCommandProbe
): boolean {
  try {
    return runner(command);
  } catch {
    return false;
  }
}

function defaultCommandProbe(command: string): boolean {
  const probe = spawnSync(process.platform === "win32" ? "where" : "command", ["-v", command], {
    stdio: "ignore",
    shell: process.platform !== "win32"
  });
  return probe.status === 0;
}

/**
 * Select the enforced fs-isolation backend candidate for a hub-off cell on `platform`.
 * macOS => sandbox-exec. Linux + bwrap => "linux-bwrap" as a detected backend
 * candidate only; resolveHubOffSandbox still fails closed until the bwrap argv
 * wrapper is implemented. Anything else => "none".
 */
export function selectHubOffSandboxBackend(
  platform: NodeJS.Platform,
  bwrapAvailable: boolean
): L2SandboxBackend {
  if (platform === "darwin") return "macos-sandbox-exec";
  if (platform === "linux" && bwrapAvailable) return "linux-bwrap";
  return "none";
}

/**
 * FAIL-CLOSED resolution of the hub-off sandbox (R11). Given the cell's read-deny
 * list and the platform's enforced-backend availability, decide whether the cell
 * can run with real isolation:
 *
 *  - No deny paths (unit fakes, hub arms) => no-op, no sandbox needed.
 *  - Enforced backend exists (darwin sandbox-exec; today linux-bwrap is selected
 *    but its wrapper builder is not yet implemented, so it resolves fatal until
 *    R11b lands the bwrap argv) => return the wrap.
 *  - No enforced backend AND not explicitly opted out => `fatal` set: a live
 *    hub-off cell with answer-bearing deny paths MUST abort before model spend
 *    rather than silently read the repo/store. This is the faithful-ablation
 *    guarantee the prior darwin-only `buildSandboxWrap` silently dropped on Linux.
 */
export function resolveHubOffSandbox(input: {
  denyReadPaths: string[] | undefined;
  allowReadPaths?: string[];
  platform?: NodeJS.Platform;
  bwrapAvailable?: boolean;
  allowUnsandboxed?: boolean;
}): L2SandboxResolution {
  const platform = input.platform ?? process.platform;
  const denyPaths = input.denyReadPaths ?? [];
  // Nothing to protect: no isolation required, no failure.
  if (denyPaths.length === 0) {
    return { backend: "none", enforced: false, wrap: null, fatal: null, allowedUnsandboxed: false };
  }

  const backend = selectHubOffSandboxBackend(platform, input.bwrapAvailable ?? false);

  if (backend === "macos-sandbox-exec") {
    const wrap = buildSandboxWrap(denyPaths, input.allowReadPaths ?? [], platform);
    if (wrap) {
      return { backend, enforced: true, wrap, fatal: null, allowedUnsandboxed: false };
    }
    // Shouldn't happen (deny paths are non-empty on darwin), but stay fail-closed.
  }

  // No enforced wrapper materialized (linux-bwrap argv not yet implemented; or
  // backend === "none"). Honor an explicit unsandboxed escape ONLY for dry runs.
  const allowUnsandboxed = input.allowUnsandboxed ?? process.env[L2_ALLOW_UNSANDBOXED_ENV] === "1";
  if (allowUnsandboxed) {
    return { backend: "none", enforced: false, wrap: null, fatal: null, allowedUnsandboxed: true };
  }

  const backendReason = backend === "linux-bwrap"
    ? "Linux bwrap was detected, but the live bwrap wrapper argv is not implemented yet."
    : "No supported sandbox backend was found.";
  return {
    backend: "none",
    enforced: false,
    wrap: null,
    allowedUnsandboxed: false,
    fatal:
      `hub-off live cell requires enforced fs isolation. ${backendReason} ` +
      `Platform "${platform}" deny paths: ${denyPaths.length}. ` +
      `Run on macOS, implement the Linux bwrap backend, or set ${L2_ALLOW_UNSANDBOXED_ENV}=1 ` +
      `for an explicit (non-scoreable) dry run.`
  };
}

/**
 * Throw if a live hub-off cell would run without enforced fs isolation. Call this
 * from the run path BEFORE spawning the agent (before model spend). Returns the
 * resolution (enforced wrap or an explicitly-allowed unsandboxed dry run) when ok.
 */
export function assertHubOffIsolationEnforceable(input: {
  denyReadPaths: string[] | undefined;
  allowReadPaths?: string[];
  platform?: NodeJS.Platform;
  bwrapAvailable?: boolean;
  allowUnsandboxed?: boolean;
}): L2SandboxResolution {
  const resolution = resolveHubOffSandbox(input);
  if (resolution.fatal) {
    throw new Error(resolution.fatal);
  }
  return resolution;
}

export function buildL2AgentRunSpec(input: {
  arm: L2ArmId;
  armSpec?: L2ArmSpec;
  task: L2TaskSpec;
  workdir: string;
  timeoutMs?: number;
  scope?: L2ArmScope;
  model?: string;
  reasoningEffort?: string;
}): L2AgentRunSpec {
  const tuningOverrides = resolveL2ArmTuningOverrides(input.arm);
  const scope: L2ArmScope | undefined =
    input.arm === "hub-off"
      ? input.scope
      : { ...input.scope, homeDir: input.scope?.homeDir ?? `${input.workdir}/.serai-home` };
  // hub-off fs isolation: deny the repo + hub home (~/.serai, ~/.claude, ~/.codex
  // transcripts), plus every already materialized sibling workdir. Do not deny the
  // shared run root itself: agent runtimes stat/list cwd ancestors at startup, and
  // macOS sandbox denies on a parent path are not safely overridable for a child.
  // The firmlink twin in buildSandboxWrap keeps /var-rooted denies honest
  // (os.tmpdir() returns the /var form but the kernel resolves through to /private/var).
  const env = armEnvironment(input.arm, input.scope);
  const denyReadPaths = input.arm === "hub-off"
    ? hubOffSandboxDenyReadPaths(input.scope)
    : hubOnSandboxDenyReadPaths(input.scope, env);
  const prompt = assembleL2Prompt(input.arm, input.task, scope, input.armSpec);
  return {
    prompt: prompt.prompt,
    promptFragment: prompt.promptFragment,
    ...(prompt.expectedStyleMarker ? { expectedStyleMarker: prompt.expectedStyleMarker } : {}),
    workdir: input.workdir,
    timeoutMs: input.timeoutMs ?? input.task.timeoutMinutes * 60_000,
    env,
    model: input.model ?? L2_AGENT_DEFAULTS.model,
    reasoningEffort: input.reasoningEffort ?? L2_AGENT_DEFAULTS.reasoningEffort,
    ...(tuningOverrides ? { tuningOverrides } : {}),
    sandboxDenyReadPaths: denyReadPaths.length > 0 ? denyReadPaths : undefined,
    sandboxAllowReadPaths: undefined
  };
}
