import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  createDemoDataset,
  createHarnessProfile,
  findHarnessProfile,
  InMemoryHubStore,
  sha256,
  JsonlHubStore,
  SqliteHubStore,
  type HubDataset,
  type HubStore
} from "@serai/core";
import { handleCoachCommand } from "../src/handlers/coach.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";

describe("handleCoachCommand", () => {
  it("toggles every project-scoped surface profile without mutating the global profile", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const global = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS }));
    const project = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    const projectClaude = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "claude-code" }));

    handleCoachCommand({
      command: "coach:off",
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    });

    const profiles = store.snapshot().harnessProfiles;
    expect(profiles.find((profile) => profile.id === project.id)?.rules.coach?.enabled).toBe(false);
    expect(profiles.find((profile) => profile.id === projectClaude.id)?.rules.coach?.enabled).toBe(false);
    expect(profiles.find((profile) => profile.id === global.id)?.rules.coach?.enabled).toBe(true);
    expect(findHarnessProfile(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "claude-code",
      eventName: "UserPromptSubmit"
    })?.rules.coach?.enabled).toBe(false);
  });

  it("records a receipt and a harness-profile resource version for each coach toggle", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const project = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    const receiptsBefore = store.snapshot().receipts.length;
    const versionsBefore = store.snapshot().resourceVersions.length;

    handleCoachCommand({
      command: "coach:off",
      flags: {},
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    });

    const dataset = store.snapshot();
    const receipt = dataset.receipts[dataset.receipts.length - 1]!;
    expect(dataset.receipts).toHaveLength(receiptsBefore + 1);
    expect(receipt.toolName).toBe("hub_coach_off");
    expect(receipt.inputHash).toBe(sha256({ command: "coach-off", rules: { coach: { enabled: false } }, profileIds: [project.id] }));
    const version = dataset.resourceVersions[dataset.resourceVersions.length - 1]!;
    expect(dataset.resourceVersions).toHaveLength(versionsBefore + 1);
    expect(version).toMatchObject({ resourceKind: "harness-profile", resourceId: project.id, operation: "update" });
    expect(version.sourceReceiptIds).toEqual([receipt.id]);
  });

  it("adopts a disabled workspace row (Jev consent) instead of inserting a second global all-surface row", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const consent = { version: "jev-consent.v1" as const, workspaceId: WS, enabled: true, receiptId: "10000000-0000-4000-8000-000000000004", actorId: "agent_codex", changedAt: "2026-09-21T00:00:00.000Z" };
    const dormant = store.appendHarnessProfile({ ...createHarnessProfile({ workspaceId: WS }), enabled: false, rules: { ...createHarnessProfile({ workspaceId: WS }).rules, jev: consent } });

    const result = handleCoachCommand({
      command: "coach:on",
      flags: {},
      runtimeStore: store,
      workspaceId: WS,
      projectId: "",
      actorId: "agent_codex"
    }) as { profileIds: string[] };

    const globalAll = store.snapshot().harnessProfiles.filter((profile) => profile.workspaceId === WS && profile.scope === "global" && profile.surface === "all");
    expect(result.profileIds).toEqual([dormant.id]);
    expect(globalAll).toHaveLength(1);
    expect(globalAll[0]?.enabled).toBe(true);
    expect(globalAll[0]?.rules.coach?.enabled).toBe(true);
    expect(globalAll[0]?.rules.jev).toEqual(consent);
    expect(store.snapshot().resourceVersions.at(-1)).toMatchObject({
      resourceId: dormant.id, operation: "update"
    });
  });

  it("records create for a new profile rather than an adopted row", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    handleCoachCommand({ command: "coach:on", flags: {}, runtimeStore: store,
      workspaceId: WS, projectId: PROJECT, actorId: "agent_codex" });
    expect(store.snapshot().resourceVersions.at(-1)).toMatchObject({
      resourceId: store.snapshot().harnessProfiles[0]!.id, operation: "create"
    });
  });

  it("toggles every in-scope project surface profile", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const codex = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    const claude = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "claude-code" }));
    const global = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, surface: "codex" }));

    const result = handleCoachCommand({
      command: "coach:off",
      flags: {},
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    }) as { profileIds: string[] };

    const profiles = store.snapshot().harnessProfiles;
    expect(result.profileIds.sort()).toEqual([claude.id, codex.id].sort());
    expect(profiles.find((profile) => profile.id === codex.id)?.rules.coach?.enabled).toBe(false);
    expect(profiles.find((profile) => profile.id === claude.id)?.rules.coach?.enabled).toBe(false);
    expect(profiles.find((profile) => profile.id === global.id)?.rules.coach?.enabled).toBe(true);
  });

  it("creates a project-scoped all-surface profile instead of mutating global when no project profile exists", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const global = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS }));

    const result = handleCoachCommand({
      command: "coach:off",
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    }) as { profileId: string; scope: string; projectId?: string; coach: { enabled: boolean } };

    const profiles = store.snapshot().harnessProfiles;
    expect(result).toMatchObject({ scope: "project", projectId: PROJECT, coach: { enabled: false } });
    expect(result.profileId).not.toBe(global.id);
    expect(profiles.find((profile) => profile.id === global.id)?.rules.coach?.enabled).toBe(true);
    expect(profiles.find((profile) => profile.id === result.profileId)?.surface).toBe("all");
    expect(findHarnessProfile(store.snapshot(), {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "claude-code",
      eventName: "UserPromptSubmit"
    })?.rules.coach?.enabled).toBe(false);
  });

  it("leaves other surfaces untouched when targetSurface is explicit", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    const projectCodex = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    const projectClaude = store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "claude-code" }));

    handleCoachCommand({
      command: "coach:off",
      flags: { targetSurface: "codex" },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    });

    const profiles = store.snapshot().harnessProfiles;
    expect(profiles.find((profile) => profile.id === projectCodex.id)?.rules.coach?.enabled).toBe(false);
    expect(profiles.find((profile) => profile.id === projectClaude.id)?.rules.coach?.enabled).toBe(true);
  });

  it("returns lean capability card reads", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const list = handleCoachCommand({
      command: "coach:cards",
      flags: {},
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    }) as { cards: Array<{ slug: string; agentDo?: unknown }> };
    expect(list.cards.length).toBeGreaterThan(0);
    expect(list.cards[0]).not.toHaveProperty("agentDo");

    const detail = handleCoachCommand({
      command: "coach:card",
      flags: {},
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      argv: ["coach", "card", list.cards[0]!.slug]
    }) as { card: { slug: string; agentDo?: unknown } };
    expect(detail.card.slug).toBe(list.cards[0]!.slug);
    expect(detail.card).not.toHaveProperty("agentDo");
  });

  it("surfaces adoption projection with every in-scope coach profile", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" }));
    store.appendHarnessProfile(createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "claude-code" }));
    store.snapshot().hookEvents.push({
      id: "hook_offer",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_offer",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "coach",
      createdAt: "2026-07-01T00:00:00.000Z",
      metadata: { capabilityCardOffers: [{ slug: "checkpoints-versions", signalClass: "capability-unused", basis: "test" }] }
    });

    const result = handleCoachCommand({
      command: "coach:adoption",
      flags: {},
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    }) as { adoption: { rows: Array<{ slug: string }> }; profiles: Array<{ profileId: string }> };

    expect(result.profiles).toHaveLength(2);
    expect(result.adoption.rows.some((row) => row.slug === "checkpoints-versions")).toBe(true);
  });
});

// PRLAND-0923-JEV / DO-3630: `coach on|off` writes the whole workspace row. A process that read the
// row before the owner revoked Jev consent must not write the old "on" decision back with it.
describe("handleCoachCommand against a peer's newer Jev decision", () => {
  const consent = (enabled: boolean, receiptId: string) => ({
    version: "jev-consent.v1" as const,
    workspaceId: WS,
    enabled,
    receiptId,
    actorId: "agent_codex",
    changedAt: "2026-09-21T00:00:00.000Z"
  });
  const backends = [
    ["JsonlHubStore", (dir: string) => (seed: HubDataset) => ({ store: new JsonlHubStore(structuredClone(seed), join(dir, "events.jsonl")) as HubStore, close: () => {} })],
    ["SqliteHubStore", (dir: string) => (seed: HubDataset) => {
      const store = new SqliteHubStore(structuredClone(seed), join(dir, "hub.sqlite"));
      return { store: store as HubStore, close: () => store.close() };
    }]
  ] as const;

  it.each(backends)("%s: a stale coach:off keeps the revoked consent and applies its own change", (_name, factory) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-coach-stale-jev-"));
    const opened: Array<{ close(): void }> = [];
    const open = (seed: HubDataset) => {
      const handle = factory(dir)(seed);
      opened.push(handle);
      return handle.store;
    };
    try {
      const seed = createDemoDataset();
      seed.harnessProfiles = [];
      const owner = open(seed);
      const row = owner.appendHarnessProfile({
        ...createHarnessProfile({ workspaceId: WS }),
        rules: { ...createHarnessProfile({ workspaceId: WS }).rules, jev: consent(true, "10000000-0000-4000-8000-000000000011") }
      });
      const stale = open(seed);
      expect(stale.snapshot().harnessProfiles.find((profile) => profile.id === row.id)?.rules.jev?.enabled).toBe(true);
      owner.appendHarnessProfile({ ...row, rules: { ...row.rules, jev: consent(false, "10000000-0000-4000-8000-000000000012") } });

      handleCoachCommand({ command: "coach:off", flags: {}, runtimeStore: stale, workspaceId: WS, projectId: "", actorId: "agent_codex" });

      const stored = open(seed).snapshot().harnessProfiles.find((profile) => profile.id === row.id);
      expect(stored?.rules.jev).toEqual(consent(false, "10000000-0000-4000-8000-000000000012"));
      expect(stored?.rules.coach?.enabled).toBe(false);
    } finally {
      for (const handle of opened) handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
describe("handleCoachCommand --targetSurface membership", () => {
  const toggle = (store: InMemoryHubStore, targetSurface: string) =>
    handleCoachCommand({
      command: "coach:off",
      flags: { targetSurface },
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex"
    });

  it("refuses an unknown --targetSurface instead of inserting a profile row for it", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    expect(() => toggle(store, "codx")).toThrow(/Unknown surface "codx"\. Expected one of: mcp, cli/);
    expect(store.snapshot().harnessProfiles).toHaveLength(0);
  });

  it("still accepts a real surface and the all-surface row", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().harnessProfiles = [];
    expect(() => toggle(store, "codex")).not.toThrow();
    expect(() => toggle(store, "all")).not.toThrow();
  });
});
