import { describe, expect, it } from "vitest";
import {
  InMemoryHubStore,
  createDemoDataset,
  registerLocalToolOnStore
} from "../src/index.js";

describe("host-command catalog registration refusal", () => {
  it("refuses the ADR-defined ephemeral backend before any catalog or receipt persistence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot();

    expect(() => registerLocalToolOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      name: "host.command.db-q-v1",
      riskLevel: "read",
      description: "Run the governed db-q resolver.",
      executorBackend: "host-command"
    })).toThrow(/^host_command_catalog_persistence_refused: executorBackend "host-command" is ephemeral under ADR governed-host-command\.v0 section 2 and cannot be registered or persisted in the tool catalog; use hub invoke-host-command\.$/);

    const after = store.snapshot();
    expect(after.tools).toEqual(before.tools);
    expect(after.receipts).toEqual(before.receipts);
  });
});
