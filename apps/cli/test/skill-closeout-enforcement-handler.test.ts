import { describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleSkillCloseoutEnforcementCommand } from "../src/handlers/skill-closeout-enforcement.js";

const WS = "ws_demo";

const requireActorForCommand = (actorId: string, command: string): string => {
  if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
  return actorId;
};

function run(argv: string[], actorId: string | undefined = "agent_codex", store = new InMemoryHubStore(createDemoDataset())) {
  return {
    store,
    result: handleSkillCloseoutEnforcementCommand({
      command: "skill-closeout-enforcement",
      argv,
      runtimeStore: store,
      workspaceId: WS,
      actorId,
      requireActorForCommand
    })
  };
}

describe("handleSkillCloseoutEnforcementCommand", () => {
  it("writes settings.skillForge.closeoutEnforcement and receipts the flip", () => {
    const { store, result } = run(["skill-closeout-enforcement", "block_once"]);
    const typed = result as { closeoutEnforcement: string; previousMode: string; receiptId: string; workspaceId: string };

    expect(typed).toMatchObject({ closeoutEnforcement: "block_once", previousMode: "remind", workspaceId: WS });
    const workspace = store.snapshot().workspaces.find((item) => item.id === WS);
    expect((workspace?.settings?.skillForge as Record<string, unknown>)?.closeoutEnforcement).toBe("block_once");
    expect(
      store.snapshot().receipts.some(
        (item) => item.id === typed.receiptId && item.toolName === "hub_update_workspace_skill_closeout_enforcement"
      )
    ).toBe(true);
  });

  it.each(["off", "remind", "block_once"])("accepts the valid mode %s", (mode) => {
    const { result } = run(["skill-closeout-enforcement", mode]);
    expect((result as { closeoutEnforcement: string }).closeoutEnforcement).toBe(mode);
  });

  it("reports the prior mode across flips", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    run(["skill-closeout-enforcement", "off"], "agent_codex", store);
    const { result } = run(["skill-closeout-enforcement", "block_once"], "agent_codex", store);
    expect(result as { previousMode: string }).toMatchObject({ previousMode: "off", closeoutEnforcement: "block_once" });
  });

  it("preserves a previously-set autonomyMode sibling under skillForge", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const workspace = store.snapshot().workspaces.find((item) => item.id === WS);
    if (!workspace) throw new Error("demo dataset missing ws_demo");
    store.appendWorkspace({
      ...workspace,
      settings: { ...(workspace.settings ?? {}), skillForge: { autonomyMode: "auto_bounded" } }
    });
    run(["skill-closeout-enforcement", "block_once"], "agent_codex", store);
    const persisted = store.snapshot().workspaces.find((item) => item.id === WS);
    expect(persisted?.settings?.skillForge).toMatchObject({
      autonomyMode: "auto_bounded",
      closeoutEnforcement: "block_once"
    });
  });

  it("throws when no mode positional is supplied", () => {
    expect(() => run(["skill-closeout-enforcement"])).toThrow(/requires a mode/);
  });

  it("throws on an invalid mode and writes no receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => run(["skill-closeout-enforcement", "hard_block"], "agent_codex", store)).toThrow(/Invalid skill closeout enforcement mode/);
    expect(store.snapshot().receipts.some((item) => item.toolName === "hub_update_workspace_skill_closeout_enforcement")).toBe(false);
  });

  it("requires an actor for the governed write", () => {
    // Call directly so an explicit `undefined` actorId is not swallowed by a default parameter.
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      handleSkillCloseoutEnforcementCommand({
        command: "skill-closeout-enforcement",
        argv: ["skill-closeout-enforcement", "block_once"],
        runtimeStore: store,
        workspaceId: WS,
        actorId: undefined,
        requireActorForCommand
      })
    ).toThrow(/requires an actor/);
    expect(store.snapshot().receipts.some((item) => item.toolName === "hub_update_workspace_skill_closeout_enforcement")).toBe(false);
  });
});
