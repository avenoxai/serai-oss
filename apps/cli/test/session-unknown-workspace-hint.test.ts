import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, type MemoryMode } from "@serai/core";

import { UNSET_STORE_UNKNOWN_WORKSPACE_HINT } from "../src/cli-problem.js";
import { handleSessionCommand, type SessionCommandInput } from "../src/handlers/session.js";

// H4-1: the session handler degrades an unknown workspace into a structured payload. With no store
// configured in the process the workspace is not known to be missing, so the payload must carry the
// unset-store remedy rather than advice to rebind; with a store that really lacks the workspace
// the binding remedy stays.

const UNKNOWN_WS = "ws_not_in_this_store";
const BINDING_REMEDY = /run hub connect to bind a real workspace/;

function inputFor(store: InMemoryHubStore, command: string): SessionCommandInput {
  return {
    command,
    flags: { surface: "codex", lifecycle: "session-start", limit: 8, noExternalMemory: true },
    runtimeStore: store,
    workspaceId: UNKNOWN_WS,
    projectId: "proj_serai",
    actorId: "agent_codex",
    scope: {},
    getRuntimeContext: async (input) => store.getContext(input),
    buildContextWithExternalMemory: async (input) => store.getContext(input),
    parseKnownFacetHashes: () => undefined,
    memoryModeFromFlag: () => "mem0" as MemoryMode,
    evaluateHookWithExternalAntiPatterns: async () => {
      throw new Error("unexpected hook evaluation");
    },
    loadSkillReflectionHandler: async () => undefined,
    persistSkillForgeObservation: () => {},
    persistHarnessDecision: async () => {}
  };
}

type Degraded = { error?: { code?: string }; degraded?: boolean; workspaceId?: string; hydrationHint?: string };

describe("session handler unknown-workspace hint", () => {
  let previousMode: string | undefined;

  beforeEach(() => {
    previousMode = process.env.SERAI_RUNTIME_MODE;
  });

  afterEach(() => {
    if (previousMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = previousMode;
  });

  const commands = ["session-start", "context", "context-frame"] as const;

  it.each(commands)("%s names the unset store, not a rebind, when no store is configured", async (command) => {
    delete process.env.SERAI_RUNTIME_MODE;
    const store = new InMemoryHubStore(createDemoDataset());

    const payload = await handleSessionCommand(inputFor(store, command)) as Degraded;

    expect(payload.error?.code).toBe("unknown_workspace");
    expect(payload.degraded).toBe(true);
    expect(payload.workspaceId).toBe(UNKNOWN_WS);
    expect(payload.hydrationHint).toBe(UNSET_STORE_UNKNOWN_WORKSPACE_HINT);
    expect(payload.hydrationHint).not.toMatch(BINDING_REMEDY);
  });

  it.each(commands)("%s keeps the binding remedy when the configured store lacks the workspace", async (command) => {
    process.env.SERAI_RUNTIME_MODE = "demo";
    const store = new InMemoryHubStore(createDemoDataset());

    const payload = await handleSessionCommand(inputFor(store, command)) as Degraded;

    expect(payload.error?.code).toBe("unknown_workspace");
    expect(payload.hydrationHint).toMatch(BINDING_REMEDY);
    expect(payload.hydrationHint).not.toContain("No durable store is configured");
  });
});
