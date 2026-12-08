import { createReceipt, type HookEventRecord } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildDoctorNotices } from "../src/doctor-notices.js";

const stopEvent = (overrides: Partial<HookEventRecord> = {}): HookEventRecord => ({
  id: "hook_1",
  workspaceId: "ws_1",
  projectId: "proj_1",
  scope: "project",
  actorId: "actor_1",
  surface: "claude-code",
  sessionId: "session_1",
  eventName: "Stop",
  decision: "allow",
  reason: "fixture",
  createdAt: "2026-10-07T00:00:00.000Z",
  metadata: { harnessConfigWriteNotice: "safe generated notice" },
  ...overrides
});

const read = (overrides: Partial<Parameters<typeof buildDoctorNotices>[0]> = {}) => buildDoctorNotices({
  env: {},
  cacheDir: "/repo/.serai/cache",
  hookEvents: [],
  workspaceId: "ws_1",
  projectId: "proj_1",
  actorId: "actor_1",
  surfaces: ["claude-code"],
  nowMs: Date.parse("2026-10-08T00:00:00.000Z"),
  ...overrides
});

describe("buildDoctorNotices", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-07T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  const bypassReceipt = () => createReceipt({
    workspaceId: "ws_1", projectId: "proj_1", actorId: "actor_1", sessionId: "session_1",
    toolName: "fixture.native_tool", riskLevel: "read", status: "blocked", input: {},
    metadata: { hook: { surface: "claude-code", eventName: "PreToolUse" }, harness: { permissionMode: "bypassPermissions", cwd: "/private/fixture" } }
  });

  it("reports Claude Code bypassPermissions from scoped hook receipts without echoing metadata", () => {
    const notices = read({ receipts: [bypassReceipt()] });
    expect(notices).toEqual([expect.objectContaining({ code: "claude_native_asks_bypassed" })]);
    expect(notices[0]!.detail).toContain("bypassPermissions");
    expect(JSON.stringify(notices)).not.toContain("/private/fixture");
  });

  it.each(["workspace", "project", "actor", "surface", "old", "future", "not-hook", "normal-mode"])(
    "ignores %s evidence for the native-ask bypass notice", (kind) => {
      const receipt = bypassReceipt();
      if (kind === "workspace") receipt.workspaceId = "other";
      if (kind === "project") receipt.projectId = "other";
      if (kind === "actor") receipt.actorId = "other";
      if (kind === "surface") receipt.metadata!.hook = { surface: "codex", eventName: "PreToolUse" };
      if (kind === "old") receipt.startedAt = "2026-09-30T00:00:00.000Z";
      if (kind === "future") receipt.startedAt = "2026-10-09T00:00:00.000Z";
      if (kind === "not-hook") delete receipt.metadata!.hook;
      if (kind === "normal-mode") receipt.metadata!.harness = { permissionMode: "default" };
      expect(read({ receipts: [receipt] })).toEqual([]);
    }
  );

  it("reports an explicit mirror mode only when no cache directory resolves", () => {
    expect(read({ env: { SERAI_STORE_MODE: "mirror" }, cacheDir: undefined })).toEqual([
      expect.objectContaining({ code: "mirror_cache_unresolved" })
    ]);
    expect(read({ env: { SERAI_STORE_MODE: "mirror" } })).toEqual([]);
    expect(read({ env: {}, cacheDir: undefined })).toEqual([]);
    expect(read({ env: { SERAI_STORE_MODE: "network" }, cacheDir: undefined })).toEqual([]);
  });

  it("reports a scoped Claude Code Stop flag without replaying its stored text", () => {
    const malicious = "caller text /secret/path";
    const notices = read({ hookEvents: [stopEvent({ metadata: { harnessConfigWriteNotice: malicious } })] });
    expect(notices).toEqual([expect.objectContaining({ code: "harness_config_write" })]);
    expect(JSON.stringify(notices)).not.toContain(malicious);
  });

  it.each([
    ["empty", stopEvent({ metadata: { harnessConfigWriteNotice: "" } })],
    ["malformed", stopEvent({ metadata: { harnessConfigWriteNotice: 7 } })],
    ["wrong workspace", stopEvent({ workspaceId: "ws_2" })],
    ["wrong project", stopEvent({ projectId: "proj_2" })],
    ["wrong actor", stopEvent({ actorId: "actor_2" })],
    ["wrong surface", stopEvent({ surface: "codex" })],
    ["non-Stop", stopEvent({ eventName: "PostToolUse" })],
    ["older than the 7-day window", stopEvent({ createdAt: "2026-09-30T23:59:59.999Z" })],
    ["future-dated", stopEvent({ createdAt: "2026-10-08T00:00:00.001Z" })],
    ["malformed timestamp", stopEvent({ createdAt: "not-a-date" })]
  ])("ignores %s harness notice evidence", (_label, event) => {
    expect(read({ hookEvents: [event] })).toEqual([]);
  });

  it("counts a Stop event exactly at the 7-day boundary", () => {
    expect(read({ hookEvents: [stopEvent({ createdAt: "2026-10-01T00:00:00.000Z" })] })).toEqual([
      expect.objectContaining({ code: "harness_config_write" })
    ]);
  });

  it("names neither store path nor cache path in the mirror notice", () => {
    const [notice] = read({ env: { SERAI_STORE_MODE: "mirror", SERAI_STORE_PATH: "/private/store.sqlite" }, cacheDir: undefined });
    expect(notice?.detail).toMatch(/^SERAI_STORE_MODE=mirror is set, but no project cache directory resolves here/);
    expect(JSON.stringify(notice)).not.toContain("/private/store.sqlite");
  });

  it("fails closed when no authenticated actor is available and admits global events in the same workspace", () => {
    expect(read({ actorId: undefined, hookEvents: [stopEvent()] })).toEqual([]);
    expect(read({ hookEvents: [stopEvent({ scope: "global", projectId: undefined })] })).toEqual([
      expect.objectContaining({ code: "harness_config_write" })
    ]);
  });
});
