import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authenticateMcpRequest } from "../src/auth.js";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";

// G023 (triage-0821): apps/mcp-server/vitest.config.ts had NO setupFiles, so every suite depended
// on the invoking shell being clean. src/auth.ts reads `input.hubToken ?? env.SERAI_HUB_TOKEN` and
// then demands a verification secret, so a suite that deliberately blanks SERAI_HUB_TOKEN_SECRET /
// SUPABASE_JWT_SECRET to exercise the unauthenticated path still reached auth carrying the
// developer's ambient SERAI_HUB_TOKEN and threw before any behavioral assertion. G017/G062: the
// fleet-attribution block is the same family — inherited lane scope and store mode.
const CREDENTIAL_KEYS = [
  "SERAI_AGENT_TOKEN",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SUPABASE_JWT_SECRET",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_STORE_PATH"
] as const;

const FLEET_ATTRIBUTION_KEYS = [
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
] as const;

const PLACEHOLDER = "inherited-value-that-must-not-survive";

async function reapplySetupEnv(): Promise<void> {
  vi.resetModules();
  await import("./setup-env.js");
}

describe("mcp-server vitest setup-env scrub", () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of [...CREDENTIAL_KEYS, ...FLEET_ATTRIBUTION_KEYS, "FORCE_COLOR", "NO_COLOR"]) {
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

  it("selects a throwaway unbound MCP launch root rather than the hosting checkout", async () => {
    process.env.SERAI_REPO_ROOT = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env.SERAI_REPO_ROOT).toBe(homedir());
    expect(existsSync(join(process.env.SERAI_REPO_ROOT!, ".serai", "config.json"))).toBe(false);
  });

  it.each(CREDENTIAL_KEYS)("removes the inherited credential/store variable %s", async (key) => {
    process.env[key] = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it.each(FLEET_ATTRIBUTION_KEYS)("removes the inherited fleet-attribution variable %s", async (key) => {
    process.env[key] = PLACEHOLDER;
    await reapplySetupEnv();
    expect(process.env[key]).toBeUndefined();
  });

  it("normalizes the color pair", async () => {
    process.env.FORCE_COLOR = "3";
    delete process.env.NO_COLOR;
    await reapplySetupEnv();
    expect(process.env.FORCE_COLOR).toBeUndefined();
    expect(process.env.NO_COLOR).toBe("1");
  });

  it("leaves no ambient hub token or verification secret for a suite to trip over", () => {
    // The live invariant: the exact pair that produced the reported failure is gone before any
    // suite module initializes.
    expect(process.env.SERAI_HUB_TOKEN).toBeUndefined();
    expect(process.env.SERAI_HUB_TOKEN_SECRET).toBeUndefined();
    expect(process.env.SUPABASE_JWT_SECRET).toBeUndefined();
  });

  // The behavioral consequence: with the ambient token gone, the unauthenticated path an MCP suite
  // exercises resolves scope from its explicit input instead of throwing on a missing secret.
  it("lets the unauthenticated auth path resolve explicit scope in a scrubbed environment", () => {
    expect(
      authenticateMcpRequest({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" })
    ).toEqual({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" });
  });

  it("still fails loudly when a hub token is supplied with no verification secret", () => {
    expect(() =>
      authenticateMcpRequest({ workspaceId: "ws_demo", hubToken: "header.payload.signature" })
    ).toThrow(/SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET is not configured/);
  });
});

// The scrub above is only load-bearing if the runner actually applies it to EVERY suite. This
// package shipped with no setupFiles at all, which is what made 25 suites depend on the invoking
// shell (G023). Pin the registration, not just the module's behavior.
describe("mcp-server vitest config", () => {
  const configPath = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));

  it("registers the env scrub as a setup file for every suite", () => {
    const source = readFileSync(configPath, "utf8");
    expect(source).toMatch(/setupFiles\s*:\s*\[[^\]]*setup-env\.ts[^\]]*\]/);
  });
});

// syncbloat-0923 review F4 moved core's hydrate slots off the operator's ~/.serai. MCP suites that
// hydrate through the Supabase transport claim the same machine-wide slots, so they need the same
// throwaway dir. The passwd entry names the real home even when HOME is overridden.
describe("hydrate slot isolation", () => {
  const operatorSerai = join(userInfo().homedir, ".serai");
  const isInside = (child: string, parent: string) =>
    child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
  // SYNCBLOAT-0923-B-FU3 / PRP2-2: test/setup-env.ts gives every file a throwaway HOME.
  it("runs every file under a throwaway HOME below the runner's cache dir, never the operator's home", () => {
    const inheritedHome = process.env.MCP_TEST_INHERITED_HOME;
    expect(inheritedHome, "test/setup-env.ts must record the runner's home").toBeTruthy();
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(homedir()).not.toBe(inheritedHome);
    expect(isInside(homedir(), operatorSerai)).toBe(false);
    const base = join(
      inheritedHome!,
      ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]),
      "serai-mcp-test-homes"
    );
    expect(isInside(realpathSync(homedir()), realpathSync(base))).toBe(true);
    // Not under the temp dir: path classifiers treat /tmp and /var/folders as transient checkouts.
    expect(isInside(realpathSync(homedir()), realpathSync(tmpdir()))).toBe(false);
  });

  it("hands the throwaway HOME to spawned children", () => {
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], { encoding: "utf8" });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe(homedir());
    expect(child.stdout).not.toBe(userInfo().homedir);
  });

  // PRP2-1/PRP2-2: host-command fixtures now resolve inside the throwaway home, owner-only.
  it("builds the secure host-command fixture base inside the throwaway home, owner-only", () => {
    const base = secureFixtureBase();
    expect(isInside(base, homedir())).toBe(true);
    expect(base).not.toBe(join(userInfo().homedir, ".cache", "serai-host-command-fixtures"));
    if (process.platform !== "win32") expect(statSync(base).mode & 0o077).toBe(0);
  });

  it("points SERAI_HYDRATE_SLOT_DIR at a temp dir, never the operator's ~/.serai", () => {
    const dir = process.env.SERAI_HYDRATE_SLOT_DIR;
    expect(dir, "test/setup-env.ts must set SERAI_HYDRATE_SLOT_DIR").toBeTruthy();
    expect(isInside(dir!, operatorSerai)).toBe(false);
    expect(isInside(dir!, tmpdir())).toBe(true);
  });
});
