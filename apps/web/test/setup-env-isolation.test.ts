import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";

// syncbloat-0923 review F4 moved core's hydrate slots off the operator's ~/.serai. Web suites that
// hydrate through the Supabase transport claim the same machine-wide slots, so test/setup-env.ts
// gives them the same throwaway dir. The passwd entry names the real home even when HOME is overridden.
const operatorSerai = join(userInfo().homedir, ".serai");

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

describe("web test isolation from operator state", () => {
  // SYNCBLOAT-0923-B-FU3 / PRP2-2: test/setup-env.ts gives every file a throwaway HOME.
  it("runs every file under a throwaway HOME below the runner's cache dir, never the operator's home", () => {
    const inheritedHome = process.env.WEB_TEST_INHERITED_HOME;
    expect(inheritedHome, "test/setup-env.ts must record the runner's home").toBeTruthy();
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(homedir()).not.toBe(inheritedHome);
    expect(isInside(homedir(), operatorSerai)).toBe(false);
    const base = join(
      inheritedHome!,
      ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]),
      "serai-web-test-homes"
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

  it("points SERAI_HYDRATE_SLOT_DIR at a temp dir, never the operator's ~/.serai", () => {
    const dir = process.env.SERAI_HYDRATE_SLOT_DIR;
    expect(dir, "test/setup-env.ts must set SERAI_HYDRATE_SLOT_DIR").toBeTruthy();
    expect(isInside(dir!, operatorSerai)).toBe(false);
    expect(isInside(dir!, tmpdir())).toBe(true);
  });
});
