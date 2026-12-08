import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import {
  collectLaneTouchedFiles,
  lanePathFilterMatches,
  runLaneDiagnostics,
  type LaneDiagnosticsCommandResult
} from "../src/lane-diagnostics.js";

/**
 * G167 — `hub lane diagnostics`. The completion contract requires a diagnostics array whose
 * passed entries carry a command, a scope that path-covers every touched file, and an
 * evidenceRef; assembling that was fully manual and read-only diff gates had no scoped runner.
 */

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(String(result.stderr));
  return String(result.stdout).trim();
}

function worktreeFixture(): { root: string; primary: string; lane: string; sibling: string } {
  const root = tempDir("serai-lane-diag-worktrees-");
  const primary = join(root, "primary");
  const lane = join(root, "lane");
  const sibling = join(root, "sibling");
  mkdirSync(primary);
  runGit(primary, ["init", "-q", "-b", "main"]);
  runGit(primary, ["config", "user.name", "Serai Test"]);
  runGit(primary, ["config", "user.email", "serai-test@example.invalid"]);
  writeFileSync(join(primary, "base.txt"), "base\n", "utf8");
  runGit(primary, ["add", "base.txt"]);
  runGit(primary, ["commit", "-q", "-m", "base"]);
  runGit(primary, ["worktree", "add", "-q", "--detach", lane, "HEAD"]);
  runGit(primary, ["worktree", "add", "-q", "--detach", sibling, "HEAD"]);
  return { root, primary, lane, sibling };
}

/** Stub git: no process spawned, so the test pins the parsing, not the environment. */
function stubGit(output: { diff?: string; status?: string }): (args: string[]) => string {
  return (args: string[]) => {
    if (args[0] === "diff") return output.diff ?? "";
    if (args[0] === "status") return output.status ?? "";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
}

describe("lanePathFilterMatches", () => {
  it("spans separators for ** but not for *", () => {
    expect(lanePathFilterMatches("packages/core/**", "packages/core/src/a.ts")).toBe(true);
    expect(lanePathFilterMatches("packages/core/*", "packages/core/src/a.ts")).toBe(false);
    expect(lanePathFilterMatches("packages/core/*", "packages/core/a.ts")).toBe(true);
  });

  it("anchors at both ends so a filter cannot match a longer path", () => {
    expect(lanePathFilterMatches("apps/cli/src/a.ts", "apps/cli/src/a.ts")).toBe(true);
    expect(lanePathFilterMatches("apps/cli/src/a.ts", "vendor/apps/cli/src/a.ts")).toBe(false);
    expect(lanePathFilterMatches("apps/cli", "apps/cli/src/a.ts")).toBe(false);
  });

  it("escapes regex metacharacters in the literal segments", () => {
    expect(lanePathFilterMatches("docs/DB_PLAN.md", "docs/DB_PLAN.md")).toBe(true);
    expect(lanePathFilterMatches("docs/DB_PLAN.md", "docs/DBxPLANzmd")).toBe(false);
  });

  it("supports single-character ? within a segment", () => {
    expect(lanePathFilterMatches("apps/cli/src/a?.ts", "apps/cli/src/a1.ts")).toBe(true);
    expect(lanePathFilterMatches("apps/cli/src/a?.ts", "apps/cli/src/a/1.ts")).toBe(false);
  });
});

describe("collectLaneTouchedFiles", () => {
  it("unions the base diff with staged, unstaged, and untracked work", () => {
    const files = collectLaneTouchedFiles({
      repoRoot: "/repo",
      baseCommit: "origin/main",
      git: stubGit({
        diff: "packages/core/src/a.ts\napps/cli/src/b.ts\n",
        status: " M packages/core/src/a.ts\n?? packages/core/test/new.test.ts\nA  apps/cli/test/c.test.ts\n"
      })
    });

    expect(files).toEqual([
      "apps/cli/src/b.ts",
      "apps/cli/test/c.test.ts",
      "packages/core/src/a.ts",
      "packages/core/test/new.test.ts"
    ]);
  });

  it("records the NEW path of a rename, not the old one", () => {
    const files = collectLaneTouchedFiles({
      repoRoot: "/repo",
      git: stubGit({ status: "R  packages/core/src/old.ts -> packages/core/src/new.ts\n" })
    });
    expect(files).toEqual(["packages/core/src/new.ts"]);
  });

  it("skips the base diff entirely when no baseCommit is given", () => {
    const files = collectLaneTouchedFiles({
      repoRoot: "/repo",
      git: (args) => {
        if (args[0] === "diff") throw new Error("diff must not run without a baseCommit");
        return " M packages/core/src/a.ts\n";
      }
    });
    expect(files).toEqual(["packages/core/src/a.ts"]);
  });
});

describe("runLaneDiagnostics", () => {
  function neverRun(): LaneDiagnosticsCommandResult {
    throw new Error("runCommand must not execute without --run");
  }

  it("emits an unrun plan by default and refuses to call ready", () => {
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main" },
      repoRoot: tempDir("serai-lane-diag-plan-"),
      trustedWorktreeRoot: tempDirs[tempDirs.length - 1]!,
      runCommand: neverRun,
      git: stubGit({ diff: "packages/core/src/a.ts\napps/cli/src/b.ts\n" })
    });

    expect(result.ran).toBe(false);
    expect(result.ready).toBe(false);
    expect(result.touchedFiles).toEqual(["apps/cli/src/b.ts", "packages/core/src/a.ts"]);
    expect(result.diagnostics.map((entry) => entry.command)).toEqual([
      "pnpm --filter @serai/cli test",
      "pnpm --filter @serai/core test"
    ]);
    expect(result.diagnostics.every((entry) => entry.status === "pending")).toBe(true);
  });

  it("narrows the touched files by --paths globs", () => {
    const repoRoot = tempDir("serai-lane-diag-filter-");
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main", paths: "packages/core/**" },
      repoRoot,
      trustedWorktreeRoot: repoRoot,
      runCommand: neverRun,
      git: stubGit({ diff: "packages/core/src/a.ts\napps/cli/src/b.ts\ndocs/DB_PLAN.md\n" })
    });

    expect(result.touchedFiles).toEqual(["packages/core/src/a.ts"]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.unmapped).toEqual([]);
  });

  it("runs each scoped command under --run and writes a repo-relative evidenceRef", () => {
    const repoRoot = tempDir("serai-lane-diag-run-");
    const invocations: Array<{ command: string; executable: string; args: string[] }> = [];
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main", run: true },
      repoRoot,
      trustedWorktreeRoot: repoRoot,
      runCommand: ({ command, executable, args }) => {
        invocations.push({ command, executable, args });
        return { exitCode: 0, output: `${command}\n  Tests  12 passed (12)\n` };
      },
      git: stubGit({ diff: "packages/core/src/a.ts\n" })
    });

    expect(invocations).toEqual([{
      command: "pnpm --filter @serai/core test",
      executable: "pnpm",
      args: ["--filter", "@serai/core", "test"]
    }]);
    expect(result.ran).toBe(true);
    expect(result.ready).toBe(true);
    const entry = result.diagnostics[0]!;
    expect(entry.status).toBe("passed");
    expect(entry.scope).toBe("packages/core");
    expect(entry.evidenceRef).toBe(join(".serai", "cache", "lane-diagnostics", "serai-core.log"));
    expect(readFileSync(join(repoRoot, String(entry.evidenceRef)), "utf8")).toContain("12 passed");
  });

  it("reports a failing gate honestly instead of claiming ready", () => {
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main", run: true },
      repoRoot: tempDir("serai-lane-diag-fail-"),
      trustedWorktreeRoot: tempDirs[tempDirs.length - 1]!,
      runCommand: ({ command }) => ({ exitCode: 1, output: `${command} FAILED` }),
      git: stubGit({ diff: "packages/core/src/a.ts\n" })
    });

    expect(result.ready).toBe(false);
    expect(result.diagnostics[0]!.status).toBe("failed");
    expect(result.failures[0]).toContain("pnpm --filter @serai/core test exited 1");
  });

  it("keeps unmapped files out of ready so they cannot be silently uncovered", () => {
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main", run: true },
      repoRoot: tempDir("serai-lane-diag-unmapped-"),
      trustedWorktreeRoot: tempDirs[tempDirs.length - 1]!,
      runCommand: () => ({ exitCode: 0, output: "ok" }),
      git: stubGit({ diff: "packages/core/src/a.ts\nsupabase/migrations/0001.sql\n" })
    });

    expect(result.unmapped).toEqual(["supabase/migrations/0001.sql"]);
    expect(result.ready).toBe(false);
  });

  it("honors an explicit --logDir beneath the fixed evidence root", () => {
    const repoRoot = tempDir("serai-lane-diag-logdir-repo-");
    const logDir = join(repoRoot, ".serai", "cache", "lane-diagnostics", "custom-logs");
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main", run: true, logDir },
      repoRoot,
      trustedWorktreeRoot: repoRoot,
      runCommand: () => ({ exitCode: 0, output: "ok" }),
      git: stubGit({ diff: "packages/core/src/a.ts\n" })
    });

    expect(result.diagnostics[0]!.evidenceRef).toBe(join(".serai", "cache", "lane-diagnostics", "custom-logs", "serai-core.log"));
  });

  it("emits a resultExample that carries the touchedFiles and diagnostics verbatim", () => {
    const result = runLaneDiagnostics({
      flags: { baseCommit: "origin/main", run: true },
      repoRoot: tempDir("serai-lane-diag-example-"),
      trustedWorktreeRoot: tempDirs[tempDirs.length - 1]!,
      runCommand: () => ({ exitCode: 0, output: "ok" }),
      git: stubGit({ diff: "packages/core/src/a.ts\n" })
    });

    expect(result.resultExample).toContain("--input '");
    const payload = JSON.parse(result.resultExample.slice(result.resultExample.indexOf("{"), result.resultExample.lastIndexOf("}") + 1)) as {
      touchedFiles: string[];
      diagnostics: Array<{ scope: string }>;
    };
    expect(payload.touchedFiles).toEqual(result.touchedFiles);
    expect(payload.diagnostics[0]!.scope).toBe("packages/core");
  });
});

describe("hub lane diagnostics dispatch", () => {
  function dispatch(flags: Record<string, unknown>) {
    return handleDelegationCommand({
      command: "lane:diagnostics",
      flags: { surface: "codex", ...flags },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["node", "hub", "lane", "diagnostics"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    });
  }

  it("routes lane:diagnostics through the delegation handler without touching the hub store", async () => {
    // A real checkout (this workspace's repo) so the git read is genuine; the --paths filter
    // matches nothing, so the assertion does not depend on the working tree's contents.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const result = await handleDelegationCommand({
      command: "lane:diagnostics",
      // No --run: the verb must be read-only and spawn nothing by default.
      flags: { projectRoot: repoRoot, surface: "codex", paths: "no/such/path/**" },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["node", "hub", "lane", "diagnostics"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    }) as { touchedFiles: string[]; diagnostics: unknown[]; ran: boolean; ready: boolean };

    expect(result.ran).toBe(false);
    expect(result.ready).toBe(false);
    expect(result.touchedFiles).toEqual([]);
    expect(result.diagnostics).toEqual([]);
  });

  it("rejects --run against the primary checkout when the current trusted root is a lane worktree", async () => {
    const { primary, lane } = worktreeFixture();
    vi.spyOn(process, "cwd").mockReturnValue(lane);

    await expect(dispatch({ projectRoot: primary, run: true }))
      .rejects.toThrow(/projectRoot .*primary.* current trusted lane worktree .*lane/);
  });

  it("rejects --run against a sibling worktree", async () => {
    const { sibling, lane } = worktreeFixture();
    vi.spyOn(process, "cwd").mockReturnValue(lane);

    await expect(dispatch({ projectRoot: sibling, run: true }))
      .rejects.toThrow(/projectRoot .*sibling.* current trusted lane worktree .*lane/);
  });

  it("rejects an absolute log target outside the fixed repo-local evidence directory", async () => {
    const { root, lane } = worktreeFixture();
    vi.spyOn(process, "cwd").mockReturnValue(lane);

    await expect(dispatch({ projectRoot: lane, run: true, logDir: join(root, "outside-logs") }))
      .rejects.toThrow(/logDir to stay beneath .*\.serai.*lane-diagnostics/);
  });
});
