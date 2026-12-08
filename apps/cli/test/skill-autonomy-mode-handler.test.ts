import { describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleSkillAutonomyModeCommand } from "../src/handlers/skill-autonomy-mode.js";

const WS = "ws_demo";

const requireActorForCommand = (actorId: string, command: string): string => {
  if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
  return actorId;
};

function run(argv: string[], actorId: string | undefined = "agent_codex", store = new InMemoryHubStore(createDemoDataset())) {
  return {
    store,
    result: handleSkillAutonomyModeCommand({
      command: "skill-autonomy-mode",
      argv,
      runtimeStore: store,
      workspaceId: WS,
      actorId,
      requireActorForCommand
    })
  };
}

describe("handleSkillAutonomyModeCommand", () => {
  it("writes settings.skillForge.autonomyMode and receipts the flip", () => {
    const { store, result } = run(["skill-autonomy-mode", "auto_bounded"]);
    const typed = result as { autonomyMode: string; previousMode: string; receiptId: string; workspaceId: string };

    expect(typed).toMatchObject({ autonomyMode: "auto_bounded", previousMode: "off", workspaceId: WS });
    const workspace = store.snapshot().workspaces.find((item) => item.id === WS);
    expect((workspace?.settings?.skillForge as Record<string, unknown>)?.autonomyMode).toBe("auto_bounded");
    expect(
      store.snapshot().receipts.some(
        (item) => item.id === typed.receiptId && item.toolName === "hub_update_workspace_skill_autonomy_mode"
      )
    ).toBe(true);
  });

  it.each(["off", "recommend", "auto_bounded"])("accepts the valid mode %s", (mode) => {
    const { result } = run(["skill-autonomy-mode", mode]);
    expect((result as { autonomyMode: string }).autonomyMode).toBe(mode);
  });

  it("reports the prior mode across flips", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    run(["skill-autonomy-mode", "recommend"], "agent_codex", store);
    const { result } = run(["skill-autonomy-mode", "auto_bounded"], "agent_codex", store);
    expect(result as { previousMode: string }).toMatchObject({ previousMode: "recommend", autonomyMode: "auto_bounded" });
  });

  it("throws when no mode positional is supplied", () => {
    expect(() => run(["skill-autonomy-mode"])).toThrow(/requires a mode/);
  });

  it("throws on an invalid mode and writes no receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => run(["skill-autonomy-mode", "enabled"], "agent_codex", store)).toThrow(/Invalid skill autonomy mode/);
    expect(store.snapshot().receipts.some((item) => item.toolName === "hub_update_workspace_skill_autonomy_mode")).toBe(false);
  });

  it("requires an actor for the governed write", () => {
    // Call directly so an explicit `undefined` actorId is not swallowed by a default parameter.
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      handleSkillAutonomyModeCommand({
        command: "skill-autonomy-mode",
        argv: ["skill-autonomy-mode", "auto_bounded"],
        runtimeStore: store,
        workspaceId: WS,
        actorId: undefined,
        requireActorForCommand
      })
    ).toThrow(/requires an actor/);
    expect(store.snapshot().receipts.some((item) => item.toolName === "hub_update_workspace_skill_autonomy_mode")).toBe(false);
  });
});
