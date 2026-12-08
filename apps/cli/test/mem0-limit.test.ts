import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleMem0Command } from "../src/handlers/mem0.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

describe("mem0 CLI flags without --limit", () => {
  it("preserves offload candidates in mem0-status when --limit is omitted", async () => {
    const dataset = createDemoDataset();
    const runtimeStore = new InMemoryHubStore(dataset);

    const result = await handleMem0Command({
      command: "mem0-status",
      flags: { surface: "codex" },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR
    }) as { memoryProvider: { offloadCandidates: unknown[] } };

    expect(result.memoryProvider.offloadCandidates.length).toBeGreaterThan(0);
  });
});
