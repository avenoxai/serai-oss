import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { JsonlHubStore } from "../src/store.js";

describe("JSONL workspace settings persistence", () => {
  it("replays direct merge patches, including null-key deletion", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-workspace-settings-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const writer = new JsonlHubStore(createDemoDataset(), filePath);
      writer.updateWorkspaceSettings("ws_demo", {
        theme: "dark",
        allowHostExecution: false
      });
      writer.updateWorkspaceSettings("ws_demo", { allowHostExecution: null });

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      const settings = replayed
        .snapshot()
        .workspaces.find((workspace) => workspace.id === "ws_demo")?.settings;

      expect(settings).toMatchObject({ theme: "dark" });
      expect(settings).not.toHaveProperty("allowHostExecution");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("merges disjoint patches from two stale local writers", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-workspace-settings-race-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const staleSecond = new JsonlHubStore(createDemoDataset(), filePath);

      first.updateWorkspaceSettings("ws_demo", { theme: "dark" });
      staleSecond.updateWorkspaceSettings("ws_demo", { allowHostExecution: false });

      const settings = new JsonlHubStore(createDemoDataset(), filePath)
        .snapshot()
        .workspaces.find((workspace) => workspace.id === "ws_demo")?.settings;
      expect(settings).toMatchObject({ theme: "dark", allowHostExecution: false });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("replays the governed host-execution receipt and workspace update together", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-host-execution-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const writer = new JsonlHubStore(createDemoDataset(), filePath);
      const result = writer.setWorkspaceHostExecution({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        allowHostExecution: false
      });

      expect(result.decision).toBe("allow");

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      expect(
        replayed.snapshot().workspaces.find((workspace) => workspace.id === "ws_demo")
          ?.settings?.allowHostExecution
      ).toBe(false);
      expect(replayed.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
