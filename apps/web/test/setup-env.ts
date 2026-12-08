// Keep web tests hermetic when an agent shell exports live runtime credentials.
// Individual tests opt into environment-backed behavior with vi.stubEnv.
//
// SERAI_ACCESS_MODE / SERAI_ACCESS_ALLOWLIST are cleared for the same reason, and the
// direction is deliberate: unset resolves to CLOSED (access-control.ts fails safe), so a
// suite that exercises the open product must say so explicitly rather than inheriting an
// operator's shell. That is why suites covering post-launch behavior set
// `process.env.SERAI_ACCESS_MODE = "open"` in their own setup.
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
// transient checkouts. WEB_TEST_INHERITED_HOME records that starting home once per process, so a
// later file in the same worker does not nest under the previous file's (removed) home. The holder on
// globalThis lets a re-import inside a test reuse the home. afterAll removes only this file's home;
// the shared base is never removed, because concurrent suites race on it. Spawned children inherit
// the throwaway home. Opt-out is explicit and per test: a case that needs a particular home assigns
// HOME (and restores it) itself, and the next file still starts from a fresh throwaway home.
const inheritedHome = (process.env.WEB_TEST_INHERITED_HOME ??= process.env.HOME || userInfo().homedir);
const isolatedHomeHolder = globalThis as typeof globalThis & { __seraiWebTestIsolatedHome?: string };
const reusableHome = isolatedHomeHolder.__seraiWebTestIsolatedHome;
if (!reusableHome || !existsSync(reusableHome)) {
  const homeBase = join(inheritedHome, ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]), "serai-web-test-homes");
  mkdirSync(homeBase, { recursive: true, mode: 0o700 });
  const createdHome = mkdtempSync(join(homeBase, "home-"));
  isolatedHomeHolder.__seraiWebTestIsolatedHome = createdHome;
  afterAll(() => {
    if (isolatedHomeHolder.__seraiWebTestIsolatedHome === createdHome) delete isolatedHomeHolder.__seraiWebTestIsolatedHome;
    rmSync(createdHome, { recursive: true, force: true });
  });
}
// HOME alone isolates a POSIX process. On Windows `homedir()` follows USERPROFILE, Git falls back to
// HOMEDRIVE + HOMEPATH, and per-user state sits under APPDATA / LOCALAPPDATA, so all of them move.
const isolatedHome = isolatedHomeHolder.__seraiWebTestIsolatedHome!;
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
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_PROJECT_REF",
  "SUPABASE_JWT_SECRET",
  "SERAI_HUB_TOKEN_SECRET",
  "SERAI_MASTER_KEK",
  "SERAI_RUNTIME_MODE",
  "SERAI_FORCE_DEMO",
  "VEGRUN_FORCE_DEMO",
  "SERAI_STORE_PATH",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_AI_API_KEY",
  "SERAI_EMBEDDINGS_API_KEY",
  "EXA_API_KEY",
  "MEM0_API_KEY",
  "SERAI_MEM0_API_KEY",
  "COMPOSIO_API_KEY",
  "SERAI_COMPOSIO_API_KEY",
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST"
]) {
  delete process.env[key];
}

// Web fixture data is explicitly opted in; durable SERAI_STORE_PATH still requires auth.
process.env.SERAI_WEB_DEMO = "1";

// A Supabase-transport hydrate claims a machine-wide slot whose default dir is the operator's
// ~/.serai/cache/hydrate-slots, the same locks the live sync daemon takes. Core moved its suite off
// that dir (syncbloat-0923 review F4); this package used the real one until now. Each file claims
// its slots in a throwaway dir under the temp dir. The path is reserved, not created: the slot code
// makes it on first claim and afterAll removes it. setup-env-isolation.test.ts pins this.
const slotDir = join(tmpdir(), `serai-web-test-hydrate-slots-${process.pid}-${randomUUID()}`);
process.env.SERAI_HYDRATE_SLOT_DIR = slotDir;
afterAll(() => {
  if (process.env.SERAI_HYDRATE_SLOT_DIR === slotDir) delete process.env.SERAI_HYDRATE_SLOT_DIR;
  rmSync(slotDir, { recursive: true, force: true });
});
