import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HERMETIC_DOCTOR_SPAWN_ENV, STALE_MCP_SERVER_PROCESS_TABLE } from "./helpers/doctor-hermetic-env.js";

// G017 / G062 (triage-0821): the vitest setup file scrubs credential and store env so the suite is
// hermetic, but it did NOT scrub the fleet-attribution block. Those variables are read as AMBIENT
// correlation by the CLI itself — dispatch/helpers.ts folds SERAI_RUN_ID / SERAI_TASK_ID /
// SERAI_SESSION_ID into every normalized flag set, harness-hook-core.ts lets
// SERAI_FLEET_MANIFEST invert payload-first scope precedence, and surface-detect.ts treats
// SERAI_INVOKING_SURFACE / SERAI_MCP_SURFACE / SERAI_RUNTIME_MEDIUM as trusted runtime identity.
// A suite run from inside a live lane could therefore persist fixtures against that lane's real
// run or silently reinterpret a Claude fixture as Codex before reaching an assertion.
// SERAI_STORE_MODE and SERAI_HOST_ENV_FILE are the same class: inherited host state must not aim a
// hermetic test at the repository's live mirror outbox or environment file.
//
// The setup module mutates process.env at import time, so re-importing it after poisoning the
// environment exercises the real scrub instead of asserting on whatever this shell happens to
// have exported.
const FLEET_ATTRIBUTION_KEYS = [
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
  "SERAI_STORE_MODE"
] as const;

const CREDENTIAL_KEYS = [
  "SERAI_AGENT_TOKEN",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SUPABASE_JWT_SECRET",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_STORE_PATH"
] as const;

// SYNCDAEMON-0924-IDLE: long-lived agent sessions carried SERAI_SYNC_DAEMON=0 in their process env.
// Inherited by a suite, it turns off daemon supervision and the opt-out diagnostics under test.
const SYNC_TOGGLE_KEYS = ["SERAI_SYNC_DAEMON"] as const;

// What a Claude Code session or a Codex lane exports into every child. surface-detect.ts reads the
// first two as the invoking surface and the last three as the host session carrier, so an
// in-process case or a spawned CLI that inherits `process.env` answered differently depending on
// which host launched the runner (night-1002: w7-test-hermetic, w8-doctor-hermetic).
const HOST_SESSION_MARKER_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID"
] as const;

const XDG_HOME_KEYS = ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"] as const;

// The doctor census test hook. Unset, `hub doctor` runs `ps`, and a live MCP client on the host
// becomes a `mcp-process-predates-source` restart reason for a fixture home.
const PROCESS_TABLE_KEY = "SERAI_DOCTOR_PROCESS_TABLE";

const PLACEHOLDER = "inherited-value-that-must-not-survive";

async function reapplySetupEnv(): Promise<void> {
  vi.resetModules();
  await import("./setup-env.js");
}

describe("cli vitest setup-env scrub", () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of [
      ...FLEET_ATTRIBUTION_KEYS,
      ...CREDENTIAL_KEYS,
      ...SYNC_TOGGLE_KEYS,
      ...HOST_SESSION_MARKER_KEYS,
      ...XDG_HOME_KEYS,
      PROCESS_TABLE_KEY,
      "FORCE_COLOR",
      "NO_COLOR"
    ]) {
      saved.set(key, process.env[key]);
    }
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  it.each(FLEET_ATTRIBUTION_KEYS)("removes the inherited fleet-attribution variable %s", async (key) => {
    process.env[key] = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it.each(CREDENTIAL_KEYS)("still removes the inherited credential/store variable %s", async (key) => {
    process.env[key] = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it.each(["0", "1"])("removes an inherited SERAI_SYNC_DAEMON=%s", async (value) => {
    process.env.SERAI_SYNC_DAEMON = value;
    await reapplySetupEnv();
    expect(process.env.SERAI_SYNC_DAEMON).toBeUndefined();
  });

  it.each(HOST_SESSION_MARKER_KEYS)("removes the inherited host session marker %s", async (key) => {
    process.env[key] = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it.each(XDG_HOME_KEYS)("removes inherited %s so it cannot bypass the file's private HOME", async (key) => {
    process.env[key] = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it.each([
    ["a host row", STALE_MCP_SERVER_PROCESS_TABLE],
    ["a malformed value", "not-json"],
    ["an empty string", ""]
  ])("replaces an inherited process table (%s) with the empty table", async (_case, inherited) => {
    process.env[PROCESS_TABLE_KEY] = inherited;
    await reapplySetupEnv();
    expect(process.env[PROCESS_TABLE_KEY]).toBe("[]");
  });

  it("pins the empty process table when the runner inherited none, so doctor never reads the host table by default", async () => {
    delete process.env[PROCESS_TABLE_KEY];
    await reapplySetupEnv();
    expect(process.env[PROCESS_TABLE_KEY]).toBe("[]");
    expect(JSON.parse(process.env[PROCESS_TABLE_KEY]!)).toEqual([]);
  });

  it("uses the same neutral table as the shared spawn constant", async () => {
    await reapplySetupEnv();
    expect(process.env[PROCESS_TABLE_KEY]).toBe(HERMETIC_DOCTOR_SPAWN_ENV.SERAI_DOCTOR_PROCESS_TABLE);
  });

  it("holds the host still by the time an ordinary test body runs", () => {
    // The live invariant, not a re-import: whatever this shell exported is already neutral.
    for (const key of HOST_SESSION_MARKER_KEYS) {
      expect(process.env[key], `${key} must not leak into a suite`).toBeUndefined();
    }
    expect(process.env[PROCESS_TABLE_KEY]).toBe("[]");
  });

  it("normalizes the color pair so an inherited FORCE_COLOR cannot reach a spawned CLI", async () => {
    process.env.FORCE_COLOR = "3";
    delete process.env.NO_COLOR;
    await reapplySetupEnv();
    expect(process.env.FORCE_COLOR).toBeUndefined();
    expect(process.env.NO_COLOR).toBe("1");
  });

  it("leaves the absolute tsx tsconfig pin in place (the lane-cwd guard)", async () => {
    await reapplySetupEnv();
    expect(process.env.TSX_TSCONFIG_PATH).toMatch(/^\/.*apps\/cli\/tsconfig\.source\.json$/);
  });

  it("scrubs every fleet-attribution key by the time an ordinary test body runs", () => {
    // The live invariant, not a re-import: whatever this shell exported is already gone.
    for (const key of FLEET_ATTRIBUTION_KEYS) {
      expect(process.env[key], `${key} must not leak into a suite`).toBeUndefined();
    }
  });

  it("is registered as a setup file so every suite gets the scrub", () => {
    const source = readFileSync(fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), "utf8");
    expect(source).toMatch(/setupFiles\s*:\s*\[[^\]]*setup-env\.ts[^\]]*\]/);
  });
});
