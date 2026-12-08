import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { grantCodebaseBypass, findBypassMarker as findBypassMarkerTs } from "../src/bypass-marker.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcherPath = resolve(cliRoot, "bin/dev-hook.mjs");
const hubHookSrc = resolve(cliRoot, "src/hub-hook.ts");

type FindBypassMarker = (startDir: string, env?: NodeJS.ProcessEnv, boundary?: string) => string | undefined;

// The .mjs original is import-safe: its dispatch block only runs when executed as a binary
// (the isMain guard), so importing it here just exposes the exported findBypassMarker.
let findBypassMarkerMjs: FindBypassMarker;
beforeAll(async () => {
  const mod = (await import(pathToFileURL(launcherPath).href)) as { findBypassMarker: FindBypassMarker };
  findBypassMarkerMjs = mod.findBypassMarker;
});

// Walk up to a repo-root-shaped tsx install so the hub-hook spawn test can run the CURRENT
// TypeScript source (never a stale prebuilt dist) exactly as dev-hook.mjs's fallback does.
function locateTsxCli(): string | undefined {
  let dir = cliRoot;
  for (let i = 0; i < 12; i += 1) {
    const candidate = join(dir, "node_modules", "tsx", "dist", "cli.mjs");
    try {
      statSync(candidate);
      return candidate;
    } catch {
      // keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

describe("bypass-marker (findBypassMarker: TS twin ↔ dev-hook.mjs original)", () => {
  // Boundary semantics under test (F-CLI-BYPASS-MARKER-TRUST-BOUNDARY-001), identical in both
  // twins:
  //   1. The upward walk stops at — and still INCLUDES — the boundary (os.homedir() by default;
  //      injectable third parameter so tests never monkey-patch os).
  //   2. A marker in a shared ancestor ABOVE the boundary (/Users, /tmp, /) is NEVER honored.
  //   3. A start dir entirely OUTSIDE the boundary honors no marker at all. Chosen over a
  //      "cap at repo root" fallback because this launcher cannot determine the governed
  //      project's repo root from cwd alone — refusing markers outside home is the safest
  //      behavior consistent with the marker's intent (per-directory opt-out for trees the
  //      USER owns), and the SERAI_BYPASS=1 env twin remains the explicit escape hatch.
  //   4. The env twin is checked before any path logic, so it works regardless of boundary.
  //   5. Paths are resolve()d (absolute, normalized) but NOT realpath'd — the pre-fix code did
  //      no symlink normalization and the twins keep that surface unchanged.
  describe("parity across fixture layouts", () => {
    // Every case runs BOTH implementations against the same inputs and asserts they agree, then
    // pins the shared result. If the two ever drift, the equality assertion fails first.
    function bothAgree(startDir: string, env: NodeJS.ProcessEnv, boundary: string): string | undefined {
      try { grantCodebaseBypass(startDir, boundary); } catch { /* Outside-boundary cases remain refused. */ }
      const ts = findBypassMarkerTs(startDir, env, boundary);
      const mjs = findBypassMarkerMjs(startDir, env, boundary);
      expect(ts).toBe(mjs);
      return ts;
    }

    // The tmp fixture root doubles as the injected boundary ("fake home") in the walk-mechanics
    // cases, so the walk stays observable under the boundary cap.
    it("marker at the start dir → both return that marker's absolute path", () => {
      const root = mkdtempSync(join(tmpdir(), "bypass-parity-root-"));
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
        const result = bothAgree(root, {}, root);
        expect(result).toBe(join(realpathSync(root), ".serai-bypass"));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("marker at an ancestor (within the boundary) → both walk up and return the ancestor marker", () => {
      const root = mkdtempSync(join(tmpdir(), "bypass-parity-anc-"));
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
        const nested = join(root, "notes", "deep", "nested");
        mkdirSync(nested, { recursive: true });
        const result = bothAgree(nested, {}, root);
        expect(result).toBe(join(realpathSync(root), ".serai-bypass"));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("no marker anywhere up to the boundary → both return undefined", () => {
      const root = mkdtempSync(join(tmpdir(), "bypass-parity-none-"));
      try {
        const nested = join(root, "notes", "deep");
        mkdirSync(nested, { recursive: true });
        expect(bothAgree(nested, {}, root)).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("SERAI_BYPASS=1 env twin with no marker → both return the env sentinel", () => {
      const root = mkdtempSync(join(tmpdir(), "bypass-parity-env-"));
      try {
        const result = bothAgree(root, { SERAI_BYPASS: "1" }, root);
        expect(result).toBe("env:SERAI_BYPASS");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("env precedence: SERAI_BYPASS=1 wins over a present marker file (both short-circuit to env)", () => {
      const root = mkdtempSync(join(tmpdir(), "bypass-parity-prec-"));
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
        // Even though a marker exists, the env twin is checked first, so neither impl reads the file.
        const result = bothAgree(root, { SERAI_BYPASS: "1" }, root);
        expect(result).toBe("env:SERAI_BYPASS");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("SERAI_BYPASS set to a non-'1' value is ignored → both fall through to the file walk", () => {
      const root = mkdtempSync(join(tmpdir(), "bypass-parity-off-"));
      try {
        // Only the exact string "1" activates the env twin; "0"/"true" must not.
        expect(bothAgree(root, { SERAI_BYPASS: "0" }, root)).toBeUndefined();
        writeFileSync(join(root, ".serai-bypass"), "");
        expect(bothAgree(root, { SERAI_BYPASS: "true" }, root)).toBe(join(realpathSync(root), ".serai-bypass"));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    describe("trust boundary (F-CLI-BYPASS-MARKER-TRUST-BOUNDARY-001)", () => {
      // Fixture: tmp/…/outside/home/repo/sub — `home` is the injected boundary (fake homedir),
      // `outside` its parent (stands in for /Users, /tmp, /).
      function makeTree(): { outside: string; home: string; repo: string; sub: string } {
        const outside = mkdtempSync(join(tmpdir(), "bypass-boundary-"));
        const home = join(outside, "home");
        const repo = join(home, "repo");
        const sub = join(repo, "packages", "deep");
        mkdirSync(sub, { recursive: true });
        return { outside, home, repo, sub };
      }

      it("marker AT the boundary (homedir) → honored from a repo below it (boundary is inclusive)", () => {
        const { outside, home, sub } = makeTree();
        try {
          writeFileSync(join(home, ".serai-bypass"), "");
          expect(bothAgree(sub, {}, home)).toBe(join(realpathSync(home), ".serai-bypass"));
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("marker ABOVE the boundary (shared ancestor like /Users, /tmp, /) → NOT honored", () => {
        const { outside, home, sub } = makeTree();
        try {
          // Pre-fix this was silently honored: the walk ran from cwd to filesystem root, so a
          // marker planted in ANY shared ancestor disabled governance for every repo below it.
          writeFileSync(join(outside, ".serai-bypass"), "");
          expect(bothAgree(sub, {}, home)).toBeUndefined();
          expect(bothAgree(home, {}, home)).toBeUndefined();
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("marker in a repo subdir (below the boundary) → honored, nearest marker wins", () => {
        const { outside, home, repo, sub } = makeTree();
        try {
          writeFileSync(join(repo, ".serai-bypass"), "");
          expect(bothAgree(sub, {}, home)).toBe(join(realpathSync(repo), ".serai-bypass"));
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("start dir exactly equal to the boundary → its own marker is honored", () => {
        const { outside, home } = makeTree();
        try {
          writeFileSync(join(home, ".serai-bypass"), "");
          expect(bothAgree(home, {}, home)).toBe(join(realpathSync(home), ".serai-bypass"));
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("start dir OUTSIDE the boundary (e.g. /tmp/foo) → no marker honored at all", () => {
        const { outside, home } = makeTree();
        try {
          // Markers both in the outside tree and at the boundary itself: neither may apply,
          // because the start dir is not within the boundary subtree (semantics choice 3 above).
          const foreign = join(outside, "foreign", "checkout");
          mkdirSync(foreign, { recursive: true });
          writeFileSync(join(foreign, ".serai-bypass"), "");
          writeFileSync(join(home, ".serai-bypass"), "");
          expect(bothAgree(foreign, {}, home)).toBeUndefined();
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("boundary prefix matching is component-wise: a sibling dir sharing the name prefix is outside", () => {
        const { outside, home } = makeTree();
        try {
          // `home-evil` string-starts-with `home` but is NOT inside it; naive startsWith would leak.
          const evil = join(outside, "home-evil");
          mkdirSync(evil, { recursive: true });
          writeFileSync(join(evil, ".serai-bypass"), "");
          expect(bothAgree(evil, {}, home)).toBeUndefined();
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("SERAI_BYPASS=1 env twin still applies even when the start dir is outside the boundary", () => {
        const { outside, home } = makeTree();
        try {
          const foreign = join(outside, "foreign");
          mkdirSync(foreign, { recursive: true });
          expect(bothAgree(foreign, { SERAI_BYPASS: "1" }, home)).toBe("env:SERAI_BYPASS");
        } finally {
          rmSync(outside, { recursive: true, force: true });
        }
      });

      it("boundary defaults to os.homedir() when omitted (pinned via HOME injection, not os patching)", () => {
        const { outside, home, repo } = makeTree();
        const prevHome = process.env.HOME;
        try {
          writeFileSync(join(outside, ".serai-bypass"), "");
          writeFileSync(join(home, ".serai-bypass"), "");
          // POSIX os.homedir() reads $HOME per call, so env injection controls the default
          // boundary without touching the os module.
          process.env.HOME = home;
          grantCodebaseBypass(repo, home);
          const ts = findBypassMarkerTs(repo, {});
          const mjs = findBypassMarkerMjs(repo, {});
          expect(ts).toBe(mjs);
          expect(ts).toBe(join(realpathSync(home), ".serai-bypass")); // home marker honored, outside marker ignored
        } finally {
          if (prevHome === undefined) delete process.env.HOME;
          else process.env.HOME = prevHome;
          rmSync(outside, { recursive: true, force: true });
        }
      });
    });
  });
});

describe("hub-hook entrypoint bypass", () => {
  describe("source contract", () => {
    let hookSrc = "";
    beforeAll(async () => {
      hookSrc = await readFile(hubHookSrc, "utf8");
    });

    it("resolves filesystem bypass through the event-cwd repository binding", () => {
      expect(hookSrc).toContain("const payload = parseHarnessHookPayload(rawStdin)");
      expect(hookSrc).toContain("const binding = resolveRepoBinding(projectRoot, bindingHome)");
      expect(hookSrc).not.toContain("findBypassMarker(process.cwd())");
    });

    it("reads hook stdin before repository binding or store construction", () => {
      const stdinIndex = hookSrc.indexOf("const rawStdin = await readHarnessStdin()");
      const bindingIndex = hookSrc.indexOf("resolveRepoBinding(projectRoot, bindingHome)");
      // The store call site, not the function declaration above main(): the call carries a third
      // argument (the store-mode callback), so the anchor stops before the closing parenthesis.
      const storeCall = "await runtimeStoreForCommand(command, projectRoot";
      const storeIndex = hookSrc.indexOf(storeCall);
      const bypassIndex = hookSrc.indexOf('process.env.SERAI_BYPASS === "1"');
      expect(bypassIndex).toBeGreaterThan(-1);
      expect(stdinIndex).toBeGreaterThan(-1);
      expect(bindingIndex).toBeGreaterThan(-1);
      expect(storeIndex).toBeGreaterThan(-1);
      // One store construction site only, so the ordering below covers every path to the store.
      expect(hookSrc.split(storeCall)).toHaveLength(2);
      expect(bindingIndex).toBeGreaterThan(stdinIndex);
      expect(storeIndex).toBeGreaterThan(bindingIndex);
      expect(bypassIndex).toBeLessThan(stdinIndex);
    });
  });

  // Opportunistic end-to-end proof that the hub-hook entry honors the marker in the SAME shape a
  // machine running the bundled/dist entry would. Runs the CURRENT source via tsx (so it reflects
  // this change, not a stale prebuilt dist). Skips cleanly if no tsx install is resolvable.
  const tsxCli = locateTsxCli();
  it.runIf(tsxCli !== undefined)("exits 0 with no stdout when a marker is present (tsx source run)", () => {
    // realpath'd: macOS tmpdir is a symlink, the child's process.cwd() reports the real path, and
    // the boundary check does no symlink resolution — HOME must match the cwd form byte-for-byte.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "bypass-hubhook-")));
    try {
      writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
      // Source resolution mirrors dev-hook.mjs's tsx fallback; NODE_NO_WARNINGS keeps the loader
      // from polluting stderr. Strip any ambient SERAI_BYPASS so the marker file is what's tested.
      // HOME points at the fixture root so the marker sits AT the child's boundary (os.homedir());
      // the real tmpdir is outside the real home, where markers are no longer honored.
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        HOME: root,
        USERPROFILE: root,
        TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH ?? resolve(cliRoot, "tsconfig.source.json")
      };
      delete childEnv.SERAI_BYPASS;
      const result = spawnSync(
        process.execPath,
        [tsxCli as string, hubHookSrc, "hook-prompt", "--surface", "claude-code", "--harness"],
        { encoding: "utf8", timeout: 60_000, cwd: root, env: childEnv }
      );
      expect(result.status).toBe(0);
      // No hook decision may reach stdout — that is the load-bearing "nothing injected" guarantee.
      expect(result.stdout).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
