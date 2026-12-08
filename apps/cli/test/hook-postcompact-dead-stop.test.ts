import { describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  evaluateHookEvent,
  InMemoryHubStore,
  type HookEvaluationInput,
  type MemoryMode
} from "@serai/core";
import { handleSessionCommand, type SessionCommandInput } from "../src/handlers/session.js";

const workspaceId = "ws_demo";
const projectId = "proj_serai";
const actorId = "agent_codex";

function inputFor(store: InMemoryHubStore, evaluate: SessionCommandInput["evaluateHookWithExternalAntiPatterns"]): SessionCommandInput {
  return {
    command: "hook-postcompact",
    flags: { surface: "codex", session: "session_postcompact_contract" },
    runtimeStore: store,
    workspaceId,
    projectId,
    actorId,
    scope: {},
    getRuntimeContext: async (input) => store.getContext(input),
    buildContextWithExternalMemory: async (input) => store.getContext(input),
    parseKnownFacetHashes: () => undefined,
    memoryModeFromFlag: () => "off" as MemoryMode,
    evaluateHookWithExternalAntiPatterns: evaluate,
    loadSkillReflectionHandler: async () => undefined,
    persistSkillForgeObservation: () => {},
    persistHarnessDecision: async () => {}
  };
}

describe("hook-postcompact event contract", () => {
  it("evaluates and renders PostCompact without consulting Stop closeout evidence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const readCloseoutSignals = vi.fn(async () => {
      throw new Error("PostCompact must not read Stop closeout signals");
    });
    (store as InMemoryHubStore & { readSessionCloseoutSignals: typeof readCloseoutSignals }).readSessionCloseoutSignals = readCloseoutSignals;
    let evaluatedInput: HookEvaluationInput | undefined;

    const result = await handleSessionCommand(inputFor(store, async (input) => {
      evaluatedInput = input;
      return evaluateHookEvent(store.snapshot(), input);
    })) as Record<string, unknown> & { event?: { eventName?: string } };

    expect(evaluatedInput?.eventName).toBe("PostCompact");
    expect(result.event?.eventName).toBe("PostCompact");
    expect(result).toHaveProperty("decision");
    expect(result).not.toHaveProperty("closeout");
    expect(readCloseoutSignals).not.toHaveBeenCalled();
  });
});
