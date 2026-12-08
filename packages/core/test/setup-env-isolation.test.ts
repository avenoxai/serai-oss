import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { acquireHydrateMachineSlot, hydrateSlotDir } from "../src/supabase/hydrate-politeness.js";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";

// syncbloat-0923 review F4: every full refresh in the core suite claimed a machine-wide hydrate slot
// in the operator's real ~/.serai/cache/hydrate-slots, the same locks the live sync daemon takes.
// test/setup-env.ts now points SERAI_HYDRATE_SLOT_DIR at a throwaway dir per file.

// The passwd entry does not follow HOME, so it names the operator's real home even under an override.
const operatorSerai = join(userInfo().homedir, ".serai");

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

describe("core test isolation from operator state", () => {
  // SYNCBLOAT-0923-B-FU3 / PRP2-2: test/setup-env.ts gives every file a throwaway HOME.
  it("runs every file under a throwaway HOME below the runner's cache dir, never the operator's home", () => {
    const inheritedHome = process.env.CORE_TEST_INHERITED_HOME;
    expect(inheritedHome, "test/setup-env.ts must record the runner's home").toBeTruthy();
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(homedir()).not.toBe(inheritedHome);
    expect(isInside(homedir(), operatorSerai)).toBe(false);
    const base = join(
      inheritedHome!,
      ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]),
      "serai-core-test-homes"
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

  it("resolves a throwaway slot dir under the temp dir, never the operator's ~/.serai", () => {
    const dir = hydrateSlotDir();
    expect(isInside(dir, operatorSerai)).toBe(false);
    expect(isInside(dir, tmpdir())).toBe(true);
    // Reserved, not created: a file whose tests are all skipped never runs afterAll, and an eagerly
    // created dir leaked there (3 per core suite run). This case runs before any claim in this file.
    expect(existsSync(dir)).toBe(false);
  });

  it("claims a default-dir slot inside that throwaway dir", async () => {
    const handle = await acquireHydrateMachineSlot({ slots: 1, maxWaitMs: 0, warn: vi.fn() });
    try {
      expect(handle.acquired).toBe(true);
      expect(dirname(handle.slotPath!)).toBe(process.env.SERAI_HYDRATE_SLOT_DIR);
    } finally {
      await handle.release();
    }
  });

  it("is registered as a setup file so every core file runs isolated", () => {
    const source = readFileSync(fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), "utf8");
    expect(source).toMatch(/setupFiles\s*:\s*\[[^\]]*setup-env\.ts[^\]]*\]/);
  });
});

describe("hydrateSlotDir", () => {
  it("honours SERAI_HYDRATE_SLOT_DIR, trimmed", () => {
    expect(hydrateSlotDir({ SERAI_HYDRATE_SLOT_DIR: "  /var/lib/serai/slots  " } as NodeJS.ProcessEnv)).toBe("/var/lib/serai/slots");
  });

  it.each([undefined, "", "   "])("falls back to ~/.serai/cache/hydrate-slots for %j", (value) => {
    const env = (value === undefined ? {} : { SERAI_HYDRATE_SLOT_DIR: value }) as NodeJS.ProcessEnv;
    expect(hydrateSlotDir(env)).toBe(join(homedir(), ".serai", "cache", "hydrate-slots"));
  });
});
