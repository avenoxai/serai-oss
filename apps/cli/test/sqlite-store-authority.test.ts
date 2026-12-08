import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPAWN_SUITE_TIMEOUT_MS } from "./spawn-suite-timeouts.js";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { runSyncDaemon } from "../src/sync-daemon.js";
import { buildSyncDaemonSpawnEnv, syncDaemonSupervisionRefusal } from "../src/sync-daemon-ensure.js";
import { handleStoreImportSupabaseCommand, handleStoreVerifyCommand } from "../src/handlers/store.js";
import { printHumanForCommand } from "../src/dispatch/print-human.js";
import { selectFleetRealtimeClient } from "../src/fleet-conductor.js";
afterEach(() => { vi.unstubAllEnvs(); });
it("exposes deferred methods for inspection without selecting or opening a store", async () => {
  const home = mkdtempSync(join(tmpdir(), "serai-deferred-store-home-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  try {
    await import("../src/cli-entry-state.js");
    const { runtimeStore } = await import("../src/runtime-store.js");
    expect("snapshot" in runtimeStore).toBe(true);
    const snapshot = vi.spyOn(runtimeStore, "snapshot");
    expect(snapshot).not.toHaveBeenCalled();
    snapshot.mockRestore();
    expect(() => runtimeStore.snapshot()).toThrow(/Runtime store not initialized/);
    expect(existsSync(join(home, ".serai", "hub.sqlite"))).toBe(false);
  } finally { vi.restoreAllMocks(); vi.resetModules(); rmSync(home, { recursive: true, force: true }); }
});
it("uses fleet polling under SQLite even with hosted credentials present", () => {
  vi.stubEnv("SERAI_STORE_MODE", "sqlite");
  vi.stubEnv("SUPABASE_URL", "https://fixture.invalid");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"));
  expect(selectFleetRealtimeClient()).toBeUndefined();
});
it("refuses hosted daemon construction even with an explicit supervision opt-in", async () => {
  vi.stubEnv("SERAI_STORE_MODE", "sqlite"); vi.stubEnv("SERAI_SYNC_DAEMON", "1");
  expect(syncDaemonSupervisionRefusal({})).toBe("store-path");
  expect(buildSyncDaemonSpawnEnv({ SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: "/fixture/hub.sqlite" }).SERAI_STORE_MODE).toBe("sqlite");
  await expect(runSyncDaemon()).resolves.toEqual({ started: false, reason: "local-store-authority" });
});
it("renders doctor store authority and file", () => {
  const lines: string[] = [];
  printHumanForCommand("doctor", { store: { backend: "sqlite", authority: "sqlite", localPath: "/fixture/hub.sqlite" }, surfaces: [] }, (line) => lines.push(line));
  expect(lines.join("\n")).toContain("sqlite (authority=sqlite) file=/fixture/hub.sqlite");
});
it("import and verification require explicit paths and independent import credentials", async () => {
  await expect(handleStoreImportSupabaseCommand({})).rejects.toThrow(/destination/);
  await expect(handleStoreImportSupabaseCommand({ destination: "/fixture/hub.sqlite" }, { env: {} })).rejects.toThrow(/SERAI_IMPORT_SUPABASE_READ_KEY/);
  await expect(handleStoreVerifyCommand({})).rejects.toThrow(/source/);
});

it("fresh connect persists a SQLite identity that subsequent hooks and doctor reuse without store env", async () => {
  const home = mkdtempSync(join(tmpdir(), "serai-local-connect-home-"));
  const project = mkdtempSync(join(tmpdir(), "serai-local-connect-project-"));
  mkdirSync(join(project, ".git")); mkdirSync(join(home, ".codex"));
  const env = { SERAI_RUNTIME_MODE: "", SERAI_STORE_MODE: "", SERAI_STORE_PATH: "", SERAI_SYNC_DAEMON: "0" };
  try {
    const connected = await runHub(["connect", "--homeDir", home, "--projectRoot", project, "--surfaces", "codex", "--json"], env);
    expect(connected.code, connected.stderr || connected.stdout).toBe(0);
    const payload = parseJson(connected.stdout) as { enrollment: { backend: string; storePath: string } };
    expect(payload.enrollment.backend).toBe("sqlite"); expect(payload.enrollment.storePath).toBe(join(home, ".serai", "hub.sqlite"));
    expect(JSON.parse(readFileSync(join(project, ".serai", "config.json"), "utf8"))).toMatchObject({ localStore: { mode: "sqlite" } });
    const doctor = await runHub(["doctor", "--homeDir", home, "--projectRoot", project, "--surface", "codex", "--json"], env);
    expect(doctor.code, doctor.stderr || doctor.stdout).toBe(0);
    expect(parseJson(doctor.stdout)).toMatchObject({ store: { backend: "sqlite", authority: "sqlite" } });
    const hook = await runHub(["hook-stop", "--surface", "codex", "--homeDir", home, "--projectRoot", project, "--skillCloseoutUnavailable", "no_session_scope", "--json"], env, "", project);
    expect(hook.code, hook.stderr || hook.stdout).toBe(0);
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true }); }
}, SPAWN_SUITE_TIMEOUT_MS);
