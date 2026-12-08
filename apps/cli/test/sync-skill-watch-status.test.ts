import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireDaemonLock } from "@serai/core";
import { daemonPidfilePath } from "../src/agent-config.js";
import { assessSyncHealth } from "../src/handlers/sync.js";
import { writeSkillWatchState } from "../src/sync-daemon.js";
import { INFORMATIONAL_CHECK_NAMES, renderSurfaceSkillSyncLine } from "../src/wire.js";

// W1-C. `hub sync-status` and `hub doctor` both have to answer "is anything watching my personal
// skill tree, and is anything waiting on me?" — and neither may lie when the daemon is gone.

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-skillwatch-status-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("assessSyncHealth — skill watcher reporting", () => {
  const now = new Date("2026-09-12T10:00:00.000Z");

  it("reports off when no daemon has ever run", () => {
    const assessment = assessSyncHealth({ flags: { homeDir: root }, now });

    expect(assessment.daemon.skillWatch).toEqual({ status: "off" });
  });

  it("reports the live daemon's watcher status, root, and last skill cycle", () => {
    acquireDaemonLock(daemonPidfilePath(root), now);
    writeSkillWatchState(root, {
      status: "watching",
      root: join(root, ".agents", "skills"),
      updatedAt: "2026-09-12T09:59:30.000Z",
      pid: 4242,
      lastCycle: {
        at: "2026-09-12T09:59:30.000Z",
        reason: "watch",
        ok: true,
        pushed: 2,
        conflicts: 1
      }
    });

    const assessment = assessSyncHealth({ flags: { homeDir: root }, now });

    expect(assessment.daemon.skillWatch).toEqual({
      status: "watching",
      root: join(root, ".agents", "skills"),
      updatedAt: "2026-09-12T09:59:30.000Z",
      lastCycle: {
        at: "2026-09-12T09:59:30.000Z",
        reason: "watch",
        ok: true,
        pushed: 2,
        conflicts: 1
      }
    });
  });

  it("carries the polling fallback's reason through to the status payload", () => {
    acquireDaemonLock(daemonPidfilePath(root), now);
    writeSkillWatchState(root, {
      status: "polling",
      root: join(root, ".agents", "skills"),
      updatedAt: "2026-09-12T09:59:30.000Z",
      detail: "recursive watch unavailable (ERR_FEATURE_UNAVAILABLE_ON_PLATFORM); polling every 30000ms"
    });

    const assessment = assessSyncHealth({ flags: { homeDir: root }, now });

    expect(assessment.daemon.skillWatch.status).toBe("polling");
    expect(assessment.daemon.skillWatch.detail).toContain("recursive watch unavailable");
  });

  it("refuses to report a stale record as live after the daemon is gone", () => {
    // A daemon that crashed leaves its `watching` record behind. Liveness, not the file, decides.
    writeSkillWatchState(root, {
      status: "watching",
      root: join(root, ".agents", "skills"),
      updatedAt: "2026-09-12T09:00:00.000Z"
    });

    const assessment = assessSyncHealth({ flags: { homeDir: root }, now });

    expect(assessment.daemon.skillWatch.status).toBe("off");
    // The record's own fields still round-trip, so the reader can say WHEN it went quiet.
    expect(assessment.daemon.skillWatch.updatedAt).toBe("2026-09-12T09:00:00.000Z");
  });

  it("never turns the watcher state into a health finding", () => {
    writeSkillWatchState(root, { status: "off", root: join(root, ".agents", "skills"), updatedAt: now.toISOString() });

    const assessment = assessSyncHealth({ flags: { homeDir: root }, now });

    expect(assessment.health.reasons.join(" ")).not.toContain("skill");
  });
});

describe("renderSurfaceSkillSyncLine", () => {
  const now = new Date("2026-09-12T00:00:00.000Z");

  it.each([
    [{ watcher: "watching" as const, escalated: 0 }, "sync: watcher watching, 0 escalated"],
    [{ watcher: "polling" as const, escalated: 0 }, "sync: watcher polling, 0 escalated"],
    [{ watcher: "off" as const, escalated: 0 }, "sync: watcher off, 0 escalated"],
    [
      { watcher: "watching" as const, escalated: 3, oldestEscalatedAt: "2026-09-07T00:00:00.000Z" },
      "sync: watcher watching, 3 escalated, oldest 5d"
    ],
    [
      { watcher: "off" as const, escalated: 1, oldestEscalatedAt: "2026-09-11T18:00:00.000Z" },
      "sync: watcher off, 1 escalated, oldest <1d"
    ]
  ])("renders %j", (input, expected) => {
    expect(renderSurfaceSkillSyncLine({ ...input, now })).toBe(expected);
  });

  it("omits the age when there is nothing escalated to age", () => {
    expect(
      renderSurfaceSkillSyncLine({ watcher: "watching", escalated: 0, oldestEscalatedAt: "2026-09-01T00:00:00.000Z", now })
    ).toBe("sync: watcher watching, 0 escalated");
  });
});

describe("INFORMATIONAL_CHECK_NAMES", () => {
  it("classifies the doctor sync line as state, not a wiring defect", () => {
    // The second guard that keeps a personal-tree escalation from flipping `wired` on
    // `hub doctor --deep` (the first is that the check is always emitted `ok: true`).
    expect(INFORMATIONAL_CHECK_NAMES.has("skill-sync")).toBe(true);
    expect(INFORMATIONAL_CHECK_NAMES.has("session-start-hook")).toBe(false);
  });

  it("renders the escalation count in the detail, never as a failed checkbox", () => {
    // Review MINOR-2: human doctor prints `[${check.ok ? "x" : " "}]`, so an `ok: false`
    // informational check showed `[ ] skill-sync …` under a surface that also said `wired`.
    // The doctor command therefore emits this check with `ok: true` and carries the signal in the
    // rendered line (human) and in `surface.skillSync.escalated` (machine).
    const line = renderSurfaceSkillSyncLine({
      watcher: "watching",
      escalated: 2,
      oldestEscalatedAt: "2026-09-09T00:00:00.000Z",
      now: new Date("2026-09-12T00:00:00.000Z")
    });
    const check = { name: "skill-sync", ok: true, detail: line };

    expect(check.ok).toBe(true);
    expect(`[${check.ok ? "x" : " "}] ${check.name} — ${check.detail}`).toBe(
      "[x] skill-sync — sync: watcher watching, 2 escalated, oldest 3d"
    );
  });
});
