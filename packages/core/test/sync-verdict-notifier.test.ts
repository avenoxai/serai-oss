import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SYNC_CRIT_REMINDER_MS,
  readSyncVerdictSnapshot,
  recordSyncVerdict
} from "../src/store.js";

describe("sync verdict transition notifier", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
    dir = mkdtempSync(join(tmpdir(), "serai-sync-verdict-"));
    path = join(dir, "status.json");
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const observation = (verdict: "ok" | "warn" | "crit") => ({
    verdict,
    reasons: verdict === "crit" ? ["outbox stalled", "DLQ growing", "retry ledger non-empty", "fourth omitted"] : [],
    outboxDepth: verdict === "crit" ? 1_035 : 0,
    dlqCount: verdict === "crit" ? 6_646 : 0,
    lastDrainProgressAt: "2026-07-11T22:19:00.000Z"
  });

  it.each([
    ["NaN outbox", { outboxDepth: NaN }],
    ["infinite DLQ", { dlqCount: Infinity }],
    ["negative outbox", { outboxDepth: -1 }],
    ["fractional DLQ", { dlqCount: 0.5 }],
    ["unsafe outbox", { outboxDepth: Number.MAX_SAFE_INTEGER + 1 }],
    ["invalid basis", { basis: { ackedSeq: -1, lastPushedSeq: 0, evaluatedAt: "2026-07-12T00:00:00.000Z" } }]
  ])("refuses %s observations without replacing critical evidence or announcing recovery", (_label, invalid) => {
    recordSyncVerdict({ path, observation: observation("crit") });
    const before = readFileSync(path, "utf8");
    const warRoom = vi.fn();
    const desktop = vi.fn();

    expect(() => recordSyncVerdict({
      path,
      observation: { ...observation("ok"), ...invalid },
      emitWarRoomEvent: warRoom,
      notifyDesktop: desktop
    })).toThrow(/invalid|finite|integer/i);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readSyncVerdictSnapshot(path)?.verdict).toBe("crit");
    expect(warRoom).not.toHaveBeenCalled();
    expect(desktop).not.toHaveBeenCalled();
  });

  it("notifies on crit entry, bounds reminders to six hours, and always notifies recovery", () => {
    const warRoom = vi.fn();
    const desktop = vi.fn();

    expect(recordSyncVerdict({ path, observation: observation("crit"), emitWarRoomEvent: warRoom, notifyDesktop: desktop }).notification).toBe("crit");
    expect(readSyncVerdictSnapshot(path)?.reasons).toHaveLength(3);

    vi.advanceTimersByTime(DEFAULT_SYNC_CRIT_REMINDER_MS - 1);
    expect(recordSyncVerdict({ path, observation: observation("crit"), emitWarRoomEvent: warRoom, notifyDesktop: desktop }).notification).toBeUndefined();

    vi.advanceTimersByTime(1);
    expect(recordSyncVerdict({ path, observation: observation("crit"), emitWarRoomEvent: warRoom, notifyDesktop: desktop }).notification).toBe("crit-reminder");

    expect(recordSyncVerdict({ path, observation: observation("warn"), emitWarRoomEvent: warRoom, notifyDesktop: desktop }).notification).toBe("recovery");
    expect(warRoom.mock.calls.map(([kind]) => kind)).toEqual(["crit", "crit-reminder", "recovery"]);
    expect(desktop).toHaveBeenCalledTimes(3);
  });

  it("resumes the reminder bound from persisted state after restart and swallows signal failures", () => {
    recordSyncVerdict({ path, observation: observation("crit") });
    vi.advanceTimersByTime(DEFAULT_SYNC_CRIT_REMINDER_MS);

    expect(() => recordSyncVerdict({
      path,
      observation: observation("crit"),
      emitWarRoomEvent: () => { throw new Error("war room unavailable"); },
      notifyDesktop: () => { throw new Error("osascript unavailable"); }
    })).not.toThrow();
    expect(readSyncVerdictSnapshot(path)).toMatchObject({
      verdict: "crit",
      lastNotificationKind: "crit-reminder"
    });
  });

  it("round-trips aggregate and per-scope verdict basis progress", () => {
    const evaluatedAt = "2026-07-12T00:00:00.000Z";
    const scopes = [
      { scopeKey: "/fixture/cache/high", ackedSeq: 10, lastPushedSeq: 10 },
      { scopeKey: "/fixture/cache/low", ackedSeq: 2, lastPushedSeq: 3 }
    ];

    recordSyncVerdict({
      path,
      observation: {
        ...observation("crit"),
        basis: { ackedSeq: 10, lastPushedSeq: 10, evaluatedAt, scopes }
      }
    });

    expect(readSyncVerdictSnapshot(path)?.basis).toEqual({
      ackedSeq: 10,
      lastPushedSeq: 10,
      evaluatedAt,
      scopes
    });
  });

  it.each([
    ["negative aggregate sequence", { ackedSeq: -1, lastPushedSeq: 0, evaluatedAt: "2026-07-12T00:00:00.000Z", scopes: [] }],
    ["non-ISO evaluation time", { ackedSeq: 0, lastPushedSeq: 0, evaluatedAt: "invalid", scopes: [] }],
    ["negative per-scope sequence", {
      ackedSeq: 0,
      lastPushedSeq: 0,
      evaluatedAt: "2026-07-12T00:00:00.000Z",
      scopes: [{ scopeKey: "/fixture/cache", ackedSeq: 0, lastPushedSeq: -1 }]
    }]
  ])("preserves verdict evidence but drops an invalid basis: %s", (_label, basis) => {
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1,
      verdict: "crit",
      reasons: ["persisted critical evidence"],
      outboxDepth: 9,
      dlqCount: 4,
      evaluatedAt: "2026-07-12T00:00:00.000Z",
      basis
    }));

    const snapshot = readSyncVerdictSnapshot(path);
    expect(snapshot).toMatchObject({
      verdict: "crit",
      reasons: ["persisted critical evidence"],
      outboxDepth: 9,
      dlqCount: 4
    });
    expect(snapshot).not.toHaveProperty("basis");
  });
  describe("a lost or torn snapshot (declared loss: notification history only)", () => {
    it.each([
      ["an empty file", ""],
      ["a truncated document", '{"schemaVersion":1,"verdict":"cr']
    ])("reads as no previous verdict, so a standing crit is announced once more: %s", (_label, torn) => {
      expect(recordSyncVerdict({ path, observation: observation("crit") }).notification).toBe("crit");
      vi.advanceTimersByTime(60_000);
      // Within the reminder bound a readable snapshot stays quiet.
      expect(recordSyncVerdict({ path, observation: observation("crit") }).notification).toBeUndefined();

      writeFileSync(path, torn);
      expect(readSyncVerdictSnapshot(path)).toBeUndefined();

      vi.advanceTimersByTime(60_000);
      const again = recordSyncVerdict({ path, observation: observation("crit") });
      expect(again.notification).toBe("crit");
      // The next cycle rewrites a whole snapshot and the reminder bound applies again from here.
      expect(readSyncVerdictSnapshot(path)).toMatchObject({
        verdict: "crit",
        outboxDepth: 1_035,
        lastNotificationKind: "crit",
        lastCritNotificationAt: "2026-07-12T00:02:00.000Z"
      });
      vi.advanceTimersByTime(60_000);
      expect(recordSyncVerdict({ path, observation: observation("crit") }).notification).toBeUndefined();
    });

    it("sends no recovery line for a crit whose snapshot was lost, and records the current verdict", () => {
      expect(recordSyncVerdict({ path, observation: observation("crit") }).notification).toBe("crit");
      rmSync(path);

      const recovered = recordSyncVerdict({ path, observation: observation("ok") });
      expect(recovered.notification).toBeUndefined();
      const snapshot = readSyncVerdictSnapshot(path);
      expect(snapshot).toMatchObject({ verdict: "ok", outboxDepth: 0, dlqCount: 0 });
      expect(snapshot).not.toHaveProperty("lastCritNotificationAt");
    });

    it("stages under a name no other writer of this process id can share", () => {
      const pidOnlyStaging = `${path}.${process.pid}.tmp`;
      writeFileSync(pidOnlyStaging, "another writer's staging bytes");

      recordSyncVerdict({ path, observation: observation("warn") });

      expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another writer's staging bytes");
      expect(readSyncVerdictSnapshot(path)?.verdict).toBe("warn");
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([`status.json.${process.pid}.tmp`]);
    });
  });
});
