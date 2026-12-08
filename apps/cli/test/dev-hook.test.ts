import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BUILD_TIE_SETTLE_MS, buildIsFresh, enableCompileCacheBestEffort } from "../bin/dev-hook.mjs";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcherPath = resolve(cliRoot, "bin/dev-hook.mjs");

describe("bin/dev-hook.mjs (dev-mode hook launcher)", () => {
  it("runs the CLI end-to-end regardless of dist freshness (`help` exits 0)", () => {
    // Fresh dist → in-process dist import; stale/missing dist → tsx + src fallback.
    // Both paths must serve a working CLI, so this passes whether or not the repo
    // was built before the test run.
    const result = spawnSync(process.execPath, [launcherPath, "help"], {
      encoding: "utf8",
      timeout: 60_000
    });
    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/USAGE|hub/i);
  });

  it("replays a large harness payload without truncating its terminal tool fields", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-dev-hook-replay-")));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      mkdirSync(join(root, ".serai"), { recursive: true });
      writeFileSync(
        join(root, ".serai", "config.json"),
        JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        SERAI_ENV_FILE: join(root, "missing.env"),
        SERAI_RUNTIME_MODE: "demo",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_STORE_PATH: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: ""
      };
      delete env.FORCE_COLOR;
      delete env.SERAI_BYPASS;
      const payload = JSON.stringify({
        cwd: root,
        padding: "payload-byte".repeat(32 * 1024),
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" }
      });
      const result = spawnSync(
        process.execPath,
        [launcherPath, "hook-pretool", "--surface", "codex", "--harness"],
        { cwd: root, env, input: payload, encoding: "utf8", timeout: 90_000 }
      );

      expect(result.status).toBe(2);
      expect(`${result.stdout}${result.stderr}`).toMatch(/block|deny|destructive/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  describe(".serai-bypass — per-directory harness opt-out (full access)", () => {
    // Serai hooks are wired user-globally, so they fire in every project on the machine.
    // A `.serai-bypass` marker at the project root (or any ancestor UP TO os.homedir()) must make
    // the launcher exit 0 SILENTLY before doing any work: no injection, no gate, no receipt — the
    // vault agent runs completely unhassled.
    //
    // The fixture roots live under the OS tmpdir — OUTSIDE the real home, where markers are no
    // longer honored (F-CLI-BYPASS-MARKER-TRUST-BOUNDARY-001) — so the marker cases inject
    // HOME=<fixture root> into the child, making the fixture the child's os.homedir(). Fixture
    // roots are realpath'd because macOS tmpdir is a symlink (/var → /private/var): the child's
    // process.cwd() reports the real path while $HOME stays verbatim, and the boundary check does
    // NO symlink resolution (matching the pre-fix code) — a mismatch fails closed (governance on).
    function runHook(cwd: string, args: string[], env: Record<string, string | undefined> = {}) {
      return spawnSync(process.execPath, [launcherPath, ...args], {
        encoding: "utf8",
        timeout: 60_000,
        cwd,
        env: { ...process.env, ...env }
      });
    }

    it("exits 0 with zero output for every hook shape when the marker is present", () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypass-")));
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
        for (const args of [
          ["hook-prompt", "--surface", "claude-code", "--harness"],
          ["hook-pretool", "--surface", "claude-code", "--harness"],
          ["session-start", "--surface", "claude-code", "--harness"]
        ]) {
          const result = runHook(root, args, { HOME: root, USERPROFILE: root });
          expect(result.status).toBe(0);
          expect(result.stdout).toBe("");
          expect(result.stderr).toBe("");
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("inherits the marker from an ancestor directory (subdirs of a bypassed vault)", () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypass-")));
      try {
        writeFileSync(join(root, ".serai-bypass"), "");
      grantCodebaseBypass(root, root);
        const nested = join(root, "notes", "deep");
        mkdirSync(nested, { recursive: true });
        const result = runHook(nested, ["hook-prompt", "--surface", "claude-code", "--harness"], {
          HOME: root,
          USERPROFILE: root
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("does NOT honor a marker in an ancestor ABOVE the home boundary (trust-boundary regression)", () => {
      // outer/.serai-bypass + HOME=outer/home + cwd=outer/home/repo: the marker sits ABOVE the
      // child's homedir (like /Users or /tmp), so the boundary check must NOT honor it —
      // governance must stay ON and the hook must RUN, not silently exit 0. Since the
      // unbound-repo model also silences hooks in an unbound tree, we BIND the repo (write
      // .serai/config.json) so this test isolates the trust-boundary invariant: a marker above
      // the home boundary must not bypass a *governed* repo. Pre-fix the bypass walk ran to
      // filesystem root and honored the out-of-boundary marker, producing the silent signature.
      const outer = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypass-above-")));
      try {
        writeFileSync(join(outer, ".serai-bypass"), "");
        const home = join(outer, "home");
        const repo = join(home, "repo");
        mkdirSync(join(repo, ".serai"), { recursive: true });
        mkdirSync(join(repo, ".git"), { recursive: true });
        writeFileSync(
          join(repo, ".serai", "config.json"),
          JSON.stringify({ workspace: "ws_boundary", project: "proj_boundary", schemaVersion: 1 })
        );
        const result = runHook(repo, ["hook-prompt", "--surface", "claude-code", "--harness"], {
          HOME: home,
          USERPROFILE: home
        });
        const silentBypass = result.status === 0 && result.stdout === "" && result.stderr === "";
        expect(silentBypass).toBe(false);
      } finally {
        rmSync(outer, { recursive: true, force: true });
      }
    }, 90_000);

    it("honors the SERAI_BYPASS=1 env twin without any marker file", () => {
      const root = mkdtempSync(join(tmpdir(), "serai-nobypass-"));
      try {
        const result = runHook(root, ["hook-prompt", "--surface", "claude-code", "--harness"], { SERAI_BYPASS: "1" });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("pins payload buffering and payload-root classification ahead of env and freshness work", async () => {
      const launcherSrc = await readFile(launcherPath, "utf8");
      const stdinIndex = launcherSrc.indexOf("bufferedHarnessStdin = readHarnessPayloadBuffer()");
      const bindingIndex = launcherSrc.indexOf("resolveLauncherRepoBinding(projectRoot, process.env, home)");
      const chdirIndex = launcherSrc.indexOf("process.chdir(projectRoot)");
      const envIndex = launcherSrc.indexOf("applyEnvFile(process.env.SERAI_ENV_FILE");
      const freshnessIndex = launcherSrc.indexOf("newestSrc = Math.max(newestSourceMtime(srcDir)");
      expect(stdinIndex).toBeGreaterThan(-1);
      expect(bindingIndex).toBeGreaterThan(stdinIndex);
      expect(chdirIndex).toBeGreaterThan(bindingIndex);
      expect(envIndex).toBeGreaterThan(chdirIndex);
      expect(freshnessIndex).toBeGreaterThan(envIndex);
      expect(launcherSrc).not.toContain("resolveLauncherRepoBinding(process.cwd())");
    });
  });

  describe("source contract", () => {
    let launcherSrc = "";
    let resolverSrc = "";
    let buildScriptSrc = "";
    let launcherGeneratorSrc = "";
    beforeAll(async () => {
      launcherSrc = await readFile(launcherPath, "utf8");
      resolverSrc = await readFile(resolve(cliRoot, "src/hub-invocation.ts"), "utf8");
      buildScriptSrc = await readFile(resolve(cliRoot, "scripts/build-hub-hook-bundle.mjs"), "utf8");
      launcherGeneratorSrc = await readFile(resolve(cliRoot, "scripts/hub-launcher-source.mjs"), "utf8");
    });

    it("takes the dist fast path only when dist is strictly newer than every hook source file", () => {
      expect(launcherSrc).toContain("const distTarget = slimHook ? join(cliRoot, \"dist\", \"hub-hook.js\") : distEntry;");
      expect(launcherSrc).toContain('const coreSrcDir = join(repoRoot, "packages", "core", "src");');
      expect(launcherSrc).toContain("newestSrc = Math.max(newestSourceMtime(srcDir), newestSourceMtime(coreSrcDir))");
      expect(launcherSrc).toContain("newestSourceMtime(coreSrcDir)");
      expect(launcherSrc).toContain("bundleIsFresh = buildIsFresh(statSync(bundleTarget).mtimeMs, newestSrc)");
      expect(launcherSrc).toContain("distIsFresh = buildIsFresh(statSync(distTarget).mtimeMs, newestSrc)");
      // No verdict may accept an equal stamp outright; `buildIsFresh` is the only comparison.
      expect(launcherSrc).not.toContain(">= newestSrc");
      // One stat per candidate and one clock read at most: the freshness rule adds no file access.
      expect(launcherSrc.match(/statSync\((?:bundleTarget|distTarget)\)/g)).toHaveLength(2);
      // The freshness scan must cover nested src directories, not just the top level.
      expect(launcherSrc).toContain("newest = Math.max(newest, newestSourceMtime(path))");
    });

    it("falls back to tsx + src so a stale dist can never serve old code", () => {
      expect(launcherSrc).toContain('const srcTarget = join(srcDir, slimHook ? "hub-hook.ts" : "index.ts");');
      expect(launcherSrc).toContain("process.argv = [process.argv[0], distTarget, ...process.argv.slice(2)]");
      expect(launcherSrc).toContain("[tsxCli, srcTarget, ...process.argv.slice(2)]");
      expect(launcherSrc).toContain('input: bufferedHarnessStdin, stdio: ["pipe", "inherit", "inherit"]');
      // Hook semantics ride on exit codes (2 = block); the fallback must propagate them.
      expect(launcherSrc).toContain("process.exit(result.status ?? 1)");
    });

    it("enables the compile cache before dispatching either fresh dist target", () => {
      const cacheCall = 'await enableCompileCacheBestEffort(join(cliRoot, "dist", ".compile-cache"))';
      const bundleBranch = launcherSrc.indexOf("if (bundleIsFresh)");
      const distBranch = launcherSrc.indexOf("} else if (distIsFresh)");
      const sourceBranch = launcherSrc.indexOf("} else {", distBranch);
      expect(bundleBranch).toBeGreaterThan(-1);
      const bundleCacheCall = launcherSrc.indexOf(cacheCall, bundleBranch);
      expect(bundleCacheCall).toBeGreaterThan(bundleBranch);
      expect(bundleCacheCall).toBeLessThan(distBranch);
      const distCacheCall = launcherSrc.indexOf(cacheCall, distBranch);
      expect(distCacheCall).toBeGreaterThan(distBranch);
      expect(distCacheCall).toBeLessThan(launcherSrc.indexOf("await import(pathToFileURL(distTarget).href)", distBranch));
      expect(sourceBranch).toBeGreaterThan(distCacheCall);
      expect(launcherSrc.slice(sourceBranch)).not.toContain(cacheCall);
    });

    it("a missing dist or unreadable src degrades to the tsx path, never the stale dist", () => {
      expect(launcherSrc).toContain("distIsFresh = false; // missing dist or unreadable src");
    });

    it("enables fast token estimates only for constant-fire hook entrypoints", () => {
      expect(launcherSrc).toContain('if (slimHook) process.env.SERAI_TOKENIZER_FAST_ESTIMATE ??= "1";');
      expect(launcherGeneratorSrc).toContain('process.env.SERAI_TOKENIZER_FAST_ESTIMATE ??= "1";');
      expect(buildScriptSrc).toContain('launcherSource("./hub-hook.bundle.mjs", { tokenizerFastEstimate: true })');
      expect(buildScriptSrc).toContain('launcherSource("./index.js", { loadRepoEnv: true })');
      expect(buildScriptSrc).toContain('"gpt-tokenizer/*"');
    });

    it("hub connect wires the launcher ahead of bare tsx in dev mode", () => {
      expect(resolverSrc).toContain('resolve(dirname(absEntry), "..", "bin", "dev-hook.mjs")');
      const launcherIndex = resolverSrc.indexOf("dev-hook.mjs");
      const tsxIndex = resolverSrc.indexOf("locateTsxBin(absEntry, fileExists)");
      expect(launcherIndex).toBeGreaterThan(-1);
      expect(tsxIndex).toBeGreaterThan(launcherIndex);
    });
  });

  describe("build freshness against the source frontier", () => {
    // A private copy of the launcher inside a fake checkout: the launcher derives every path
    // from its own location, so the copy sees only these stamped fixtures. Each dispatch target
    // prints its own name; the fake tsx stands in for the source fallback.
    // Two frontiers, both fixed. A stamp from the past is settled: it is far older than the
    // launcher's tie window. A stamp in the future is never settled, whenever the suite runs, so
    // it stands for "written a moment ago" without racing the real clock.
    const SETTLED_AT = Date.parse("2026-08-27T12:00:00.000Z");
    const UNSETTLED_AT = Date.parse("2100-01-01T00:00:00.000Z");
    const roots: string[] = [];

    function stamp(path: string, mtimeMs: number): void {
      utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
    }

    function fixture(
      offsets: { dist?: number; hookDist?: number; bundle?: number; coreSource?: number },
      sourceAt: number
    ) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-dev-hook-fresh-")));
      roots.push(root);
      const cli = join(root, "apps", "cli");
      const write = (path: string, body: string, mtimeMs: number) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, body, "utf8");
        stamp(path, mtimeMs);
      };
      const target = (name: string) => `process.stdout.write(${JSON.stringify(name)});\n`;
      copyFileSync(launcherPath, (mkdirSync(join(cli, "bin"), { recursive: true }), join(cli, "bin", "dev-hook.mjs")));
      copyFileSync(resolve(cliRoot, "startup-color-env.mjs"), join(cli, "startup-color-env.mjs"));
      write(join(cli, "src", "index.ts"), "// cli source\n", sourceAt - 60_000);
      write(join(cli, "src", "nested", "hub-hook.ts"), "// nested cli source\n", sourceAt);
      write(join(root, "packages", "core", "src", "index.ts"), "// core source\n", sourceAt + (offsets.coreSource ?? -60_000));
      write(join(cli, "node_modules", "tsx", "dist", "cli.mjs"), target("source"), sourceAt - 60_000);
      if (offsets.dist !== undefined) write(join(cli, "dist", "index.js"), target("dist"), sourceAt + offsets.dist);
      if (offsets.hookDist !== undefined) write(join(cli, "dist", "hub-hook.js"), target("hook-dist"), sourceAt + offsets.hookDist);
      if (offsets.bundle !== undefined) write(join(cli, "dist", "hub-hook.bundle.mjs"), target("bundle"), sourceAt + offsets.bundle);
      return { root, launcher: join(cli, "bin", "dev-hook.mjs") };
    }

    function launcherEnv(root: string): NodeJS.ProcessEnv {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        SERAI_ENV_FILE: join(root, "missing.env")
      };
      delete env.FORCE_COLOR;
      delete env.SERAI_BYPASS;
      delete env.TSX_TSCONFIG_PATH;
      return env;
    }

    function dispatch(offsets: Parameters<typeof fixture>[0], sourceAt: number): string {
      const { root, launcher } = fixture(offsets, sourceAt);
      const result = spawnSync(process.execPath, [launcher, "probe"], {
        encoding: "utf8",
        env: launcherEnv(root),
        timeout: 60_000
      });
      expect(result.status).toBe(0);
      return result.stdout;
    }

    function dispatchHarnessHook(offsets: Parameters<typeof fixture>[0], sourceAt: number): string {
      const { root, launcher } = fixture(offsets, sourceAt);
      const project = join(root, "project");
      mkdirSync(join(project, ".git"), { recursive: true });
      mkdirSync(join(project, ".serai"), { recursive: true });
      writeFileSync(
        join(project, ".serai", "config.json"),
        JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })
      );
      const result = spawnSync(process.execPath, [launcher, "hook-pretool", "--surface", "codex", "--harness"], {
        cwd: project,
        encoding: "utf8",
        env: launcherEnv(root),
        input: JSON.stringify({ cwd: project, tool_name: "Bash", tool_input: { command: "true" } }),
        timeout: 60_000
      });
      expect(result.status).toBe(0);
      return result.stdout;
    }

    afterAll(() => {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    it.each([
      ["a build stamped strictly after the newest source runs in-process", { dist: 1 }, "dist"],
      ["a build sharing the newest source's stamp is not trusted", { dist: 0 }, "source"],
      ["a build older than the newest source is not trusted", { dist: -1 }, "source"],
      ["a missing build falls back to source", {}, "source"],
      ["a tie with a nested CLI source file counts even when the entry file is older", { dist: 0, coreSource: -120_000 }, "source"],
      ["a tie with the core source tree alone is not trusted", { dist: 30_000, coreSource: 30_000 }, "source"],
      ["a build newer than both source trees runs in-process", { dist: 30_001, coreSource: 30_000 }, "dist"]
    ] as const)("inside the tie window: %s", (_name, offsets, expected) => {
      expect(dispatch(offsets, UNSETTLED_AT)).toBe(expected);
    });

    it.each([
      ["a build stamped strictly after the newest source runs in-process", { dist: 1 }, "dist"],
      ["a build sharing the newest source's stamp is trusted, so a tie is not stale forever", { dist: 0 }, "dist"],
      ["a build sharing the core source tree's stamp is trusted", { dist: 30_000, coreSource: 30_000 }, "dist"],
      ["a build older than the newest source is still not trusted", { dist: -1 }, "source"],
      ["a build older than the core source tree is still not trusted", { dist: 29_999, coreSource: 30_000 }, "source"],
      ["a missing build falls back to source", {}, "source"]
    ] as const)("after the tie window: %s", (_name, offsets, expected) => {
      expect(dispatch(offsets, SETTLED_AT)).toBe(expected);
    });

    it.each([
      ["a strictly newer bundle is the hook fast path", { bundle: 1, hookDist: 1 }, "bundle"],
      ["a tied bundle yields to a strictly newer hook dist", { bundle: 0, hookDist: 1 }, "hook-dist"],
      ["a tied bundle and a tied hook dist both yield to source", { bundle: 0, hookDist: 0 }, "source"],
      ["a tied hook dist does not hide behind a full-CLI dist that is newer", { hookDist: 0, dist: 1 }, "source"]
    ] as const)("harness hook inside the tie window: %s", (_name, offsets, expected) => {
      expect(dispatchHarnessHook(offsets, UNSETTLED_AT)).toBe(expected);
    });

    it.each([
      ["a tied bundle is the hook fast path again", { bundle: 0, hookDist: 0 }, "bundle"],
      ["a tied hook dist runs when there is no bundle", { hookDist: 0 }, "hook-dist"],
      ["an older bundle still yields to a tied hook dist", { bundle: -1, hookDist: 0 }, "hook-dist"],
      ["an older bundle and an older hook dist still yield to source", { bundle: -1, hookDist: -1 }, "source"]
    ] as const)("harness hook after the tie window: %s", (_name, offsets, expected) => {
      expect(dispatchHarnessHook(offsets, SETTLED_AT)).toBe(expected);
    });
  });

  describe("buildIsFresh", () => {
    const AT = Date.parse("2026-08-27T12:00:00.000Z");
    const never = () => {
      throw new Error("the clock must not be read when the stamps differ");
    };

    it.each([
      ["one millisecond newer", AT + 1, AT, true],
      ["a fraction of a millisecond newer", AT + 0.001, AT, true],
      ["one millisecond older", AT - 1, AT, false],
      ["any build against a source tree with no stamped file", AT, 0, true],
      ["any build against an unreadable source tree", AT, Number.POSITIVE_INFINITY, false],
      ["a build stamp that is not a number", Number.NaN, AT, false],
      ["a source frontier that is not a number", AT, Number.NaN, false]
    ] as const)("decides %s without reading the clock", (_name, build, source, expected) => {
      expect(buildIsFresh(build, source, never)).toBe(expected);
    });

    it.each([
      ["just written", 0, false],
      ["one millisecond short of the window", BUILD_TIE_SETTLE_MS - 1, false],
      ["exactly the window old", BUILD_TIE_SETTLE_MS, true],
      ["a day old", 86_400_000, true],
      ["stamped in the future", -1, false],
      ["stamped far in the future", -86_400_000, false]
    ] as const)("an equal stamp %s (age %d ms) reads fresh=%s", (_name, ageMs, expected) => {
      const now = vi.fn(() => AT + ageMs);
      expect(buildIsFresh(AT, AT, now)).toBe(expected);
      expect(now).toHaveBeenCalledTimes(1);
    });

    it("keeps the window longer than the coarsest filesystem timestamp tick", () => {
      // FAT stamps modification times in two-second steps; nothing a dev tree lives on is coarser.
      expect(BUILD_TIE_SETTLE_MS).toBeGreaterThan(2_000);
    });
  });

  describe("compile cache compatibility", () => {
    it("enables the cache when the runtime provides it", async () => {
      const enableCompileCache = vi.fn();
      await enableCompileCacheBestEffort("/tmp/serai-cache", async () => ({ enableCompileCache }));
      expect(enableCompileCache).toHaveBeenCalledWith("/tmp/serai-cache");
    });

    it.each([
      ["is unavailable", async () => ({})],
      ["cannot be imported", async () => { throw new Error("module unavailable"); }],
      ["throws", async () => ({
        enableCompileCache: () => {
          throw new Error("cache unavailable");
        }
      })]
    ])("allows dispatch to continue when enableCompileCache %s", async (_label, loadNodeModule) => {
      await expect(enableCompileCacheBestEffort("/tmp/serai-cache", loadNodeModule)).resolves.toBeUndefined();
    });

    it.each(["available", "unavailable", "throws"] as const)(
      "dispatches fresh dist with preserved argv when the cache API is %s",
      (mode) => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-dist-cache-")));
        const fixtureCli = join(root, "apps", "cli");
        try {
          for (const dir of ["bin", "src", "dist"]) mkdirSync(join(fixtureCli, dir), { recursive: true });
          mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
          copyFileSync(launcherPath, join(fixtureCli, "bin", "dev-hook.mjs"));
          copyFileSync(join(cliRoot, "startup-color-env.mjs"), join(fixtureCli, "startup-color-env.mjs"));
          writeFileSync(join(fixtureCli, "package.json"), JSON.stringify({ type: "module" }));
          // Patch the runtime API, not the launcher. Dist records whether cache setup
          // happened before import; unsupported/error paths must still execute it.
          const preload = join(root, "cache-api.mjs");
          writeFileSync(preload, `
            import nodeModule from "node:module";
            const enable = nodeModule.enableCompileCache;
            globalThis.cacheEvents = [];
            nodeModule.enableCompileCache = ${JSON.stringify(mode)} === "unavailable" ? undefined : (dir) => {
              globalThis.cacheEvents.push(dir);
              if (${JSON.stringify(mode)} === "throws") throw new Error("cache unavailable");
              return enable(dir);
            };
            nodeModule.syncBuiltinESMExports();
          `);
          const distEntry = join(fixtureCli, "dist", "index.js");
          writeFileSync(distEntry, `
            import { getCompileCacheDir } from "node:module";
            console.log(JSON.stringify({
              argv: process.argv.slice(1), events: globalThis.cacheEvents, cacheDir: getCompileCacheDir()
            }));
          `);
          const env: NodeJS.ProcessEnv = {
            ...process.env, HOME: root, USERPROFILE: root, SERAI_ENV_FILE: join(root, "missing.env")
          };
          // Node treats even an empty NODE_DISABLE_COMPILE_CACHE as disabled.
          delete env.NODE_COMPILE_CACHE;
          delete env.NODE_DISABLE_COMPILE_CACHE;
          const result = spawnSync(process.execPath, ["--import", preload, join(fixtureCli, "bin", "dev-hook.mjs"), "--help"], {
            cwd: root,
            env,
            encoding: "utf8",
            timeout: 10_000
          });
          expect(result.status, result.stderr).toBe(0);
          const dispatched = JSON.parse(result.stdout);
          expect(dispatched.argv).toEqual([distEntry, "--help"]);
          const cacheDir = join(fixtureCli, "dist", ".compile-cache");
          expect(dispatched.events).toEqual(mode === "unavailable" ? [] : [cacheDir]);
          // Node stores bytecode in a version/architecture-specific child directory.
          if (mode === "available") expect(dirname(dispatched.cacheDir)).toBe(cacheDir);
          else expect(dispatched.cacheDir).toBeUndefined();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    );
  });
});
