// Keep CLI tests hermetic when run from an agent shell with real hub/Supabase auth
// exported. Individual tests still opt into these values explicitly via their
// spawned process env overrides or direct process.env assignments.
//
// Keep FLOWLY_HOME out of the shared baseline so tests that intentionally exercise host-level
// resolution inject it explicitly. Parameterized home APIs are independently required to ignore
// ambient overrides (pinned in onboard.test.ts).
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import { createIsolatedTestHome, isolatedHomeEnvironment, isolatedTestHomeBase, removeIsolatedTestHome } from "./helpers/isolated-test-home.js";

for (const key of [
  "SERAI_AGENT_TOKEN",
  "SERAI_AGENT_CONFIG_PATH",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SERAI_STORE_PATH",
  // These bypass HOME in child tools. Defaults now resolve under each file's private home;
  // cases about XDG precedence still supply their own explicit fixture paths.
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "SERAI_MCP_HTTP_PORT",
  "SERAI_MCP_HTTP_HOST",
  "SERAI_RUNTIME_MODE",
  "SERAI_FORCE_DEMO",
  "FLOWLY_HOME",
  // Same containment rule as FLOWLY_HOME (issue #249): a developer shell that runs Hermes with a
  // custom home must not steer host-level resolution in spawned CLI cases at its real home.
  "HERMES_HOME",
  "VEGRUN_FORCE_DEMO",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PROJECT_REF",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_AI_API_KEY",
  "SERAI_EMBEDDINGS_API_KEY",
  // Defense in depth for the W0.3 semantic hint arm: a developer shell with this exported to
  // `remote` is the exact live-workspace config, and only the VITEST kill-switch inside
  // remoteSkillHintEmbeddingEnabled currently stops a suite run from POSTing test text upstream.
  "SERAI_SKILL_FORGE_EMBEDDING_PROVIDER",
  "SERAI_EMBEDDINGS_BASE_URL",
  // Operator relief for the 535 MB vector cache (syncbloat-0923) is `SERAI_RETRIEVAL_LOCAL_VECTOR=0`
  // in the shell. Inherited by runHub children, it switches the local vector scorer off and fails
  // the status case that asserts a stale cache is reported. Tests that want it set it explicitly.
  "SERAI_RETRIEVAL_LOCAL_VECTOR",
  "EXA_API_KEY",
  "MEM0_API_KEY",
  "SERAI_MEM0_API_KEY",
  "COMPOSIO_API_KEY",
  "SERAI_COMPOSIO_API_KEY",
  "SUPABASE_JWT_SECRET",
  // Fleet-attribution scope (G017/G062, triage-0821). A lane shell exports these, and the CLI
  // reads them as AMBIENT correlation: harness-hook-core.ts's fleetHookScope lets
  // SERAI_FLEET_MANIFEST invert payload-first precedence, and dispatch/helpers.ts folds
  // SERAI_RUN_ID / SERAI_TASK_ID / SERAI_SESSION_ID into every normalized flag set. A suite run
  // from inside a live lane therefore persisted fixtures against that lane's real run and failed
  // with "Run <id> not found in scope" before reaching a single assertion. SERAI_STORE_MODE is
  // here for the same reason: an inherited `mirror` aims hermetic tests at the repo's live
  // mirror outbox. Scrubbing them centrally retires the per-lane `env -u SERAI_*` ritual.
  "SERAI_RUN_ID",
  "SERAI_SESSION_ID",
  "SERAI_TASK_ID",
  "SERAI_LANE_ROLE",
  "SERAI_FLEET_MANIFEST",
  "SERAI_SURFACE",
  "SERAI_INVOKING_SURFACE",
  "SERAI_MCP_SURFACE",
  "SERAI_RUNTIME_MEDIUM",
  "SERAI_SURFACE_SOURCE",
  "SERAI_ACTOR_ID",
  "SERAI_WORKSPACE_ID",
  "SERAI_PROJECT_ID",
  "SERAI_HOST_ENV_FILE",
  "SERAI_STORE_MODE",
  // An inherited SERAI_SYNC_DAEMON=0 (a live agent session can carry one it picked up from a
  // settings.json pause, SYNCDAEMON-0924-IDLE) silently switches off daemon supervision, the
  // opt-out notes and the sync-status caller probe for every in-process case. runHub already
  // drops it for spawned children; tests that need the opt-out set it explicitly.
  "SERAI_SYNC_DAEMON",
  // What a Claude Code session or a Codex lane exports into every child. surface-detect.ts reads
  // CLAUDECODE / CLAUDE_CODE_ENTRYPOINT as the invoking surface and the three ids as the host
  // session carrier, so an in-process case, or a spawned CLI that inherits process.env, answered
  // differently depending on which host launched the runner. Detection and session-carrier cases
  // set them explicitly (and restore them).
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID"
]) {
  delete process.env[key];
}

// `hub doctor` reads the HOST process table unless the census test hook is set: it runs `ps`, and
// any live `hub mcp serve` older than this checkout's apps/mcp-server/src (an operator's MCP
// client is exactly that) becomes a `mcp-process-predates-source` restart reason, which turns the
// connect-state verdict into `restart` for a fixture home that has nothing to restart. Pin the
// empty table once for every in-process doctor and every child that inherits process.env, so a new
// suite is hermetic without remembering helpers/doctor-hermetic-env.ts. This is assigned, not
// deleted: an inherited value is replaced too. A case that wants rows passes its own table in the
// spawn env or in `collectDoctorProcessCensus({ env })`; a case that wants the real lister injects
// `dependencies.listProcesses`, which the hook never overrides (doctor-census.ts).
process.env.SERAI_DOCTOR_PROCESS_TABLE = "[]";

// Color determinism, single-sourced. Nearly every spawned-CLI helper in this suite repeats
// `const { FORCE_COLOR: _f, ...parentEnv } = process.env` + `NO_COLOR: "1"` because an agent
// harness or CI exports FORCE_COLOR, which wins over NO_COLOR in Node and salts ANSI escapes
// through output assertions. Normalize the pair once here so an inherited FORCE_COLOR cannot
// reach a child at all (G017).
delete process.env.FORCE_COLOR;
process.env.NO_COLOR = "1";

// HUBREV-P4 hook deadlines (hook-budgets.ts) are sized for a real host: 5-20 s from process start.
// Spawned hook cases here start through tsx, often under a dozen parallel lanes, so the real table
// would turn slow start-up into false deadline reds. Every file gets one generous budget; the
// deadline suites set their own SERAI_HOOK_BUDGET_MS, and the SessionStart diet case blanks it to
// run against the real table. A launcher start time inherited from a hook shell must not leak in.
process.env.SERAI_HOOK_BUDGET_MS = "120000";
delete process.env.SERAI_HOOK_STARTED_AT;

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
process.env.TSX_TSCONFIG_PATH = resolve(cliRoot, "tsconfig.source.json");

// No test process may resolve the operator's real home. `homedir()` follows HOME, and the CLI keeps
// durable host state under ~/.serai: the sync-daemon scope registry, pidfile and log, agent tokens,
// and the skill-watch state. On 2026-09-23 two in-process cases reached them (syncbloat-0923):
// - session-handler's session-start registered ws_demo/proj_serai for the main checkout's cache dir
//   in the real ~/.serai/serai-sync.scopes.json, and the live daemon refreshed that fixture scope
//   for an hour (backlog A77);
// - a skill-watcher case logged a fake daemon (ttlMs=10000000) into the real serai-sync.log on
//   every suite run, 78 times since 09-12.
// Every test file gets one throwaway HOME, and spawned children inherit it. It lives under the
// per-user cache dir of the home the runner started with (~/Library/Caches or ~/.cache), NOT under
// the temp dir. Path classifiers treat /tmp and /var/folders as transient checkouts, and hub-shim's
// persistent fixtures are built under homedir()/Library/Caches, so a temp HOME failed 26 hub-shim
// cases. The operator's ~/.serai is never inside it. The holder on globalThis lets a re-import inside
// a test (setup-env-scrub) reuse the home instead of leaking a new one. The setup-file afterAll
// removes it when the file finishes; vitest ends fork workers without an 'exit' event, so a process
// hook would leak one directory per file. The shared base is never removed, because concurrent
// suites race on it (helpers/isolated-test-home.ts). A test that needs a particular home still sets
// HOME or passes --homeDir itself, and the next file starts from a fresh throwaway home even if that
// test forgot to restore it. setup-env-home-isolation.test.ts fails if any of this stops holding.
const inheritedHome = (process.env.CLI_TEST_INHERITED_HOME ??= process.env.HOME || userInfo().homedir);
const isolatedHomeHolder = globalThis as typeof globalThis & { __seraiCliTestIsolatedHome?: string };
const reusableHome = isolatedHomeHolder.__seraiCliTestIsolatedHome;
if (!reusableHome || !existsSync(reusableHome)) {
  const createdHome = createIsolatedTestHome(isolatedTestHomeBase(inheritedHome));
  isolatedHomeHolder.__seraiCliTestIsolatedHome = createdHome;
  // corepack finds its pnpm under ~/.cache/node/corepack. Keep pointing it at the installed copy so
  // a spawned `corepack pnpm` (cli-bundle) does not try to download pnpm into the throwaway home.
  // On Windows corepack keeps it under %LOCALAPPDATA%\\node\\corepack, and LOCALAPPDATA is about to move
  // into the throwaway home too; this branch runs before that, so the value read here is the runner's.
  if (!process.env.COREPACK_HOME && inheritedHome) {
    const corepackHome = process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || join(inheritedHome, "AppData", "Local"), "node", "corepack")
      : join(inheritedHome, ".cache", "node", "corepack");
    if (existsSync(corepackHome)) process.env.COREPACK_HOME = corepackHome;
  }
  afterAll(() => {
    if (isolatedHomeHolder.__seraiCliTestIsolatedHome === createdHome) {
      delete isolatedHomeHolder.__seraiCliTestIsolatedHome;
    }
    removeIsolatedTestHome(createdHome);
  });
}
// HOME alone isolates a POSIX process. On Windows `homedir()` follows USERPROFILE, so the A77 case
// in session-handler.test.ts ran against the operator's profile (issue #684); every home-carrying
// variable moves together (helpers/isolated-test-home.ts). The two AppData roots exist on a real
// profile, so they are created here for tools that expect them.
const isolatedHomeEnv = isolatedHomeEnvironment(isolatedHomeHolder.__seraiCliTestIsolatedHome!);
for (const [key, value] of Object.entries(isolatedHomeEnv)) process.env[key] = value;
for (const key of ["APPDATA", "LOCALAPPDATA"] as const) {
  if (isolatedHomeEnv[key]) mkdirSync(isolatedHomeEnv[key], { recursive: true });
}

// HOME must stay outside the system temp tree for persistent-checkout classification. Temp
// fixtures get a separate directory per file, so scans and fixed names cannot observe a parallel
// file's SQLite databases, lockfiles or child-process fixtures. Re-imports reuse the same owner.
const inheritedTmp = (process.env.CLI_TEST_INHERITED_TMPDIR ??= tmpdir());
const isolatedTmpHolder = globalThis as typeof globalThis & { __seraiCliTestIsolatedTmp?: string };
const reusableTmp = isolatedTmpHolder.__seraiCliTestIsolatedTmp;
if (!reusableTmp || !existsSync(reusableTmp)) {
  const createdTmp = mkdtempSync(join(inheritedTmp, "serai-cli-test-tmp-"));
  isolatedTmpHolder.__seraiCliTestIsolatedTmp = createdTmp;
  afterAll(() => {
    if (isolatedTmpHolder.__seraiCliTestIsolatedTmp === createdTmp) delete isolatedTmpHolder.__seraiCliTestIsolatedTmp;
    rmSync(createdTmp, { recursive: true, force: true });
  });
}
for (const key of ["TMPDIR", "TMP", "TEMP"]) process.env[key] = isolatedTmpHolder.__seraiCliTestIsolatedTmp!;
