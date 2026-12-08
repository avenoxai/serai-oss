import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  backupRunDir,
  backupRunId,
  classifyArtifact,
  harnessStatePath,
  isAutoHealable,
  loadInstalled,
  removeInstalled,
  writeBackup,
  writeInstalled,
  type InstalledHarness
} from "../src/harness-state.js";

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-harness-state-"));
}

const sampleState: InstalledHarness = {
  schemaVersion: 1,
  release: "harness.2026.06.0",
  bundleVersion: "abc123",
  hubUrl: "https://app.serai.run",
  installedAt: "2026-06-05T00:00:00.000Z",
  perSurface: {
    "claude-code": {
      "claude-code:skill:serai-memory/SKILL.md": { class: "skill", installedHash: "hash_a", ownership: "hub" }
    }
  }
};

describe("classifyArtifact", () => {
  it.each([
    ["disk equals canonical -> up-to-date", "c", "c", "anything", "up-to-date"],
    ["disk equals canonical even with no record -> up-to-date (self-heal ground truth)", "c", "c", undefined, "up-to-date"],
    ["disk absent -> missing", null, "c", "old", "missing"],
    ["disk equals installed but not canonical -> stale", "old", "c", "old", "stale"],
    ["disk differs from both, has record -> locally-modified", "edited", "c", "old", "locally-modified"],
    ["disk differs from canonical, no record -> unmanaged", "edited", "c", undefined, "unmanaged"]
  ])("%s", (_label, disk, canonical, installed, expected) => {
    expect(classifyArtifact(disk as string | null, canonical as string, installed as string | undefined)).toBe(expected);
  });

  it("treats missing as auto-healable along with stale, but never locally-modified/unmanaged", () => {
    expect(isAutoHealable("stale")).toBe(true);
    expect(isAutoHealable("missing")).toBe(true);
    expect(isAutoHealable("locally-modified")).toBe(false);
    expect(isAutoHealable("unmanaged")).toBe(false);
    expect(isAutoHealable("diverged")).toBe(false);
    expect(isAutoHealable("up-to-date")).toBe(false);
  });
});

describe("installed-harness persistence", () => {
  let homeDir: string;
  beforeEach(() => { homeDir = makeTempHome(); });
  afterEach(() => { rmSync(homeDir, { recursive: true, force: true }); });

  it("round-trips a written record", () => {
    writeInstalled(homeDir, sampleState);
    const loaded = loadInstalled(homeDir);
    expect(loaded?.bundleVersion).toBe("abc123");
    expect(loaded?.perSurface["claude-code"]?.["claude-code:skill:serai-memory/SKILL.md"]?.installedHash).toBe("hash_a");
  });

  it("writes the file 0600 under a 0700 dir, atomically (no leftover .tmp)", () => {
    writeInstalled(homeDir, sampleState);
    const path = harnessStatePath(homeDir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(homeDir, ".serai")).mode & 0o777).toBe(0o700);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it("returns undefined for a missing file (degrades to no-record)", () => {
    expect(loadInstalled(homeDir)).toBeUndefined();
  });

  it("returns undefined for a corrupt/truncated file instead of throwing", () => {
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    writeFileSync(harnessStatePath(homeDir), '{ "schemaVersion": 1, "bundleVersion": ', "utf8");
    expect(() => loadInstalled(homeDir)).not.toThrow();
    expect(loadInstalled(homeDir)).toBeUndefined();
  });

  it("rejects a wrong schemaVersion or missing bundleVersion", () => {
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    writeFileSync(harnessStatePath(homeDir), JSON.stringify({ schemaVersion: 2, bundleVersion: "x", perSurface: {} }), "utf8");
    expect(loadInstalled(homeDir)).toBeUndefined();
    writeFileSync(harnessStatePath(homeDir), JSON.stringify({ schemaVersion: 1, perSurface: {} }), "utf8");
    expect(loadInstalled(homeDir)).toBeUndefined();
  });

  it("removeInstalled is idempotent", () => {
    expect(removeInstalled(homeDir)).toBe(false);
    writeInstalled(homeDir, sampleState);
    expect(removeInstalled(homeDir)).toBe(true);
    expect(existsSync(harnessStatePath(homeDir))).toBe(false);
    expect(removeInstalled(homeDir)).toBe(false);
  });
});

describe("backups", () => {
  let homeDir: string;
  beforeEach(() => { homeDir = makeTempHome(); });
  afterEach(() => { rmSync(homeDir, { recursive: true, force: true }); });

  it("two run ids at the same instant never collide (pid + random suffix)", () => {
    const fixedMs = Date.parse("2026-06-05T12:00:00.000Z");
    const a = backupRunId(fixedMs, "aaaa");
    const b = backupRunId(fixedMs, "bbbb");
    expect(a).not.toBe(b);
    expect(a).toContain(String(process.pid));
  });

  it("writes a backup under ~/.serai/backups/harness/<run>/<surface>/ and sanitizes the label", () => {
    const runId = backupRunId(Date.parse("2026-06-05T12:00:00.000Z"), "abcd");
    const path = writeBackup(homeDir, runId, "claude-code", "serai-memory/SKILL.md", "old bytes");
    expect(readFileSync(path, "utf8")).toBe("old bytes");
    expect(path.startsWith(backupRunDir(homeDir, runId))).toBe(true);
    expect(path).toContain("serai-memory_SKILL.md");
    // Never lands in Claude's native backups dir.
    expect(path).not.toContain(join(".claude", "backups"));
  });

  it("prunes completed backup runs to the configured newest count", () => {
    const savedKeep = process.env.SERAI_HARNESS_BACKUP_KEEP;
    process.env.SERAI_HARNESS_BACKUP_KEEP = "2";
    try {
      const runIds = [
        backupRunId(Date.parse("2026-06-05T10:00:00.000Z"), "aaaa"),
        backupRunId(Date.parse("2026-06-05T11:00:00.000Z"), "bbbb"),
        backupRunId(Date.parse("2026-06-05T12:00:00.000Z"), "cccc")
      ];
      for (const runId of runIds) writeBackup(homeDir, runId, "codex", "hook.json", runId);

      expect(readdirSync(join(homeDir, ".serai", "backups", "harness")).sort()).toEqual(runIds.slice(1).sort());
      expect(existsSync(backupRunDir(homeDir, runIds[0]!))).toBe(false);
      expect(readFileSync(join(backupRunDir(homeDir, runIds[2]!), "codex", "hook.json"), "utf8")).toBe(runIds[2]);
    } finally {
      if (savedKeep === undefined) delete process.env.SERAI_HARNESS_BACKUP_KEEP;
      else process.env.SERAI_HARNESS_BACKUP_KEEP = savedKeep;
    }
  });
});
