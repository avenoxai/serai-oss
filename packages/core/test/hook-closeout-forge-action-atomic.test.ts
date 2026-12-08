import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import {
  persistHookEvaluationOnHostStore,
  type HostHookCloseoutAtomicInput
} from "../src/host-integration.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED
} from "../src/skill-closeout-enforcement.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

class CapturingAtomicStore extends InMemoryHubStore {
  readonly closeouts: HostHookCloseoutAtomicInput[] = [];

  appendHookCloseoutAtomic(input: HostHookCloseoutAtomicInput, appendUnit: () => void): void {
    this.closeouts.push(input);
    appendUnit();
  }
}

describe("Stop closeout Forge action co-transaction", () => {
  it("places no-skill evidence inside the atomic payload and replays one decision", () => {
    const store = new CapturingAtomicStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId: "session_atomic_forge_action",
      eventName: "Stop",
      noSkillReason: "This closeout did not produce a reusable workflow."
    });

    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...SCOPE,
      sessionId: "session_atomic_forge_action"
    });

    expect(store.closeouts).toHaveLength(1);
    expect(store.closeouts[0]?.forgeActionEvents).toHaveLength(1);
    expect(store.closeouts[0]?.forgeActionEvents[0]).toMatchObject({
      actionKind: "no-skill",
      receiptId: evaluation.receipt?.id,
      actorId: SCOPE.actorId,
      sessionId: "session_atomic_forge_action"
    });
    expect(store.snapshot().forgeActionEvents).toHaveLength(1);

    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...SCOPE,
      sessionId: "session_atomic_forge_action"
    });

    expect(store.closeouts).toHaveLength(2);
    expect(store.closeouts[1]?.forgeActionEvents[0]?.decisionKey)
      .toBe(store.closeouts[0]?.forgeActionEvents[0]?.decisionKey);
    expect(store.snapshot().forgeActionEvents).toHaveLength(1);
  });

  it("falls back to retained session evidence when the bounded attribution slice is incomplete", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_incomplete_bounded_attribution";
    const load = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "SessionStart",
      loadedSkillNames: ["serai-skill-forge"]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: load,
      ...SCOPE,
      sessionId,
      loadedSkillNames: ["serai-skill-forge"]
    });
    const work = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "PostToolUse",
      toolName: "Bash",
      toolOutput: { ok: true }
    });
    persistHookEvaluationOnHostStore({ store, evaluation: work, ...SCOPE, sessionId });

    const stop = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      noSkillReason: "No reusable workflow emerged."
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: stop,
      ...SCOPE,
      sessionId,
      deferSkillCloseoutUntilWork: true,
      sessionCloseoutSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: false,
        ratedOutcomesPresent: false,
        receiptSessionAttribution: {
          cap: 1,
          complete: false,
          hookEvents: [],
          skillForgeObservations: [],
          receipts: []
        }
      }
    });

    expect(stop.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY])
      .toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
    expect(stop.skillOutcomesReminder?.loadedSkills).toEqual(["serai-skill-forge"]);
  });
});
