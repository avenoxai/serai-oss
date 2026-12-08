import { describe, expect, it, vi } from "vitest";

import { createDemoDataset, createHarnessProfile, findHarnessProfile, InMemoryHubStore } from "@serai/core";
import { handleHarnessProfileModeCommand } from "../src/handlers/harness-profile-mode.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const PROJECT_ROOT = "/fixture/repo-b";

describe("handleHarnessProfileModeCommand", () => {
  it("writes skills mode to every enabled exact-scope profile without mutating inherited globals", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const global = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS }));
    const codex = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    const claude = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "claude-code" }));

    const invalidateSessionStartMirror = vi.fn(() => true);
    const result = handleHarnessProfileModeCommand({
      command: "skills-mode",
      argv: ["skills-mode", "hub-owned"],
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      projectRoot: PROJECT_ROOT,
      actorId: "agent_codex",
      invalidateSessionStartMirror
    }) as { profiles: Array<{ profileId: string }>; rules: { skillsMode?: string }; receiptId: string; resourceVersionIds: string[]; mirrorInvalidated: boolean };

    expect(result.rules.skillsMode).toBe("hub-owned");
    expect(result.profiles.map((profile) => profile.profileId).sort()).toEqual([claude.id, codex.id].sort());
    expect(result.receiptId).toBeTruthy();
    expect(result.resourceVersionIds).toHaveLength(2);
    expect(result.mirrorInvalidated).toBe(true);
    expect(invalidateSessionStartMirror).toHaveBeenCalledOnce();
    expect(invalidateSessionStartMirror).toHaveBeenCalledWith(WS, PROJECT_ROOT);
    expect(store.snapshot().receipts.at(-1)?.toolName).toBe("hub_skills_mode");
    expect(store.snapshot().resourceVersions.filter((version) => result.resourceVersionIds.includes(version.id))).toHaveLength(2);
    expect(store.snapshot().harnessProfiles.find((profile) => profile.id === global.id)?.rules.skillsMode).toBeUndefined();
    expect(findHarnessProfile(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      eventName: "UserPromptSubmit"
    })?.rules.skillsMode).toBe("hub-owned");
    expect(findHarnessProfile(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude_code",
      surface: "claude-code",
      eventName: "UserPromptSubmit"
    })?.rules.skillsMode).toBe("hub-owned");
  });

  it("rejects viewer mutations before writing profiles, receipts, or resource versions", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = {
      profiles: structuredClone(store.snapshot().harnessProfiles),
      receipts: store.snapshot().receipts.length,
      versions: store.snapshot().resourceVersions.length
    };

    const invalidateSessionStartMirror = vi.fn(() => true);
    expect(() => handleHarnessProfileModeCommand({
      command: "external-mcp-posture",
      argv: ["external-mcp-posture", "deny-rewrite"],
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      projectRoot: PROJECT_ROOT,
      actorId: "agent_readonly",
      invalidateSessionStartMirror
    })).toThrow(/owner or admin/);
    expect(store.snapshot().harnessProfiles).toEqual(before.profiles);
    expect(store.snapshot().receipts).toHaveLength(before.receipts);
    expect(store.snapshot().resourceVersions).toHaveLength(before.versions);
    expect(invalidateSessionStartMirror).not.toHaveBeenCalled();
  });

  it("keeps an accepted profile mutation while reporting best-effort mirror cleanup failure", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = handleHarnessProfileModeCommand({
      command: "external-mcp-posture",
      argv: ["external-mcp-posture", "deny-rewrite"],
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      projectRoot: PROJECT_ROOT,
      actorId: "agent_codex",
      invalidateSessionStartMirror: () => {
        throw new Error("fixture cache is locked");
      }
    }) as { mirrorInvalidated: boolean; rules: { externalMcpPosture?: string } };

    expect(result.rules.externalMcpPosture).toBe("deny-rewrite");
    expect(result.mirrorInvalidated).toBe(false);
    expect(store.snapshot().receipts.at(-1)?.toolName).toBe("hub_external_mcp_posture");
  });
});

describe("handleHarnessProfileModeCommand testing-stage", () => {
  function seededStore() {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const codex = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    const claude = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "claude-code" }));
    return { store, codex, claude };
  }

  function run(
    store: InMemoryHubStore,
    argv: string[],
    flags?: Record<string, unknown>,
    actorId = "agent_codex",
    invalidateSessionStartMirror: (workspaceId: string, projectRoot: string) => boolean = () => false
  ) {
    return handleHarnessProfileModeCommand({
      command: "testing-stage",
      argv,
      flags,
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      projectRoot: PROJECT_ROOT,
      actorId,
      invalidateSessionStartMirror
    }) as {
      testingStage: { enabled: boolean; label?: string; minNotesPerSession: number; nudgeEveryNToolCalls: number };
      profiles?: Array<{ profileId: string }>;
      receiptId?: string;
      resourceVersionIds?: string[];
    };
  }

  it("turns the stage on across every exact-scope profile, with a receipt and versions", () => {
    const { store, codex, claude } = seededStore();
    const result = run(store, ["testing-stage", "on"]);

    expect(result.testingStage.enabled).toBe(true);
    expect(result.profiles?.map((profile) => profile.profileId).sort()).toEqual([claude.id, codex.id].sort());
    expect(result.receiptId).toBeTruthy();
    expect(result.resourceVersionIds).toHaveLength(2);
    expect(store.snapshot().receipts.at(-1)?.toolName).toBe("hub_testing_stage");
    for (const profile of store.snapshot().harnessProfiles) {
      expect(profile.rules.testingStage?.enabled).toBe(true);
    }
  });

  it("turns the stage back off", () => {
    const { store } = seededStore();
    run(store, ["testing-stage", "on"]);
    const off = run(store, ["testing-stage", "off"]);
    expect(off.testingStage.enabled).toBe(false);
    for (const profile of store.snapshot().harnessProfiles) {
      expect(profile.rules.testingStage?.enabled).toBe(false);
    }
  });

  it("persists the label and tuning flags", () => {
    const { store } = seededStore();
    const result = run(store, ["testing-stage", "on"], { label: "hub v1", minNotes: "3", nudgeEvery: "8" });
    expect(result.testingStage).toMatchObject({
      enabled: true,
      label: "hub v1",
      minNotesPerSession: 3,
      nudgeEveryNToolCalls: 8
    });
  });

  it.each([
    [{ minNotes: "11" }, /--minNotes must be a number between 0 and 10/],
    [{ minNotes: "-1" }, /--minNotes must be a number between 0 and 10/],
    [{ minNotes: "abc" }, /--minNotes must be a number between 0 and 10/],
    [{ nudgeEvery: "0" }, /--nudgeEvery must be a number between 1 and 100/],
    [{ nudgeEvery: "101" }, /--nudgeEvery must be a number between 1 and 100/]
  ])("rejects out-of-range tuning %o", (flags, message) => {
    const { store } = seededStore();
    expect(() => run(store, ["testing-stage", "on"], flags)).toThrow(message);
    expect(store.snapshot().harnessProfiles.every((profile) => profile.rules.testingStage === undefined)).toBe(true);
  });

  it("rejects an unrecognized positional rather than guessing an intent", () => {
    const { store } = seededStore();
    expect(() => run(store, ["testing-stage", "maybe"])).toThrow(/requires on, off, or status/);
  });

  it.each([undefined, "status"])("reads the posture with positional %s and never mutates", (positional) => {
    const { store } = seededStore();
    const before = structuredClone(store.snapshot().harnessProfiles);
    const receipts = store.snapshot().receipts.length;
    const argv = positional ? ["testing-stage", positional] : ["testing-stage"];

    const invalidateSessionStartMirror = vi.fn(() => true);
    const result = run(store, argv, undefined, "agent_codex", invalidateSessionStartMirror);
    expect(result.testingStage.enabled).toBe(false);
    expect(result.receiptId).toBeUndefined();
    expect(store.snapshot().harnessProfiles).toEqual(before);
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect(invalidateSessionStartMirror).not.toHaveBeenCalled();
  });

  it("lets a viewer READ the posture — checking the stage is not a governance action", () => {
    const { store } = seededStore();
    expect(run(store, ["testing-stage", "status"], undefined, "agent_readonly").testingStage.enabled).toBe(false);
  });

  it("rejects a viewer FLIPPING the stage, before any write lands", () => {
    const { store } = seededStore();
    const before = structuredClone(store.snapshot().harnessProfiles);
    expect(() => run(store, ["testing-stage", "on"], undefined, "agent_readonly")).toThrow(/owner or admin/);
    expect(store.snapshot().harnessProfiles).toEqual(before);
  });

  it("reports the live posture after a flip", () => {
    const { store } = seededStore();
    run(store, ["testing-stage", "on"], { label: "hub v1" });
    expect(run(store, ["testing-stage", "status"]).testingStage).toMatchObject({
      enabled: true,
      label: "hub v1",
      source: "profile"
    });
  });
});
