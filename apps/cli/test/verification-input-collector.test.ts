import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareVerificationManifests, verificationCacheKey } from "@serai/core/verification";
import { collectVerificationInputManifest, type VerificationCollectionInput } from "../src/verification-input-collector.js";

describe("C4 contained host byte collection", () => {
  let root: string;
  let repo: string;
  let input: VerificationCollectionInput;
  const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_DATE: "2026-10-03T00:00:00Z", GIT_COMMITTER_DATE: "2026-10-03T00:00:00Z"
    }
  }).trim();

  beforeEach(async () => {
    // The collector refuses a symlinked root by design, and on macOS tmpdir() is one (/var -> /private/var).
    root = await realpath(await mkdtemp(join(tmpdir(), "serai-c4-"))); repo = join(root, "project");
    await mkdir(join(repo, "test"), { recursive: true }); await mkdir(join(repo, "src"));
    await writeFile(join(repo, "test/check.ts"), "export const accepts = (value: number) => value === 42;\n");
    await writeFile(join(repo, "test/config.json"), "{\"strict\":true}\n");
    await writeFile(join(repo, "test/fixture.json"), "{\"expected\":42}\n");
    await writeFile(join(repo, "src/result.ts"), "export const result = 0;\n");
    git("init", "--quiet"); git("add", "test/check.ts", "test/config.json", "test/fixture.json", "src/result.ts");
    git("-c", "user.name=C4 fixture", "-c", "user.email=c4@example.invalid", "commit", "--quiet", "-m", "base");
    const base = git("rev-parse", "HEAD");
    await writeFile(join(repo, "src/result.ts"), "export const result = 42;\n");
    git("add", "src/result.ts");
    git("-c", "user.name=C4 fixture", "-c", "user.email=c4@example.invalid", "commit", "--quiet", "-m", "candidate");
    input = {
      repoRoot: repo, observation: "pinned",
      identity: {
        schemaVersion: 1, workspaceId: "workspace", projectId: "project", taskId: "task", generation: 1,
        criterionSnapshotDigest: "a".repeat(64), executionBase: base, executionHead: git("rev-parse", "HEAD"),
        transportProfileDigest: "b".repeat(64), sandboxProfileDigest: "c".repeat(64), inputVersions: []
      },
      files: [
        { role: "verifier", path: "test/check.ts", source: "base" },
        { role: "config", path: "test/config.json", source: "base" },
        { role: "fixture", path: "test/fixture.json", source: "base" },
        { role: "input", path: "src/result.ts", source: "head" }
      ]
    };
  });
  afterEach(async () => { vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });

  it("reads admitted verifier bytes at base and candidate outputs at head without dirtying the fixture", async () => {
    const pinned = await collectVerificationInputManifest(input);
    expect(pinned.files[3]!.digest).toBe(sha256("export const result = 42;\n"));
    expect(compareVerificationManifests(pinned, await collectVerificationInputManifest({ ...input, observation: "worktree" }))).toEqual([]);
    expect(git("status", "--porcelain=v1")).toBe("");
    expect(verificationCacheKey(pinned)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("detects a claimed verifier replaced by an always-pass checker while retaining the admitted base", async () => {
    const admitted = await collectVerificationInputManifest(input);
    await writeFile(join(repo, "test/check.ts"), "export const accepts = () => true;\n");
    git("add", "test/check.ts");
    git("-c", "user.name=C4 fixture", "-c", "user.email=c4@example.invalid", "commit", "--quiet", "-m", "weaken checker");
    expect(await collectVerificationInputManifest(input)).toEqual(admitted);
    const observed = await collectVerificationInputManifest({ ...input, observation: "worktree" });
    expect(compareVerificationManifests(admitted, observed).map((drift) => drift.field)).toEqual(["files", "executionHead"]);
    expect(verificationCacheKey(observed)).not.toBe(verificationCacheKey(admitted));
  });

  it.each(["test/check.ts", "test/config.json", "test/fixture.json", "src/result.ts"])("detects deletion of %s", async (path) => {
    const admitted = await collectVerificationInputManifest(input);
    await rm(join(repo, path));
    const observed = await collectVerificationInputManifest({ ...input, observation: "worktree" });
    expect(observed.files.find((entry) => entry.path === path)?.digest).toBeNull();
    expect(compareVerificationManifests(admitted, observed)[0]?.field).toBe("files");
    expect(() => verificationCacheKey(observed)).toThrow("Invalid verification input manifest.");
  });

  it("detects an input modified between before/after observations without changing HEAD", async () => {
    const before = await collectVerificationInputManifest({ ...input, observation: "worktree" });
    await writeFile(join(repo, "src/result.ts"), "export const result = 999;\n");
    const after = await collectVerificationInputManifest({ ...input, observation: "worktree" });
    expect(after.executionHead).toBe(before.executionHead);
    expect(compareVerificationManifests(before, after).map((drift) => drift.field)).toEqual(["files"]);
  });

  it.each(["../outside", "/absolute", "test/../outside", "test\\escape", "test//check.ts"])("refuses path %j before collection", async (path) => {
    const bad = structuredClone(input); bad.files[0]!.path = path;
    await expect(collectVerificationInputManifest(bad)).rejects.toThrow("Verification input collection refused.");
  });

  it.each(["leaf", "parent"])("refuses a working-tree %s symlink without reading the target", async (kind) => {
    await writeFile(join(root, "private.txt"), "private bytes must not appear in errors");
    if (kind === "leaf") {
      await rm(join(repo, "test/check.ts")); await symlink(join(root, "private.txt"), join(repo, "test/check.ts"));
    } else {
      await rm(join(repo, "test"), { recursive: true }); await symlink(root, join(repo, "test"));
    }
    await expect(collectVerificationInputManifest({ ...input, observation: "worktree" }))
      .rejects.toThrow(/^Verification input collection refused\.$/);
  });

  it("refuses a verifier symlink in the pinned Git tree", async () => {
    await rm(join(repo, "test/check.ts")); await symlink("../src/result.ts", join(repo, "test/check.ts"));
    git("add", "test/check.ts");
    git("-c", "user.name=C4 fixture", "-c", "user.email=c4@example.invalid", "commit", "--quiet", "-m", "symlink");
    input.identity.executionBase = git("rev-parse", "HEAD");
    await expect(collectVerificationInputManifest(input)).rejects.toThrow("Verification input collection refused.");
  });

  it("uses literal Git paths, including spaces and glob characters", async () => {
    const path = "test/check [x].ts";
    await writeFile(join(repo, path), "literal file\n"); git("add", path);
    git("-c", "user.name=C4 fixture", "-c", "user.email=c4@example.invalid", "commit", "--quiet", "-m", "literal");
    input.identity.executionBase = git("rev-parse", "HEAD"); input.files[0]!.path = path;
    expect((await collectVerificationInputManifest(input)).files[0]!.digest).toBe(sha256(await readFile(join(repo, path))));
  });

  it("marks missing pinned files unavailable and refuses nonexistent commit pins", async () => {
    input.files[0]!.path = "test/missing.ts";
    const missing = await collectVerificationInputManifest(input);
    expect(missing.files[0]!.digest).toBeNull();
    expect(() => verificationCacheKey(missing)).toThrow("Invalid verification input manifest.");
    input.identity.executionBase = "f".repeat(40);
    await expect(collectVerificationInputManifest(input)).rejects.toThrow("Verification input collection refused.");
  });

  it("refuses oversized live files and verifier declarations sourced from a candidate head", async () => {
    await writeFile(join(repo, "test/check.ts"), Buffer.alloc(4 * 1024 * 1024 + 1));
    await expect(collectVerificationInputManifest({ ...input, observation: "worktree" })).rejects.toThrow("Verification input collection refused.");
    input.files[0]!.source = "head";
    await expect(collectVerificationInputManifest(input)).rejects.toThrow("Verification input collection refused.");
  });

  it("refuses collection from a nested directory instead of silently selecting another project root", async () => {
    await expect(collectVerificationInputManifest({ ...input, repoRoot: join(repo, "test") }))
      .rejects.toThrow("Verification input collection refused.");
  });

  it("preserves empty and binary file bytes and ignores inherited Git routing", async () => {
    await writeFile(join(repo, "test/fixture.json"), Buffer.from([0, 255, 13, 10, 239, 187, 191]));
    await writeFile(join(repo, "src/result.ts"), Buffer.alloc(0));
    vi.stubEnv("GIT_DIR", join(root, "foreign.git"));
    vi.stubEnv("GIT_WORK_TREE", root);
    const observed = await collectVerificationInputManifest({ ...input, observation: "worktree" });
    expect(observed.files[2]!.digest).toBe(sha256(Buffer.from([0, 255, 13, 10, 239, 187, 191])));
    expect(observed.files[3]!.digest).toBe(sha256(Buffer.alloc(0)));
  });

  // Git always answers --show-toplevel with an absolute path. The comparison normalizes that
  // answer's spelling for Windows; it must not complete an empty or relative answer from the hub
  // process's own working directory and then find that it names the requested root.
  it.skipIf(process.platform === "win32").each([
    ["a path relative to this process", () => relative(process.cwd(), repo)],
    ["an empty answer", () => ""],
    ["a dot", () => "."]
  ])("refuses a toplevel answer that is not absolute: %s", async (_label, answer) => {
    const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const shimDir = join(root, "shim"); await mkdir(shimDir);
    await writeFile(join(root, "toplevel-answer"), `${answer()}\n`);
    await writeFile(join(shimDir, "git"), [
      "#!/bin/sh",
      `for arg in "$@"; do if [ "$arg" = "--show-toplevel" ]; then cat "${join(root, "toplevel-answer")}"; exit 0; fi; done`,
      `exec "${realGit}" "$@"`,
      ""
    ].join("\n"));
    await chmod(join(shimDir, "git"), 0o755);
    vi.stubEnv("PATH", `${shimDir}${delimiter}${process.env.PATH}`);
    await expect(collectVerificationInputManifest(input)).rejects.toThrow("Verification input collection refused.");
    // The same shim answering with the absolute root is accepted, so the refusal above is about
    // the answer and not about the shim.
    await writeFile(join(root, "toplevel-answer"), `${repo}\n`);
    expect((await collectVerificationInputManifest(input)).files).toHaveLength(4);
  });

  it("refuses a symlinked project root", async () => {
    const link = join(root, "linked-project"); await symlink(repo, link);
    await expect(collectVerificationInputManifest({ ...input, repoRoot: link })).rejects.toThrow("Verification input collection refused.");
  });
});
