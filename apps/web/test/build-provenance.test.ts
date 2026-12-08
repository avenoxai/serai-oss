import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import nextConfig, { probeSymlinkCapability, resolveProvenanceBuildId, resolveWebOutputMode } from "../next.config.mjs";
import {
  WEB_BUILD_PROVENANCE_PATH,
  computeWebBuildInputSnapshot,
  provenanceFilePath,
  verifyWebBuildProvenance
} from "../scripts/build-provenance.mjs";
import { buildWebWithProvenance } from "../scripts/build-with-provenance.mjs";

const TEST_ENV = { NODE_ENV: "test" } as NodeJS.ProcessEnv;

describe("source-bound web build provenance", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function write(root: string, relative: string, content: string | Buffer): void {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  function git(root: string, args: string[]): string {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  }

  function fixtureRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), "serai-web-build-provenance-"));
    roots.push(root);
    write(root, ".gitignore", "apps/web/.next/\n");
    write(root, "package.json", "{}\n");
    write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    write(root, "pnpm-workspace.yaml", "packages: []\n");
    write(root, "tsconfig.base.json", "{}\n");
    write(root, "apps/web/package.json", JSON.stringify({ dependencies: {}, devDependencies: {} }));
    write(root, "apps/web/app/page.tsx", "export default function Page(){return null}\n");
    write(root, "apps/web/next.config.mjs", "export default {}\n");
    write(root, "apps/web/scripts/check-build-budgets.mjs", "export const checker = true;\n");
    write(root, "apps/web/scripts/build-provenance.mjs", "export const provenance = true;\n");
    write(root, "apps/web/scripts/build-observation.cjs", "module.exports = { observation: true };\n");
    write(root, "packages/core/package.json", "{}\n");
    write(root, "packages/core/tsconfig.json", "{}\n");
    write(root, "packages/core/src/index.ts", "export const source = 1;\n");
    write(root, "packages/core/dist/index.js", "export const source = 1;\n");
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "test@example.invalid"]);
    git(root, ["config", "user.name", "Serai Test"]);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "fixture"]);
    return root;
  }

  function writeSuccessfulNextOutput(root: string, inputDigest: string): void {
    write(root, "apps/web/.next/BUILD_ID", inputDigest);
    write(root, "apps/web/.next/static/chunks/app.js", "compiled-app");
    write(
      root,
      "apps/web/.next/app-build-manifest.json",
      JSON.stringify({ pages: { "/app/layout": ["static/chunks/app.js"] } })
    );
  }

  it("derives BUILD_ID only from a full provenance input digest", () => {
    const digest = "a".repeat(64);
    expect(resolveProvenanceBuildId({ ...TEST_ENV, SERAI_WEB_BUILD_INPUT_DIGEST: digest })).toBe(digest);
    expect(() => resolveProvenanceBuildId(TEST_ENV)).toThrow("must run through scripts/build-with-provenance.mjs");
    expect(() => resolveProvenanceBuildId({ ...TEST_ENV, SERAI_WEB_BUILD_INPUT_DIGEST: "head-only" })).toThrow("full input digest");
  });

  it("names both legitimate entry points when it refuses", () => {
    // A bare `next build` is still refused; the message has to tell the caller
    // which of the two entry points they were supposed to use, because the
    // container image cannot run the provenance one (no .git, no core sources).
    expect(() => resolveProvenanceBuildId(TEST_ENV)).toThrow("scripts/build-with-provenance.mjs (local and bench)");
    expect(() => resolveProvenanceBuildId(TEST_ENV)).toThrow("scripts/build-image.mjs (container image)");
  });

  it("writes provenance only after a successful build with stable inputs and matching outputs", () => {
    const root = fixtureRoot();
    const result = buildWebWithProvenance({
      root,
      env: TEST_ENV,
      runCoreBuild: () => 0,
      runNextBuild: (inputDigest: string) => {
        writeSuccessfulNextOutput(root, inputDigest);
        return 0;
      }
    });

    expect(result).toMatchObject({ ok: true, phase: "complete" });
    expect(existsSync(provenanceFilePath(root))).toBe(true);
    const verified = verifyWebBuildProvenance(root, TEST_ENV);
    expect(verified).toMatchObject({ ok: true, reasons: [] });
    expect(verified.currentOutput?.buildId).toBe(verified.currentInput?.digest);
    expect(verified.provenancePath).toBe(WEB_BUILD_PROVENANCE_PATH);
  });

  it.each([
    ["core-build", () => 1, (_digest: string) => 0],
    ["next-build", () => 0, (_digest: string) => 1]
  ])("leaves no attestation after a failed %s", (phase, runCoreBuild, runNextBuild) => {
    const root = fixtureRoot();
    write(root, WEB_BUILD_PROVENANCE_PATH.replace(/^\.next\//, "apps/web/.next/"), "stale");
    const result = buildWebWithProvenance({ root, env: TEST_ENV, runCoreBuild, runNextBuild });
    expect(result).toMatchObject({ ok: false, phase });
    expect(existsSync(provenanceFilePath(root))).toBe(false);
  });

  it("fails closed when source inputs change during the build", () => {
    const root = fixtureRoot();
    const result = buildWebWithProvenance({
      root,
      env: TEST_ENV,
      runCoreBuild: () => 0,
      runNextBuild: (inputDigest: string) => {
        writeSuccessfulNextOutput(root, inputDigest);
        write(root, "apps/web/app/page.tsx", "export default function Page(){return 'changed'}\n");
        return 0;
      }
    });
    expect(result).toMatchObject({ ok: false, phase: "web-input-changed" });
    expect(existsSync(provenanceFilePath(root))).toBe(false);
  });

  it("rejects a symlinked build directory before removing an outside marker", () => {
    const root = fixtureRoot();
    const outside = mkdtempSync(path.join(tmpdir(), "serai-web-build-outside-"));
    roots.push(outside);
    writeFileSync(path.join(outside, "serai-build-provenance.v1.json"), "outside-marker");
    symlinkSync(outside, path.join(root, "apps/web/.next"));

    const result = buildWebWithProvenance({ root, env: TEST_ENV, runCoreBuild: () => 0, runNextBuild: () => 0 });
    expect(result).toMatchObject({ ok: false, phase: "provenance-reset" });
    expect(readFileSync(path.join(outside, "serai-build-provenance.v1.json"), "utf8")).toBe("outside-marker");
  });

  it("rejects stale artifacts after a new HEAD or upstream source/dist change", () => {
    const root = fixtureRoot();
    const built = buildWebWithProvenance({
      root,
      env: TEST_ENV,
      runCoreBuild: () => 0,
      runNextBuild: (inputDigest: string) => {
        writeSuccessfulNextOutput(root, inputDigest);
        return 0;
      }
    });
    expect(built.ok).toBe(true);

    write(root, "README.md", "new unrelated commit\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-qm", "move head"]);
    expect(verifyWebBuildProvenance(root, TEST_ENV).reasons).toContain("build provenance Git HEAD does not match current candidate");

    write(root, "packages/core/src/index.ts", "export const source = 2;\n");
    const sourceDrift = verifyWebBuildProvenance(root, TEST_ENV);
    expect(sourceDrift.ok).toBe(false);
    expect(sourceDrift.reasons).toContain("build provenance input digest does not match current source/dependencies");

    write(root, "packages/core/src/index.ts", "export const source = 1;\n");
    write(root, "packages/core/dist/index.js", "export const source = 3;\n");
    const distDrift = verifyWebBuildProvenance(root, TEST_ENV);
    expect(distDrift.ok).toBe(false);
    expect(distDrift.reasons).toContain("build provenance input digest does not match current source/dependencies");
  });

  it("does not accept a copied marker when current inputs differ", () => {
    const root = fixtureRoot();
    const built = buildWebWithProvenance({
      root,
      env: TEST_ENV,
      runCoreBuild: () => 0,
      runNextBuild: (inputDigest: string) => {
        writeSuccessfulNextOutput(root, inputDigest);
        return 0;
      }
    });
    expect(built.ok).toBe(true);
    const marker = readFileSync(provenanceFilePath(root));
    write(root, "apps/web/app/page.tsx", "export default function Page(){return 'spoof'}\n");
    write(root, WEB_BUILD_PROVENANCE_PATH.replace(/^\.next\//, "apps/web/.next/"), marker);

    const current = computeWebBuildInputSnapshot(root, TEST_ENV);
    const verified = verifyWebBuildProvenance(root, TEST_ENV);
    expect(verified.ok).toBe(false);
    expect(verified.provenance?.input?.digest).not.toBe(current.digest);
  });

  it("isolates Git status from repository and inherited execution settings", () => {
    const root = fixtureRoot();
    const marker = path.join(root, "git-execution-setting-ran");
    const command = path.join(root, ".git", "artifact-command");
    const hooks = path.join(root, ".git", "artifact-hooks");
    const globalConfig = path.join(root, "inherited-git-config");
    write(root, ".git/artifact-command", [
      "#!/bin/sh",
      `printf 'executed\\n' > ${JSON.stringify(marker)}`,
      "printf '0\\0'"
    ].join("\n"));
    chmodSync(command, 0o755);
    mkdirSync(hooks);
    write(root, ".git/artifact-hooks/post-index-change", [
      "#!/bin/sh",
      `printf 'hook\\n' > ${JSON.stringify(marker)}`
    ].join("\n"));
    chmodSync(path.join(hooks, "post-index-change"), 0o755);
    git(root, ["config", "core.fsmonitor", command]);
    git(root, ["config", "core.hooksPath", hooks]);
    git(root, ["config", "filter.artifact.clean", command]);
    git(root, ["config", "diff.external", command]);
    write(root, "inherited-git-config", [
      "[core]",
      `  fsmonitor = ${command}`,
      `  hooksPath = ${hooks}`,
      "[filter \"inherited\"]",
      `  clean = ${command}`,
      "[diff]",
      `  external = ${command}`
    ].join("\n"));
    const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      const snapshot = computeWebBuildInputSnapshot(root, TEST_ENV);
      expect(snapshot.git.dirty).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    }
  });

  it("preserves staged, unstaged, and untracked index semantics in the isolated view", () => {
    const root = fixtureRoot();
    const sourcePath = "apps/web/app/page.tsx";
    const original = readFileSync(path.join(root, sourcePath));
    const clean = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(clean.git.dirty).toBe(false);

    write(root, sourcePath, "export default function Page(){return 'staged'}\n");
    git(root, ["add", "--", sourcePath]);
    const staged = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(staged.git.dirty).toBe(true);

    git(root, ["reset", "-q", "HEAD", "--", sourcePath]);
    const unstaged = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(unstaged.git.dirty).toBe(true);
    expect(unstaged.git.dirtyDigest).not.toBe(staged.git.dirtyDigest);

    write(root, sourcePath, original);
    write(root, "apps/web/app/untracked.ts", "export const untracked = true;\n");
    const untracked = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(untracked.git.dirty).toBe(true);
    expect(untracked.git.dirtyDigest).not.toBe(staged.git.dirtyDigest);
    expect(untracked.git.dirtyDigest).not.toBe(unstaged.git.dirtyDigest);
  });

  it("preserves intent-to-add while invalidating temporary index stat caches", () => {
    const root = fixtureRoot();
    const sourcePath = "apps/web/app/intent.ts";
    write(root, sourcePath, "export const intent = true;\n");
    git(root, ["add", "-N", "--", sourcePath]);
    expect(git(root, ["status", "--porcelain=v1", "--", sourcePath])).toBe(`A ${sourcePath}`);
    const intentToAdd = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(intentToAdd.git.dirty).toBe(true);

    const gitignore = readFileSync(path.join(root, ".gitignore"));
    write(root, ".gitignore", `${gitignore.toString("utf8")}${sourcePath}\n`);
    expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(true);
    write(root, ".gitignore", gitignore);
    rmSync(path.join(root, sourcePath));
    const deletedIntentToAdd = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(deletedIntentToAdd.git.dirty).toBe(true);

    git(root, ["reset", "-q", "--", sourcePath]);
    write(root, sourcePath, "");
    git(root, ["add", "--", sourcePath]);
    rmSync(path.join(root, sourcePath));
    const stagedEmptyDeleted = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(stagedEmptyDeleted.git.dirtyDigest).not.toBe(deletedIntentToAdd.git.dirtyDigest);
    expect(stagedEmptyDeleted.git.indexSha256).not.toBe(deletedIntentToAdd.git.indexSha256);

    write(root, sourcePath, "export const intent = true;\n");
    expect(git(root, ["status", "--porcelain=v1", "--", sourcePath])).toBe(`AM ${sourcePath}`);
    const stagedEmpty = computeWebBuildInputSnapshot(root, TEST_ENV);
    expect(stagedEmpty.git.dirty).toBe(true);
    expect(stagedEmpty.git.dirtyDigest).not.toBe(intentToAdd.git.dirtyDigest);
    expect(stagedEmpty.git.indexSha256).not.toBe(intentToAdd.git.indexSha256);
  });

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "detects changed tracked inputs hidden by %s without rejecting unchanged flagged inputs",
    (flag) => {
      const root = fixtureRoot();
      const sourcePath = "apps/web/app/page.tsx";
      git(root, ["update-index", flag, "--", sourcePath]);
      expect(git(root, ["status", "--porcelain=v1", "--", sourcePath])).toBe("");
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(false);

      write(root, sourcePath, `export default function Page(){return ${JSON.stringify(flag)}}\n`);
      expect(git(root, ["status", "--porcelain=v1", "--", sourcePath])).toBe("");
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(true);
    }
  );

  it("rejects a source subtree whose symbolic-link ancestor escapes the selected root", () => {
    const root = fixtureRoot();
    const outside = mkdtempSync(path.join(tmpdir(), "serai-web-source-outside-"));
    roots.push(outside);
    write(outside, "index.ts", "export const outside = true;\n");
    rmSync(path.join(root, "packages/core/src"), { recursive: true, force: true });
    symlinkSync(outside, path.join(root, "packages/core/src"));

    expect(() => computeWebBuildInputSnapshot(root, TEST_ENV)).toThrow(/symbolic-link ancestor|symlink/);
  });

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "detects changed tracked root configuration hidden by %s while unchanged flagged configuration remains clean",
    (flag) => {
      const root = fixtureRoot();
      const configPath = ".env";
      write(root, configPath, "SYNTHETIC_ROOT_CONFIG=before\n");
      git(root, ["add", "--", configPath]);
      git(root, ["commit", "-qm", "tracked root config"]);
      git(root, ["update-index", flag, "--", configPath]);
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(false);
      write(root, configPath, "SYNTHETIC_ROOT_CONFIG=after\n");
      expect(git(root, ["status", "--porcelain=v1", "--", configPath])).toBe("");
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(true);
    }
  );

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "detects removed tracked root configuration hidden by %s",
    (flag) => {
      const root = fixtureRoot();
      const configPath = ".env";
      write(root, configPath, "SYNTHETIC_REMOVAL_CONFIG=present\n");
      git(root, ["add", "--", configPath]);
      git(root, ["commit", "-qm", "tracked removable root config"]);
      git(root, ["update-index", flag, "--", configPath]);
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(false);
      rmSync(path.join(root, configPath));
      expect(git(root, ["status", "--porcelain=v1", "--", configPath])).toBe("");
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(true);
      const built = buildWebWithProvenance({
        root,
        env: TEST_ENV,
        runCoreBuild: () => 0,
        runNextBuild: (inputDigest: string) => {
          writeSuccessfulNextOutput(root, inputDigest);
          return 0;
        }
      });
      expect(built).toMatchObject({ ok: true, phase: "complete" });
      expect(verifyWebBuildProvenance(root, TEST_ENV)).toMatchObject({
        ok: true,
        currentInput: { git: { dirty: true } }
      });
    }
  );

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "detects changed tracked core output hidden by %s",
    (flag) => {
      const root = fixtureRoot();
      const outputPath = "packages/core/dist/index.js";
      git(root, ["update-index", flag, "--", outputPath]);
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(false);
      write(root, outputPath, "export const source = 2;\n");
      expect(git(root, ["status", "--porcelain=v1", "--", outputPath])).toBe("");
      expect(computeWebBuildInputSnapshot(root, TEST_ENV).git.dirty).toBe(true);
    }
  );
});

describe("trusted observation module loadability", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  // packages/bench/src/system-eval/perf/certification.ts treats
  // apps/web/scripts/build-observation.cjs as a sealed module: it copies that
  // ONE file into a private 0o400 directory and requires it from there, after
  // rejecting any literal require whose specifier is not a node: builtin and
  // any dynamic require. A sibling require therefore breaks perf release
  // certification structurally, not just until the goal pin is refreshed.
  const observationSource = readFileSync(
    new URL("../scripts/build-observation.cjs", import.meta.url),
    "utf8"
  );

  it("requires only node: builtins so the certification loader accepts it", () => {
    const specifiers = [...observationSource.matchAll(/\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/g)]
      .map((match) => match[2] ?? "");
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier.startsWith("node:"))).toEqual([]);
  });

  it("contains no dynamic require the certification loader would reject", () => {
    const withoutLiterals = observationSource.replace(
      /\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/g,
      ""
    );
    expect(/\brequire\s*\(/.test(withoutLiterals)).toBe(false);
  });

  it("resolves standalone when copied out of the repository", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "serai-trusted-observation-"));
    roots.push(directory);
    const copied = path.join(directory, "build-observation.cjs");
    writeFileSync(copied, observationSource);
    const loaded = createRequire(import.meta.url)(copied) as Record<string, unknown>;
    expect(typeof loaded.captureWebArtifactObservation).toBe("function");
    expect(typeof loaded.captureWebArtifactEndState).toBe("function");
    expect(typeof loaded.measurementHarnessIdentity).toBe("function");
  });
});

describe("trusted Git candidates in the sealed observation module", () => {
  const observation = createRequire(import.meta.url)("../scripts/build-observation.cjs") as {
    trustedGitCandidates: (platform?: NodeJS.Platform) => readonly string[];
  };
  const FIXED_WIN32 = [
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files\\Git\\bin\\git.exe",
    "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
    "C:\\Program Files (x86)\\Git\\bin\\git.exe"
  ];

  it.each(["linux", "darwin"] as const)("keeps the POSIX list untouched on %s", (platform) => {
    expect([...observation.trustedGitCandidates(platform)]).toEqual(["/usr/bin/git", "/bin/git"]);
  });

  it("trusts only fixed administrator-owned install paths on win32", () => {
    expect([...observation.trustedGitCandidates("win32")]).toEqual(FIXED_WIN32);
  });

  it("is not steered by ProgramFiles, LOCALAPPDATA or PATH", () => {
    const keys = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "PATH"];
    const saved = keys.map((key) => [key, process.env[key]] as const);
    try {
      for (const key of keys) process.env[key] = "D:\\attacker-controlled";
      expect([...observation.trustedGitCandidates("win32")]).toEqual(FIXED_WIN32);
      expect([...observation.trustedGitCandidates("linux")]).toEqual(["/usr/bin/git", "/bin/git"]);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("web build output mode", () => {
  const DIGEST = "a".repeat(64);
  const buildEnv = { NODE_ENV: "test", SERAI_WEB_BUILD_INPUT_DIGEST: DIGEST } as NodeJS.ProcessEnv;
  const refused = (code: string | undefined) => () => ({ ok: false, code, error: Object.assign(new Error("probe refused"), { code }) });

  it("keeps the deployed config standalone on this host", () => {
    expect(nextConfig.output).toBe("standalone");
  });

  it.each(["linux", "darwin", "freebsd"] as const)("is always standalone on %s and never probes", (platform) => {
    const probe = vi.fn(refused("EPERM"));
    expect(resolveWebOutputMode({ platform, env: buildEnv, probe })).toEqual({ output: "standalone" });
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([{}, { SERAI_WEB_BUILD_INPUT_DIGEST: "" }, { SERAI_WEB_BUILD_INPUT_DIGEST: "not-a-digest" }])(
    "does not probe on win32 outside a real build (%j)",
    (env) => {
      const probe = vi.fn(refused("EPERM"));
      expect(resolveWebOutputMode({ platform: "win32", env: { NODE_ENV: "test", ...env } as NodeJS.ProcessEnv, probe })).toEqual({ output: "standalone" });
      expect(probe).not.toHaveBeenCalled();
    }
  );

  it("stays standalone on win32 when symlinks work, probing exactly once", () => {
    const probe = vi.fn(() => ({ ok: true }));
    expect(resolveWebOutputMode({ platform: "win32", env: buildEnv, probe })).toEqual({ output: "standalone" });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("falls back only for win32 + EPERM, and says the artifact is not deployable", () => {
    const result = resolveWebOutputMode({ platform: "win32", env: buildEnv, probe: refused("EPERM") });
    expect(result.output).toBeUndefined();
    expect(result.notice).toMatch(/EPERM/);
    expect(result.notice).toMatch(/not a deployable artifact/);
  });

  it.each(["EACCES", "ENOSPC", "EROFS", "ENOENT", "EEXIST", undefined])(
    "keeps standalone on win32 and surfaces the error when the probe fails with %s",
    (code) => {
      const result = resolveWebOutputMode({ platform: "win32", env: buildEnv, probe: refused(code) });
      expect(result.output).toBe("standalone");
      expect(result.notice).toContain(code ?? "an unknown error");
      expect(result.notice).toMatch(/keeping output "standalone"/);
    }
  );

  it("the real probe reports success here and leaves no residue", () => {
    const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("serai-web-symlink-probe-")));
    expect(probeSymlinkCapability()).toEqual({ ok: true });
    const after = readdirSync(tmpdir()).filter((name) => name.startsWith("serai-web-symlink-probe-") && !before.has(name));
    expect(after).toEqual([]);
  });
});
