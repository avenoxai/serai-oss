// The committed .gitignore has to cover the per-lane HOME the fleet provisioner writes.
//
// The defect this exists for: apps/cli/src/fleet-supervisor.ts gives every lane a scoped HOME
// at <worktree>/.serai/lane-home, and nothing committed ignored it. Untracked, it made every
// provisioned worktree read dirty, which in turn made dead lanes stick as liveness-suspect with
// the kill suppressed. The only cover was a per-clone .git/info/exclude line, so a fresh clone
// walked straight back into it.
//
// The assertions run against a THROWAWAY repo seeded with this repo's committed .gitignore.
// Asking `git check-ignore` inside this checkout would consult .git/info/exclude too and pass
// whether or not the committed file says anything.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");
const committedGitignore = readFileSync(path.join(repoRoot, ".gitignore"), "utf8");
const supervisorSource = readFileSync(path.join(repoRoot, "apps/cli/src/fleet-supervisor.ts"), "utf8");

// Built in beforeAll, not at import time: a failing `git init` at module scope surfaces as a
// collection error rather than a test failure, and the temp directory leaks if this file is
// imported but never run.
let probeRoot = "";

beforeAll(() => {
  probeRoot = mkdtempSync(path.join(tmpdir(), "serai-gitignore-lane-home-"));
  execFileSync("git", ["init", "-q"], { cwd: probeRoot, encoding: "utf8" });
  writeFileSync(path.join(probeRoot, ".gitignore"), committedGitignore);
});

afterAll(() => {
  if (probeRoot) rmSync(probeRoot, { recursive: true, force: true });
});

function isIgnored(relative: string): boolean {
  const absolute = path.join(probeRoot, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, "probe\n");
  const result = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: probeRoot,
    encoding: "utf8"
  });
  return !result.split("\n").some((line) => line.endsWith(` ${relative}`));
}

describe("committed .gitignore covers the fleet lane HOME", () => {
  it.each([
    ".serai/lane-home/probe",
    ".serai/lane-home/.claude/settings.json",
    ".serai/lane-home/.serai/agent.claude-code.json"
  ])("ignores %s", (relative) => {
    expect(isIgnored(relative)).toBe(true);
  });

  it("still tracks the committed project binding next to it", () => {
    // .serai/config.json is committed project state; an over-broad rule would drop it.
    expect(isIgnored(".serai/config.json")).toBe(false);
  });

  it("stays tied to the HOME the fleet supervisor actually provisions", () => {
    // If the lane HOME is ever renamed, this fails instead of silently orphaning the rule.
    expect(supervisorSource).toContain('join(resolve(worktreePath), ".serai", "lane-home")');
    expect(committedGitignore).toMatch(/^\/?\.serai\/lane-home\/$/mu);
  });
});
