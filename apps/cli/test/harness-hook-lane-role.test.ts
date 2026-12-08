import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, createHarnessProfile, createReceipt, InMemoryHubStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { lifecycleLaneRole, resolveHarnessHookOutput } from "../src/harness-hook-core.js";

describe("lifecycle hook lane-role context", () => {
  it.each([
    ["Stop", "hook-stop"],
    ["UserPromptSubmit", "hook-prompt"],
    ["SessionEnd", "hook-session-end"]
  ])("resolves the sessionless executor role for %s", (_eventName, _command) => {
    const payload = parseHarnessHookPayload("{}");

    expect(lifecycleLaneRole(payload, { SERAI_LANE_ROLE: "executor" })).toBe("executor");
  });

  it("keeps the same actor outside a lane when neither context supplies a role", () => {
    expect(lifecycleLaneRole(parseHarnessHookPayload("{}"), {})).toBeUndefined();
  });

  it("prefers an explicit payload role over the host fallback and accepts native key shapes", () => {
    expect(lifecycleLaneRole(
      parseHarnessHookPayload(JSON.stringify({ lane_role: "qa" })),
      { SERAI_LANE_ROLE: "executor" }
    )).toBe("qa");
    expect(parseHarnessHookPayload(JSON.stringify({ laneRole: "code-reviewer" })).laneRole)
      .toBe("code-reviewer");
  });

  it("treats blank roles as absent rather than authority", () => {
    expect(lifecycleLaneRole({ laneRole: "   " }, { SERAI_LANE_ROLE: "  " })).toBeUndefined();
  });
});

describe("in-process lifecycle lane-role contract", () => {
  let homeDir: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-03T10:00:00.000Z"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-lifecycle-role-"));
    vi.stubEnv("SERAI_LANE_ROLE", "");
    vi.stubEnv("SERAI_FLEET_MANIFEST", "");
    vi.stubEnv("SERAI_CODEX_SESSION_END_TRUSTED", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(homeDir, { recursive: true, force: true });
  });

  async function fire(command: string, role: string | undefined, sessionId?: string, hostRole?: string) {
    const surface = command === "hook-stop" ? "claude-code" : "codex";
    const dataset = createDemoDataset();
    dataset.skillForgeClusters = [];
    dataset.checkpoints = [];
    dataset.coachSuppressions = [];
    dataset.worklogEntries = [];
    dataset.workflowTasks = [];
    dataset.runs = [];
    dataset.handoffs = [];
    dataset.harnessProfiles = [createHarnessProfile({
      workspaceId: "ws_demo", projectId: "proj_serai", surface,
      skillEveryNToolCalls: 8 // skillReviewMode defaults to "passive"
    })];
    dataset.receipts = Array.from({ length: 8 }, (_, index) => createReceipt({
      id: `receipt_lane_role_${index}`, workspaceId: "ws_demo", projectId: "proj_serai",
      actorId: "agent_codex", sessionId, toolName: "hub_invoke_tool", riskLevel: "write",
      status: "executed", input: { index }, completedAt: new Date().toISOString()
    }));
    const store = new InMemoryHubStore(dataset);
    vi.stubEnv("SERAI_LANE_ROLE", hostRole ?? "");
    const out = await resolveHarnessHookOutput(store, {
      command, surface,
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
      payload: parseHarnessHookPayload(JSON.stringify({ lane_role: role, session_id: sessionId, prompt: "status" })),
      flags: { homeDir, projectRoot: homeDir, harness: true }
    });
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBeUndefined();
    return { out, snapshot: store.snapshot(), event: store.snapshot().hookEvents.at(-1) };
  }

  it.each(["executor", "code-reviewer", "qa"])(
    "suppresses sessionless prompt Worklog for %s while preserving ordinary owner output", async (role) => {
      const ordinary = await fire("hook-prompt", undefined);
      const lane = await fire("hook-prompt", role);
      expect(ordinary.out.stdout).toContain("Worklog");
      expect(ordinary.event?.metadata?.capabilityCardOffers).toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: "worklog" })
      ]));
      expect(lane.out.stdout).not.toContain("Worklog");
      expect(lane.event?.metadata?.capabilityCardOffers ?? []).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: "worklog" })
      ]));
      expect(lane.event).toMatchObject({ actorId: "agent_codex", eventName: "UserPromptSubmit" });
      expect(lane.event?.sessionId).toBeUndefined();
      expect(lane.snapshot.receipts.some((receipt) => receipt.id === lane.event?.receiptId)).toBe(true);
    }
  );

  it("uses host fallback for prompts and explicit blank payload falls back too", async () => {
    expect((await fire("hook-prompt", undefined, undefined, "executor")).out.stdout).not.toContain("Worklog");
    expect((await fire("hook-prompt", "   ", undefined, "executor")).out.stdout).not.toContain("Worklog");
    expect((await fire("hook-prompt", "   ")).out.stdout).toContain("Worklog");
  });

  it.each(["hook-stop", "hook-session-end"])(
    "%s suppresses lane Worklog offers with a real session and retains Skill Forge bookkeeping", async (command) => {
      const ordinary = await fire(command, undefined, "session_role_control");
      const lane = await fire(command, "executor", "session_role_lane");
      expect(ordinary.event?.metadata?.capabilityCardOffers).toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: "worklog" })
      ]));
      expect(lane.event?.metadata?.capabilityCardOffers ?? []).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ slug: "worklog" })
      ]));
      expect(lane.event?.metadata?.skillForgeCloseout).toMatchObject({ receiptId: lane.event?.receiptId });
      expect(lane.snapshot.receipts.some((receipt) => receipt.id === lane.event?.receiptId)).toBe(true);
      if (command === "hook-session-end") {
        expect(lane.event?.metadata?.lifecycleKind).toBe("session.closeout");
        expect(lane.out.stdout).toBe("");
      } else {
        // Claude Stop emits closeout reminders only; Coach offers stay in its audit metadata.
        expect(ordinary.out.stdout).toBe("");
        expect(lane.out.stdout).toBe("");
      }
    }
  );

  it.each([undefined, "executor"])("records sessionless Stop closeout without manufacturing a session (%s)", async (role) => {
    const { event, snapshot, out } = await fire("hook-stop", role);
    expect(event?.sessionId).toBeUndefined();
    expect(event?.metadata?.skillForgeCloseout).toMatchObject({ receiptId: event?.receiptId });
    expect(snapshot.receipts.some((receipt) => receipt.id === event?.receiptId)).toBe(true);
    expect(out.stdout).not.toContain("Worklog");
  });

  it.each([undefined, "executor"])("keeps sessionless SessionEnd fail-open without fabricated closeout (%s)", async (role) => {
    // SessionEnd needs a native Codex session id; lane context must not supply identity.
    const surface = "codex";
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptCount = store.snapshot().receipts.length;
    const eventCount = store.snapshot().hookEvents.length;
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-session-end", surface,
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: true },
      payload: parseHarnessHookPayload(JSON.stringify({ laneRole: role })),
      flags: { homeDir, projectRoot: homeDir, harness: true }
    });
    expect(out).toMatchObject({ stdout: "", exitCode: 0, stderr: expect.stringContaining("ignored malformed Codex SessionEnd") });
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    expect(store.snapshot().hookEvents).toHaveLength(eventCount);
  });
});
