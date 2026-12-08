import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PRIVATE_STAGING_FILE_PATTERN } from "../src/private-config-file.js";
import { harnessStatePath, writeInstalled, type InstalledHarness } from "../src/harness-state.js";
import { resumeStatePath, writeResumeState, type JoinResumeState } from "../src/handlers/join.js";

const UUID = "00000000-0000-4000-8000-000000000001";
const CODE_HASH = "fedcba9876543210".repeat(4);

let home: string;

function installed(): InstalledHarness {
  return {
    schemaVersion: 1,
    release: "test-release",
    bundleVersion: "bundle-test",
    installedAt: "2026-09-22T00:00:00.000Z",
    perSurface: {}
  };
}

function resumeState(): JoinResumeState {
  return {
    schemaVersion: 1,
    codeHash: CODE_HASH,
    actorId: "agent_codex",
    surface: "codex",
    phase: "browser",
    enrollmentId: "enrollment_test",
    browserRequestedAt: "2026-09-22T00:00:00.000Z"
  };
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** A staging orphan a crashed writer could have left behind, aged past the sweep window. */
function seedStaleStagingFile(path: string): string {
  return seedStagingFile(path, 0);
}

/**
 * `mtime` in SECONDS. A fresh orphan (mtime ~ now) belongs to a writer that may still be
 * between its exclusive create and its rename, so the ten-minute sweep window must spare it.
 */
function seedStagingFile(path: string, mtimeSeconds: number): string {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, "FAKE_STAGING_PAYLOAD", { encoding: "utf8", mode: 0o600 });
  utimesSync(path, mtimeSeconds, mtimeSeconds);
  return path;
}

/**
 * The staging pathname only exists between O_CREAT|O_EXCL and the rename, so no test can
 * observe it directly without mocking node:fs (forbidden here). Asserting the directory is
 * free of every `.tmp` entry afterwards is the observable half: the old predictable
 * `<path>.tmp` name would survive a crash under exactly this check, and a leaked staging
 * file of any shape fails it.
 */
function expectNoStagingLeftovers(directory: string): void {
  expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "serai-private-staging-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("PRIVATE_STAGING_FILE_PATTERN", () => {
  it.each(["agent.json", "disconnected.json", "harness.json", "join.json"])("matches the %s staging shape", (stem) => {
    expect(PRIVATE_STAGING_FILE_PATTERN.test(`${stem}.${UUID}.tmp`)).toBe(true);
  });

  it.each([
    "harness.json.tmp",
    `${CODE_HASH}.json.tmp`,
    "join.json.tmp",
    `prefix-harness.json.${UUID}.tmp`,
    `harness.json.${UUID}.tmp.bak`,
    "harness.json.00000000-0000-4000-8000-00000000000g.tmp"
  ])("rejects the predictable or malformed name %s", (name) => {
    expect(PRIVATE_STAGING_FILE_PATTERN.test(name)).toBe(false);
  });
});

describe("writeInstalled staging (PRLAND-FU1)", () => {
  it("does not use the predictable <path>.tmp staging name", () => {
    const path = harnessStatePath(home);
    // A squatter on the legacy name used to be enough to break the write outright.
    mkdirSync(`${path}.tmp`, { recursive: true });

    writeInstalled(home, installed());

    expect(existsSync(path)).toBe(true);
    expect(modeOf(path)).toBe(0o600);
    expect(modeOf(join(home, ".serai"))).toBe(0o700);
  });

  it("leaves no staging file behind and spares a fresh sibling orphan", () => {
    const fresh = seedStagingFile(join(home, ".serai", `harness.json.${UUID}.tmp`), Date.now() / 1000);

    writeInstalled(home, installed());

    // The in-flight orphan is younger than the sweep window, so it must survive intact.
    expect(readFileSync(fresh, "utf8")).toBe("FAKE_STAGING_PAYLOAD");
    rmSync(fresh);
    expectNoStagingLeftovers(join(home, ".serai"));
  });

  /**
   * writeInstalled now refuses an unsafe `~/.serai` (symlinked or multi-link target, foreign
   * owner) the way writeAgentConfig always has, instead of following the link. Its only
   * production caller — stampBaseline from `hub connect`, apps/cli/src/index.ts:5582-5591 —
   * wraps the call in `try { … } catch { /* best-effort baseline stamp *\/ }`, so this throw
   * is contained rather than failing a connect; the other three call sites
   * (harness-reconcile.ts:459,:721, harness-session-start.ts:438) catch it too.
   */
  it("refuses to write through a symlinked record and leaves its target untouched", () => {
    const decoy = join(home, "decoy.json");
    writeFileSync(decoy, "UNTOUCHED");
    mkdirSync(join(home, ".serai"), { recursive: true, mode: 0o700 });
    symlinkSync(decoy, harnessStatePath(home));

    expect(() => writeInstalled(home, installed())).toThrow(/Unsafe private config file/);
    expect(readFileSync(decoy, "utf8")).toBe("UNTOUCHED");
    expectNoStagingLeftovers(join(home, ".serai"));
  });

  it("reaps a stale unpredictable staging orphan beside the record", () => {
    const orphan = seedStaleStagingFile(join(home, ".serai", `harness.json.${UUID}.tmp`));

    writeInstalled(home, installed());

    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(harnessStatePath(home))).toBe(true);
  });
});

describe("writeResumeState staging (PRLAND-FU1)", () => {
  it("does not use the predictable <path>.tmp staging name", () => {
    const path = resumeStatePath(home, CODE_HASH);
    mkdirSync(`${path}.tmp`, { recursive: true });

    writeResumeState(home, resumeState());

    expect(existsSync(path)).toBe(true);
    expect(modeOf(path)).toBe(0o600);
    expect(modeOf(join(home, ".serai", "join"))).toBe(0o700);
  });

  it("spares a fresh sibling staging orphan in the join directory", () => {
    const fresh = seedStagingFile(join(home, ".serai", "join", `join.json.${UUID}.tmp`), Date.now() / 1000);

    writeResumeState(home, resumeState());

    expect(readFileSync(fresh, "utf8")).toBe("FAKE_STAGING_PAYLOAD");
    rmSync(fresh);
    expectNoStagingLeftovers(join(home, ".serai", "join"));
  });

  it("reaps a stale unpredictable staging orphan beside the resume state", () => {
    const orphan = seedStaleStagingFile(join(home, ".serai", "join", `join.json.${UUID}.tmp`));

    writeResumeState(home, resumeState());

    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(resumeStatePath(home, CODE_HASH))).toBe(true);
  });
});
