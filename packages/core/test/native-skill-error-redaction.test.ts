import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { executeNative } from "../src/tool-executors/native-dispatch.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";

describe("native skill caller-visible errors", () => {
  it("does not echo a missing install candidate id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skillId = "skill_private_caller_value";
    const result = await executeNative({
      dataset: store.snapshot(), store,
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      tool: { name: "hub.install_skill" } as ToolExecutionInput["tool"],
      toolInput: { skillId }, executorBackend: "direct"
    } as ToolExecutionInput) as { installed: boolean; reason: string };

    expect(result).toMatchObject({ installed: false, reason: "Skill candidate was not found in this workspace." });
    expect(result.reason).not.toContain(skillId);
  });
});
