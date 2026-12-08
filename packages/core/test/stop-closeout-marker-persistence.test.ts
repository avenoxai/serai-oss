import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { renderClaudeCodeStop } from "../src/harness-enforcement.js";
import { evaluateHookEvent, findHarnessProfile } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  CLOSEOUT_OBSERVED_FACTS_METADATA_KEY
} from "../src/skill-closeout-enforcement.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HookEvaluation, HookEventRecord, HubDataset, ToolCallReceipt } from "../src/types.js";

/**
 * STOP-REM-1 — the end-to-end invariant nobody tested (ROOT-CAUSE §B).
 *
 * Every existing suite covers one half of the loop and stops there: `harness.test.ts` pins the
 * ungoverned `!profile` branch as a behaviour, `skill-closeout-observed.test.ts` tests
 * `stampObservedCloseout` as a pure function handed a pre-built facts object, and nothing runs
 * "Stop #1 stamps the marker → Stop #2 renders nothing" through the evaluation entrypoint the
 * installed hook actually uses. That gap is why a five-day outage (2026-09-13→18: 77/77
 * claude-code Stops recorded with "No active harness profile matched this surface", zero closeout
 * markers) was invisible to a green suite.
 *
 * These cases run the real spine — `evaluateHookEvent` → `persistHookEvaluationOnHostStore` over a
 * real `InMemoryHubStore` — and assert on shape, never on fixture ids.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-stop-marker-persistence";
const LOAD_AT = "2026-07-06T00:00:00.000Z";
const SECOND_LOAD_AT = "2026-07-06T00:00:30.000Z";
const WORK_AT = "2026-07-06T00:01:00.000Z";
const STOP_AT = "2026-07-06T00:02:00.000Z";

const stopInput = {
  workspaceId: WS,
  projectId: PROJECT,
  actorId: ACTOR,
  sessionId: SESSION,
  surface: "claude-code" as const,
  eventName: "Stop" as const,
  task: "closeout"
};

let counter = 0;

/** The load boundary: a persisted hook event carrying `metadata.loadedSkillNames`. */
function loadEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  counter += 1;
  return {
    id: `hook_evt_stop_marker_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: SESSION,
    eventName: "UserPromptSubmit",
    decision: "record",
    reason: "prompt recorded",
    createdAt: LOAD_AT,
    ...overrides
  } as HookEventRecord;
}

/** The work evidence: a non-`hub_hook_*` receipt in the same session/actor/project. */
function workReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  counter += 1;
  return {
    id: `rcpt_stop_marker_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: `hash_stop_marker_${counter}`,
    status: "executed",
    startedAt: WORK_AT,
    completedAt: WORK_AT,
    ...overrides
  } as ToolCallReceipt;
}

/** An enabled `claude-code` profile that subscribes to Stop, cloned off the demo project one. */
function claudeCodeStopProfile(dataset: HubDataset): HubDataset["harnessProfiles"][number] {
  const template = dataset.harnessProfiles.find((profile) => profile.id === "harness_project_agents");
  if (!template) throw new Error("expected the demo project harness profile as the fixture template");
  return {
    ...template,
    id: "harness_stop_marker_claude_code",
    surface: "claude-code",
    enabled: true,
    events: [...template.events.filter((event) => event !== "Stop"), "Stop"]
  };
}

/**
 * The shape a real claude-code session has at a genuine Stop: an enabled profile that governs it,
 * two loads, and governed work that followed the newest load.
 */
function governedSessionDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.harnessProfiles = [...dataset.harnessProfiles, claudeCodeStopProfile(dataset)];
  dataset.skills.push({
    id: "skill_serai_delegation",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: "Serai Delegation",
    description: "Delegate a lane, then github.push_branch the result.",
    triggerReason: "delegation lanes",
    status: "active",
    origin: "human",
    sourceReceiptIds: [],
    evidence: {},
    draftContent: "Run github.push_branch once the lane reports green.",
    createdAt: "2026-07-05T00:00:00.000Z",
    updatedAt: "2026-07-05T00:00:00.000Z"
  } as HubDataset["skills"][number]);
  dataset.hookEvents.push(
    loadEvent({ eventName: "SessionStart", createdAt: LOAD_AT, metadata: { loadedSkillNames: ["Serai Delegation"] } }),
    loadEvent({ createdAt: SECOND_LOAD_AT, metadata: { loadedSkillNames: ["Serai Delegation", "serai-memory"] } })
  );
  dataset.receipts.push(workReceipt());
  return dataset;
}

/** Exactly what the installed hook runs: evaluate over the store's snapshot, then persist. */
function runStop(store: InMemoryHubStore): HookEvaluation {
  const evaluation = evaluateHookEvent(store.snapshot(), stopInput);
  return persistHookEvaluationOnHostStore({
    store,
    evaluation,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    surface: "claude-code",
    transport: "cli"
  });
}

function persistedStopEvents(store: InMemoryHubStore): HookEventRecord[] {
  return store.snapshot().hookEvents.filter(
    (event) => event.eventName === "Stop" && event.sessionId === SESSION
  );
}

describe("Stop closeout marker persistence (STOP-REM-1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STOP_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stamps the satisfied/observed marker on the PERSISTED Stop event and its receipt", () => {
    const dataset = governedSessionDataset();
    // Precondition asserted, not assumed: a profile really does govern this Stop, so a green
    // assertion below cannot come from the ungoverned branch.
    expect(findHarnessProfile(dataset, stopInput)?.enabled).toBe(true);

    const store = new InMemoryHubStore(dataset);
    const first = runStop(store);

    expect(first.decision).toBe("record");
    expect(first.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
    expect(first.event.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED);

    const facts = first.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as
      | { eligible?: boolean; facts?: unknown[] }
      | undefined;
    expect(facts?.eligible).toBe(true);
    expect(facts?.facts?.length).toBeGreaterThan(0);

    // The marker has to survive PERSISTENCE, not merely exist on the returned object: the next
    // Stop is a fresh process that can only read what the store kept.
    const persisted = persistedStopEvents(store);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
    expect(persisted[0]?.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED);
    const persistedReceipt = store.snapshot().receipts.find((receipt) => receipt.id === first.receipt?.id);
    expect(
      (persistedReceipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as { eligible?: boolean } | undefined)?.eligible
    ).toBe(true);
  });

  it("renders the reminder once: Stop #2 over the persisted marker emits nothing", () => {
    const store = new InMemoryHubStore(governedSessionDataset());

    const first = runStop(store);
    // Control for the case below: the FIRST Stop is the one that owes a reminder, and it renders.
    expect(first.skillOutcomesReminder).toBeDefined();
    expect(renderClaudeCodeStop(false, first.reason, first).stdout).not.toBe("");

    // Stop #1 is now in the dataset the way the store puts it there — no hand-built row.
    expect(persistedStopEvents(store)).toHaveLength(1);

    const second = runStop(store);
    expect(second.skillOutcomesReminder).toBeUndefined();
    expect(renderClaudeCodeStop(false, second.reason, second)).toEqual({ stdout: "", exitCode: 0 });
    // Both Stops were recorded; the second is silent because the debt is paid, not because the
    // event was dropped.
    expect(persistedStopEvents(store)).toHaveLength(2);
  });

  /**
   * Characterization, NOT an endorsement. With `harnessProfiles: []` the identical session takes
   * `evaluateHookEvent`'s `!profile` early return (`packages/core/src/harness.ts:2900-2905`): the
   * event is recorded, a bare `hub_hook_Stop` receipt is minted, and `stampObservedSkillCloseout`
   * is never reached — so no marker of any kind can be written and the once-per-session
   * suppression above can never arm. This is exactly the dataset shape Change 2 keeps the hook
   * from reaching through the local mirror: `mirrorHasRequiredHookKernel` now refuses a
   * profile-less snapshot so a lifecycle hook falls back to the durable store instead of
   * evaluating here.
   */
  it("records but never stamps when the dataset carries no harness profile", () => {
    const dataset = governedSessionDataset();
    dataset.harnessProfiles = [];
    expect(findHarnessProfile(dataset, stopInput)).toBeUndefined();

    const store = new InMemoryHubStore(dataset);
    const evaluation = runStop(store);

    expect(evaluation.decision).toBe("record");
    expect(evaluation.reason).toBe(
      "No active harness profile matched this surface; event recorded without extra gating."
    );
    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBeUndefined();
    expect(evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY]).toBeUndefined();

    const persisted = persistedStopEvents(store);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();

    // The consequence, pinned: a second Stop on this shape is indistinguishable from the first,
    // so the reminder can never be suppressed by the marker — the loop's engine.
    const second = runStop(store);
    expect(second.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
  });
});
