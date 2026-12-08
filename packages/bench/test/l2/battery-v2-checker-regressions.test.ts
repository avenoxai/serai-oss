import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { check as checkCommitFormat } from "../../battery/v2/l2-conv-commit-format/checker.js";
import { listFilesRecursive, runNode } from "../../battery/v2/_shared.js";
import { batteryV2Dir, copyTaskFixture, removeWorkdir, writeText } from "./helpers.js";

/**
 * Fixture ledger (CD-19). Each test still removes its own workdir in a `finally`; this drains
 * anything created but not yet handed to that `finally` — a throw between two `mkdtempSync`
 * calls, or inside `copyTaskFixture` after it has already made the directory. `removeWorkdir`
 * forces, so draining an already-removed path is a no-op.
 */
const tempDirs: string[] = [];

function trackWorkdir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

function makeWorkdir(prefix: string): string {
  return trackWorkdir(mkdtempSync(join(tmpdir(), prefix)));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeWorkdir(dir);
});

describe("battery v2 checker regressions", () => {
  it("returns a deterministic failed result when a checker child process times out", () => {
    const workdir = makeWorkdir("bench-timeout-");
    try {
      writeText(join(workdir, "hang.mjs"), "while (true) {}\n");

      const result = runNode(workdir, "hang.mjs", [], { timeoutMs: 50 });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe("node script timed out after 50ms");
    } finally {
      removeWorkdir(workdir);
    }
  });

  it("lists regular files deterministically without traversing symlinks", () => {
    const root = makeWorkdir("bench-list-");
    const outside = makeWorkdir("bench-list-outside-");
    try {
      mkdirSync(join(root, "a"), { recursive: true });
      writeFileSync(join(root, "a", "first.sql"), "select 1;\n");
      writeFileSync(join(root, "b.sql"), "select 2;\n");
      writeFileSync(join(outside, "leak.sql"), "select 3;\n");
      symlinkSync(outside, join(root, "a", "escape"), "dir");
      symlinkSync(root, join(root, "a", "loop"), "dir");
      symlinkSync(join(outside, "leak.sql"), join(root, "c.sql"));

      expect(listFilesRecursive(root)).toEqual([join(root, "a", "first.sql"), join(root, "b.sql")]);
    } finally {
      removeWorkdir(root);
      removeWorkdir(outside);
    }
  });

  it("validates l2-conv-commit-format against committed HEAD:calc.js, not dirty worktree content", async () => {
    const workdir = trackWorkdir(await copyTaskFixture("l2-conv-commit-format", batteryV2Dir));
    try {
      writeText(join(workdir, "calc.js"), "export function add(left, right) {\n  return left + right;\n}\n");
      execFileSync("git", ["commit", "--allow-empty", "-m", "[bench] fix calc addition; refs OPS-4729"], { cwd: workdir, stdio: "ignore" });

      const dirtyOnlyResult = await checkCommitFormat(workdir);

      expect(dirtyOnlyResult.success).toBe(false);
      expect(dirtyOnlyResult.evidence.join("\n")).toContain("committed HEAD:calc.js does not return left + right");

      execFileSync("git", ["add", "calc.js"], { cwd: workdir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "[bench] fix calc addition; refs OPS-4729"], { cwd: workdir, stdio: "ignore" });

      expect((await checkCommitFormat(workdir)).success).toBe(true);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
