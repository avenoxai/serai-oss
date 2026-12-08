import { describe, expect, it } from "vitest";
import {
  createDemoDataset,
  InMemoryHubStore,
  type ImportSurface,
  type SkillForgeEvaluation
} from "@serai/core";
import { handleSkillsCommand } from "../src/handlers/skills.js";

async function evaluateWithToolCount(toolCount: number | string | undefined) {
  const dataset = createDemoDataset();
  const template = dataset.receipts[0];
  if (!template) throw new Error("Demo fixture must contain a receipt.");
  dataset.receipts = Array.from({ length: 4 }, (_, index) => ({
    ...template,
    id: `receipt_tool_count_${index}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "session_tool_count",
    sequence: index
  }));
  const store = new InMemoryHubStore(dataset);
  let captured: SkillForgeEvaluation | undefined;
  await handleSkillsCommand({
    command: "skill-forge",
    flags: {
      surface: "codex",
      session: "session_tool_count",
      ...(toolCount === undefined ? {} : { toolCount })
    },
    runtimeStore: store,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    argv: [],
    requireActorForCommand: (value) => value,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (evaluation) => {
      captured = evaluation;
      return evaluation;
    },
    flushRuntimeStore: async () => undefined
  });
  if (!captured) throw new Error("Expected a Forge evaluation.");
  return captured.decision.signals;
}

describe("skill-forge explicit tool count", () => {
  it.each([0, "0"])("keeps explicit zero (%j) instead of inferring tool calls from receipts", async (toolCount) => {
    const signals = await evaluateWithToolCount(toolCount);
    // Receipt volume remains independent evidence; zero only overrides tool-call volume.
    expect(signals.map((signal) => signal.kind)).toContain("receipt-threshold");
    expect(signals.map((signal) => signal.kind)).not.toContain("tool-sequence");
  });

  it("still infers tool calls from session receipts when omitted", async () => {
    const signals = await evaluateWithToolCount(undefined);
    expect(signals.find((signal) => signal.kind === "tool-sequence")?.metadata).toMatchObject({ toolCallCount: 4 });
  });

  it("preserves a positive explicit count instead of the receipt count", async () => {
    const signals = await evaluateWithToolCount(7);
    expect(signals.find((signal) => signal.kind === "tool-sequence")?.metadata).toMatchObject({ toolCallCount: 7 });
  });
});
