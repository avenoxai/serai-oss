// Keep MCP-server tests hermetic when run from an agent shell or a fleet lane that exports real
// hub/Supabase auth and lane attribution. Mirrors apps/cli/test/setup-env.ts.
//
// G023 (triage-0821): this package had NO setupFiles at all, so every suite depended on the
// invoking shell being clean. src/auth.ts reads the token as `input.hubToken ?? env.SERAI_HUB_TOKEN`
// and then demands a verification secret — so a suite that blanks SERAI_HUB_TOKEN_SECRET /
// SUPABASE_JWT_SECRET to force the unauthenticated path (test/skills.test.ts) still reached auth
// with the developer's ambient SERAI_HUB_TOKEN and threw "Cannot verify hub token because
// SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET is not configured." before any behavioral
// assertion ran. 25 of the suites never touch those keys at all, so the exposure was package-wide.
//
// G017/G062: the fleet-attribution block is the same root-cause family — an inherited lane run /
// session / task id is read as ambient correlation and aims a hermetic test at a live lane's scope,
// and an inherited SERAI_STORE_MODE aims it at a live mirror outbox.
//
// Individual tests still opt into any of these explicitly via direct process.env assignment or a
// spawned process env override; this only removes the ambient inheritance.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { afterAll } from "vitest";

// No test process may resolve the operator's real home (SYNCBLOAT-0923-B-FU3, PRP2-2). `homedir()`
// follows HOME, and the host keeps durable state under ~/.serai (agent tokens, the sync-daemon scope
// registry and log, hydrate slots); host-command fixtures were also built under the real
// ~/.cache. Every test file gets one throwaway HOME, the same contract as apps/cli/test/setup-env.ts:
// it lives under the per-user cache dir of the home the runner started with (~/Library/Caches or
// ~/.cache), NOT under the temp dir, because path classifiers treat /tmp and /var/folders as
// transient checkouts. MCP_TEST_INHERITED_HOME records that starting home once per process, so a
// later file in the same worker does not nest under the previous file's (removed) home. The holder on
// globalThis lets a re-import inside a test reuse the home. afterAll removes only this file's home;
// the shared base is never removed, because concurrent suites race on it. Spawned children inherit
// the throwaway home. Opt-out is explicit and per test: a case that needs a particular home assigns
// HOME (and restores it) itself, and the next file still starts from a fresh throwaway home.
const inheritedHome = (process.env.MCP_TEST_INHERITED_HOME ??= process.env.HOME || userInfo().homedir);
const isolatedHomeHolder = globalThis as typeof globalThis & { __seraiMcpTestIsolatedHome?: string };
const reusableHome = isolatedHomeHolder.__seraiMcpTestIsolatedHome;
if (!reusableHome || !existsSync(reusableHome)) {
  const homeBase = join(inheritedHome, ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]), "serai-mcp-test-homes");
  mkdirSync(homeBase, { recursive: true, mode: 0o700 });
  const createdHome = mkdtempSync(join(homeBase, "home-"));
  isolatedHomeHolder.__seraiMcpTestIsolatedHome = createdHome;
  afterAll(() => {
    if (isolatedHomeHolder.__seraiMcpTestIsolatedHome === createdHome) delete isolatedHomeHolder.__seraiMcpTestIsolatedHome;
    rmSync(createdHome, { recursive: true, force: true });
  });
}
// HOME alone isolates a POSIX process. On Windows `homedir()` follows USERPROFILE, Git falls back to
// HOMEDRIVE + HOMEPATH, and per-user state sits under APPDATA / LOCALAPPDATA, so all of them move.
const isolatedHome = isolatedHomeHolder.__seraiMcpTestIsolatedHome!;
process.env.HOME = isolatedHome;
if (process.platform === "win32") {
  const drive = win32Path.parse(isolatedHome).root.replace(/[\\/]+$/, "");
  process.env.USERPROFILE = isolatedHome;
  process.env.HOMEDRIVE = drive;
  process.env.HOMEPATH = isolatedHome.slice(drive.length) || "\\";
  process.env.APPDATA = win32Path.join(isolatedHome, "AppData", "Roaming");
  process.env.LOCALAPPDATA = win32Path.join(isolatedHome, "AppData", "Local");
  mkdirSync(process.env.APPDATA, { recursive: true });
  mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
}

for (const key of [
  // Credentials and durable-store selection.
  "SERAI_AGENT_TOKEN",
  "SERAI_AGENT_CONFIG_PATH",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SERAI_REQUIRE_HUB_TOKEN",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE",
  "SERAI_MCP_ADVERTISE_FULL_CATALOG",
  "SERAI_HOST_COMMAND_ENABLED",
  "SERAI_AUTO_INVOKE_HOST_COMMAND",
  "SERAI_MCP_NO_AUTOSTART",
  "SERAI_MCP_HTTP_PORT",
  "SERAI_MCP_SURFACE",
  "SERAI_FORCE_DEMO",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PROJECT_REF",
  "SUPABASE_JWT_SECRET",
  // Outbound providers — a suite must never POST test text upstream.
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_AI_API_KEY",
  "SERAI_EMBEDDINGS_API_KEY",
  "SERAI_EMBEDDINGS_BASE_URL",
  "SERAI_SKILL_FORGE_EMBEDDING_PROVIDER",
  "EXA_API_KEY",
  "MEM0_API_KEY",
  "SERAI_MEM0_API_KEY",
  "COMPOSIO_API_KEY",
  "SERAI_COMPOSIO_API_KEY",
  // Fleet-attribution scope.
  "SERAI_RUN_ID",
  "SERAI_SESSION_ID",
  "SERAI_TASK_ID",
  "SERAI_LANE_ROLE",
  "SERAI_FLEET_MANIFEST",
  "SERAI_SURFACE",
  "SERAI_ACTOR_ID",
  "SERAI_WORKSPACE_ID",
  "SERAI_PROJECT_ID",
  "SERAI_STORE_MODE"
]) {
  delete process.env[key];
}

// A filesystem MCP test starts from its own unbound launch root, never the checkout
// hosting the test code. Individual binding/authority tests explicitly stamp their fixture root.
process.env.SERAI_REPO_ROOT = isolatedHome;

// FORCE_COLOR wins over NO_COLOR in Node, and agent harnesses/CI export it — which salts ANSI
// escapes through output assertions. Normalize the pair once, here.
delete process.env.FORCE_COLOR;
process.env.NO_COLOR = "1";

// A Supabase-transport hydrate claims a machine-wide slot whose default dir is the operator's
// ~/.serai/cache/hydrate-slots, the same locks the live sync daemon takes. Core moved its suite off
// that dir (syncbloat-0923 review F4); this package used the real one until now. Each file claims
// its slots in a throwaway dir under the temp dir. The path is reserved, not created: the slot code
// makes it on first claim and afterAll removes it. setup-env-scrub.test.ts pins this.
const slotDir = join(tmpdir(), `serai-mcp-test-hydrate-slots-${process.pid}-${randomUUID()}`);
process.env.SERAI_HYDRATE_SLOT_DIR = slotDir;
afterAll(() => {
  if (process.env.SERAI_HYDRATE_SLOT_DIR === slotDir) delete process.env.SERAI_HYDRATE_SLOT_DIR;
  rmSync(slotDir, { recursive: true, force: true });
});
