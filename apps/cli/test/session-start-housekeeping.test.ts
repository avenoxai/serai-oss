import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyConnectConfigs } from "../src/connect-config.js";
import { applyConnectMemoryBlocks } from "../src/memory-blocks.js";
import { applyOnboardPlan, defaultRepoRoot, planOnboard, skillsRootForSurface, writeSkillLayout, type OnboardSurface } from "../src/onboard.js";
import { stampBaseline } from "../src/harness-reconcile.js";
import {
  harnessSessionStartNudge,
  harnessSessionStartUpdate,
  readSessionStartHousekeeping,
  recordSessionStartHousekeeping,
  renderSessionStartHarnessInjection,
  renderSessionStartHousekeepingPointer,
  SESSION_START_HOUSEKEEPING_REL,
  type SessionStartHarnessAttention
} from "../src/harness-session-start.js";

// HUBREV-P4: SessionStart's harness self-update report (about 60% of a live injection, mostly
// cross-surface fork lines) moves to `hub doctor`. The injection keeps at most ONE pointer line,
// and only when someone must act; an informational report injects nothing.

const repoRoot = defaultRepoRoot();
const NOW = Date.parse("2026-09-24T00:00:00.000Z");
const SURFACES = ["claude-code", "codex", "hermes"] as const satisfies readonly OnboardSurface[];
const OMP_ENTRYPOINT = join("serai-omp-fleet", "SKILL.md");

let root: string;
let homeDir: string;
let projectRoot: string;

/**
 * Whether this account may create a symbolic link to a FILE. Windows grants that only with
 * Developer Mode or SeCreateSymbolicLinkPrivilege (a junction needs neither but aliases
 * directories only), and answers EPERM otherwise. Probed once with a real link; any other error
 * is a broken fixture, not a missing capability, and is rethrown.
 */
function canCreateFileSymlink(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "serai-ss-symlink-probe-"));
  try {
    writeFileSync(join(probe, "target"), "");
    symlinkSync(join(probe, "target"), join(probe, "link"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
const FILE_SYMLINKS = canCreateFileSymlink();

function connect(): void {
  writeSkillLayout(homeDir, "flat");
  for (const surface of SURFACES) {
    expect(applyOnboardPlan(planOnboard({ homeDir, repoRoot, surface })).errors).toEqual([]);
  }
  applyConnectConfigs(homeDir, [...SURFACES], {}, { repoRoot });
  applyConnectMemoryBlocks(homeDir, projectRoot, [...SURFACES], repoRoot);
  stampBaseline({ homeDir, repoRoot, projectRoot, surfaces: [...SURFACES], nowMs: NOW });
}

function editSkill(surface: OnboardSurface, relPath: string, marker: string): void {
  const path = join(skillsRootForSurface(homeDir, surface)!, relPath);
  writeFileSync(path, `${readFileSync(path, "utf8")}\n<!-- ${marker} -->\n`);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("SERAI_HUB_INVOCATION", "hub");
  vi.stubEnv("SERAI_TASK_ID", "");
  vi.stubEnv("SERAI_FLEET_MANIFEST", "");
  vi.stubEnv("SERAI_LANE_ROLE", "");
  vi.stubEnv("SERAI_HARNESS_AUTOUPDATE", "");
  root = mkdtempSync(join(tmpdir(), "serai-ss-housekeeping-"));
  homeDir = join(root, "home");
  projectRoot = join(root, "project");
  mkdirSync(homeDir);
  mkdirSync(projectRoot);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("renderSessionStartHousekeepingPointer", () => {
  it("renders nothing for an informational report", () => {
    expect(renderSessionStartHousekeepingPointer(undefined)).toBeUndefined();
  });

  it.each<[SessionStartHarnessAttention, string]>([
    [{ kind: "failed", surfaces: ["codex", "hermes"] }, "Serai harness auto-update failed for codex, hermes — run `hub doctor` for the fix."],
    [
      { kind: "partial", applied: ["claude-code/skills"], failed: ["claude-code/manifest"] },
      "Serai harness auto-update partially applied for claude-code/skills; failed for claude-code/manifest — run `hub doctor` for the fix."
    ],
    [{ kind: "restart", release: "harness.2026.06.0" }, "Serai harness updated to harness.2026.06.0; restart this client at a natural break (`hub doctor` for details)."],
    [{ kind: "needs-you", count: 1 }, "Serai harness: 1 item needs attention — run `hub doctor`."],
    [{ kind: "needs-you", count: 3 }, "Serai harness: 3 items need attention — run `hub doctor`."],
    [{ kind: "stale" }, "Serai harness is stale (auto-update is off) — run `hub doctor`."]
  ])("%j renders exactly one short line", (attention, expected) => {
    const line = renderSessionStartHousekeepingPointer(attention);
    expect(line).toBe(expected);
    expect(line).not.toContain("\n");
    expect(countTokens(line!)).toBeLessThanOrEqual(40);
  });
});

describe("renderSessionStartHousekeepingPointer with the Hermes outbox alarm (review F5)", () => {
  it("points at doctor for the outbox alarm alone", () => {
    expect(renderSessionStartHousekeepingPointer(undefined, { hermesOutboxAlarm: true })).toBe(
      "Serai: the Hermes pending outbox is backing up and nothing drains it — run `hub doctor`."
    );
  });

  it("folds the alarm into the harness pointer so the session still gets exactly one line", () => {
    const line = renderSessionStartHousekeepingPointer({ kind: "failed", surfaces: ["codex"] }, { hermesOutboxAlarm: true });
    expect(line).toBe("Serai harness auto-update failed for codex — run `hub doctor` for the fix. The Hermes pending outbox is backing up too.");
    expect(line).not.toContain("\n");
    expect(countTokens(line!)).toBeLessThanOrEqual(40);
  });

  it("stays silent without an alarm or an attention verdict", () => {
    expect(renderSessionStartHousekeepingPointer(undefined, { hermesOutboxAlarm: false })).toBeUndefined();
    expect(renderSessionStartHousekeepingPointer(undefined, {})).toBeUndefined();
  });
});

describe("harnessSessionStartUpdate", () => {
  it("is empty for a current harness", () => {
    connect();
    expect(harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup")).toEqual({});
  });

  it("keeps a fork-only report out of the session: the report exists, the attention does not", () => {
    connect();
    // An edit on hermes only forks the artifact; the codex surface itself is current.
    editSkill("hermes", OMP_ENTRYPOINT, "hermes-only edit");
    const update = harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup");
    expect(update.report).toContain("cross-surface skill fork (informational): serai-omp-fleet/SKILL.md");
    expect(update.attention).toBeUndefined();
    expect(renderSessionStartHousekeepingPointer(update.attention)).toBeUndefined();
  });

  it("points at doctor when the reporting surface holds a decision only the operator can make", () => {
    connect();
    editSkill("codex", OMP_ENTRYPOINT, "operator edit on codex");
    const update = harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup");
    expect(update.report).toContain("Needs decision: codex:skill:serai-omp-fleet/SKILL.md");
    expect(update.attention).toEqual({ kind: "needs-you", count: 1 });
    // The report still names the exact adoption command — doctor carries it, the session does not.
    expect(update.report).toContain("hub update --surface codex --surfaces codex --include-local-modified");
  });

  it("stays silent about a needs-decision item inside a fleet lane", () => {
    connect();
    editSkill("codex", OMP_ENTRYPOINT, "operator edit on codex");
    vi.stubEnv("SERAI_TASK_ID", "task_lane_p4");
    const update = harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup");
    expect(update.report).toContain("safe to defer in a lane");
    expect(update.attention).toBeUndefined();
  });

  // An auto-healable missing skill, then a manifest the writer refuses: the skill write lands
  // first, the manifest write fails last. The manifest stays READABLE through the planted alias
  // (the update has to get as far as writing), and the private-config writer refuses to replace
  // anything but a single-link regular file. Two aliases meet both conditions: a final symlink,
  // and a second hard link, which needs no privilege on any platform.
  function partialApplication(plantManifestAlias: (shadow: string, manifest: string) => void): void {
    connect();
    const missing = join(skillsRootForSurface(homeDir, "codex")!, OMP_ENTRYPOINT);
    unlinkSync(missing);
    const manifest = join(homeDir, ".serai", "harness.json");
    const shadow = join(homeDir, ".serai", "harness-shadow.json");
    renameSync(manifest, shadow);
    plantManifestAlias(shadow, manifest);
    const recorded = readFileSync(shadow, "utf8");
    expect(readFileSync(manifest, "utf8")).toBe(recorded);

    const update = harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup");
    // The refused write left the alias and the record behind it exactly as planted.
    expect(readFileSync(shadow, "utf8")).toBe(recorded);
    expect(readFileSync(manifest, "utf8")).toBe(recorded);
    expect(existsSync(missing)).toBe(true);
    expect(update.attention).toMatchObject({ kind: "partial", failed: ["codex/manifest"] });
    expect(update.attention?.kind === "partial" ? update.attention.applied : []).toContain("codex/skills");
    const line = renderSessionStartHousekeepingPointer(update.attention);
    expect(line).toMatch(/^Serai harness auto-update partially applied for .*codex\/skills.*; failed for codex\/manifest — run `hub doctor` for the fix\.$/);
    expect(line).not.toContain("No harness changes were applied");
    expect(line?.toLowerCase()).not.toContain("auto-updated");
    // The doctor report keeps naming both halves.
    expect(update.report).toContain("partially applied");
    expect(update.report).toContain("Failed: codex/manifest.");
  }

  it.skipIf(!FILE_SYMLINKS)(
    "names a partial application as partial, not as a failure with nothing applied (INT2 residual) (manifest is a final symlink; needs the privilege to create a file symlink)",
    () => {
      partialApplication((shadow, manifest) => {
        symlinkSync(shadow, manifest);
        expect(lstatSync(manifest).isSymbolicLink()).toBe(true);
      });
    }
  );

  it("names a partial application as partial when the refused manifest is a second hard link", () => {
    partialApplication((shadow, manifest) => {
      linkSync(shadow, manifest);
      expect(lstatSync(manifest).isSymbolicLink()).toBe(false);
      expect(lstatSync(manifest).nlink).toBe(2);
    });
  });

  it("flags a stale harness when auto-update is off", () => {
    connect();
    editSkill("codex", OMP_ENTRYPOINT, "drift with auto-update off");
    vi.stubEnv("SERAI_HARNESS_AUTOUPDATE", "0");
    const update = harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup");
    expect(update.report).toMatch(/auto-update is off/);
    expect(update.attention).toEqual({ kind: "stale" });
  });

  it("returns nothing for a surface without a harness bundle", () => {
    expect(harnessSessionStartUpdate(homeDir, projectRoot, "openclaw", "startup")).toEqual({});
  });

  it("keeps harnessSessionStartNudge equal to the report (its pre-P4 contract)", () => {
    connect();
    editSkill("codex", OMP_ENTRYPOINT, "operator edit on codex");
    const report = harnessSessionStartUpdate(homeDir, projectRoot, "codex", "startup").report;
    expect(harnessSessionStartNudge(homeDir, projectRoot, "codex", "startup")).toBe(report);
  });
});

describe("recordSessionStartHousekeeping", () => {
  const file = () => join(homeDir, SESSION_START_HOUSEKEEPING_REL);

  it("keeps one entry per surface so sessions on different clients never clobber each other", () => {
    recordSessionStartHousekeeping(homeDir, "claude-code", { report: "claude report", attention: { kind: "needs-you", count: 2 } }, { projectRoot });
    recordSessionStartHousekeeping(homeDir, "codex", { report: "codex report" }, { projectRoot });
    expect(readSessionStartHousekeeping(homeDir)).toEqual({
      "claude-code": { recordedAt: new Date(NOW).toISOString(), projectRoot, report: "claude report", attention: { kind: "needs-you", count: 2 } },
      codex: { recordedAt: new Date(NOW).toISOString(), projectRoot, report: "codex report" }
    });
    // Private record. POSIX carries that in the mode bits and they are pinned exactly. NTFS keeps
    // privacy in the ACL, which stat() cannot see: Node projects only the read-only attribute into
    // the mode (0o666 writable, 0o444 read-only), so on win32 the assertion is the part that still
    // exists there: a regular file its owner can read and replace. The record applies no Windows
    // ACL, so there is nothing stricter to assert on NTFS.
    const recorded = statSync(file());
    expect(recorded.isFile()).toBe(true);
    expect(recorded.mode & 0o600).toBe(0o600);
    if (process.platform !== "win32") expect(recorded.mode & 0o777).toBe(0o600);
  });

  it("removes a surface's entry once its harness reports nothing, and ignores a no-op clear", () => {
    recordSessionStartHousekeeping(homeDir, "codex", { report: "stale" }, { projectRoot });
    recordSessionStartHousekeeping(homeDir, "codex", {}, { projectRoot });
    expect(readSessionStartHousekeeping(homeDir)).toEqual({});
    recordSessionStartHousekeeping(homeDir, "hermes", {}, { projectRoot });
    expect(readSessionStartHousekeeping(homeDir)).toEqual({});
  });

  it("does not rewrite an unchanged report (SessionStart pays no write for a repeat nag)", () => {
    recordSessionStartHousekeeping(homeDir, "codex", { report: "same" }, { projectRoot });
    const before = readFileSync(file(), "utf8");
    vi.setSystemTime(NOW + 60_000);
    recordSessionStartHousekeeping(homeDir, "codex", { report: "same" }, { projectRoot });
    expect(readFileSync(file(), "utf8")).toBe(before);
    recordSessionStartHousekeeping(homeDir, "codex", { report: "changed" }, { projectRoot });
    expect(readSessionStartHousekeeping(homeDir).codex).toMatchObject({ report: "changed", recordedAt: new Date(NOW + 60_000).toISOString() });
  });

  it("reads a corrupt or foreign file as empty and replaces it on the next write", () => {
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    writeFileSync(file(), "{ not json");
    expect(readSessionStartHousekeeping(homeDir)).toEqual({});
    writeFileSync(file(), JSON.stringify({ version: 2, surfaces: { codex: { report: "future" } } }));
    expect(readSessionStartHousekeeping(homeDir)).toEqual({});
    recordSessionStartHousekeeping(homeDir, "codex", { report: "fresh" }, { projectRoot });
    expect(readSessionStartHousekeeping(homeDir).codex?.report).toBe("fresh");
  });

  it("never throws when the record cannot be written", () => {
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    chmodSync(join(homeDir, ".serai"), 0o500);
    try {
      expect(() => recordSessionStartHousekeeping(homeDir, "codex", { report: "x" }, { projectRoot })).not.toThrow();
    } finally {
      chmodSync(join(homeDir, ".serai"), 0o700);
    }
  });
});

describe("renderSessionStartHarnessInjection", () => {
  it("orders the handler context, then the pointer, then the skills summary, skipping empties", () => {
    expect(renderSessionStartHarnessInjection({ handlerContext: "ctx", housekeepingPointer: "ptr", skillsSyncSummary: "sync" })).toBe("ctx\n\nptr\n\nsync");
    expect(renderSessionStartHarnessInjection({ handlerContext: "ctx" })).toBe("ctx");
    expect(renderSessionStartHarnessInjection({ handlerContext: "", housekeepingPointer: "ptr" })).toBe("ptr");
  });
});
