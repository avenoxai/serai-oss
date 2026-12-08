import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createHarnessProfile, evaluateHookEvent } from "../src/harness.js";
import { TESTING_STAGE_REINFORCEMENT_BUCKET_KEY } from "../src/testing-stage.js";
import type { AgentHarnessProfile, HookEventRecord, HubDataset, ScratchpadNote } from "../src/types.js";

/**
 * The two in-session reinforcement channels, exercised through the real hook evaluator:
 *  - UserPromptSubmit restates the expectation after enough tool calls, once per bucket;
 *  - PostToolUse asks for a report at the moment a call actually failed.
 *
 * Both must be silent when the stage is off — that is the whole promise of the flag.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "session_testing_stage";
const NOW = "2026-07-26T10:00:00.000Z";

function seedStage(dataset: HubDataset, testingStage: AgentHarnessProfile["rules"]["testingStage"]) {
  // Surface-exact "codex" profile: resolveActiveMode/findHarnessProfile match the surface
  // exactly and the demo fixtures ship "all"/"mcp" profiles.
  const profile = createHarnessProfile({ workspaceId: WS, projectId: PROJECT, surface: "codex" });
  profile.rules.testingStage = testingStage;
  dataset.harnessProfiles.push(profile);
  return profile;
}

function seedToolCalls(dataset: HubDataset, count: number, sessionId = SESSION) {
  for (let index = 0; index < count; index += 1) {
    dataset.hookEvents.push({
      id: `hook_ts_${index}`,
      workspaceId: WS,
      scope: "project",
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId,
      eventName: "PostToolUse",
      decision: "record",
      reason: "seeded tool call",
      createdAt: NOW
    } as HookEventRecord);
  }
}

function seedNote(dataset: HubDataset, id: string, sessionId = SESSION) {
  dataset.scratchpadNotes.push({
    id,
    workspaceId: WS,
    scope: "project",
    projectId: PROJECT,
    ownerId: ACTOR,
    createdBy: ACTOR,
    surface: "codex",
    runtimeFamily: "coding-agent",
    sessionId,
    kind: "friction",
    status: "open",
    title: "seeded",
    body: "seeded",
    sourceReceiptIds: [],
    createdAt: NOW,
    updatedAt: NOW
  } as ScratchpadNote);
}

function promptEvent(dataset: HubDataset) {
  return evaluateHookEvent(dataset, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    sessionId: SESSION,
    eventName: "UserPromptSubmit",
    task: "keep working on the hub"
  });
}

function failedToolEvent(dataset: HubDataset, toolName = "hub_invoke_tool") {
  return evaluateHookEvent(dataset, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "codex",
    sessionId: SESSION,
    eventName: "PostToolUse",
    toolName,
    toolOutput: { error: "connector timed out" }
  });
}

function additionalContextOf(result: ReturnType<typeof evaluateHookEvent>): string {
  const value = result.event.metadata?.additionalContext;
  return typeof value === "string" ? value : "";
}

describe("UserPromptSubmit reinforcement", () => {
  it("stays silent while the stage is off, however long the session runs", () => {
    const dataset = createDemoDataset();
    seedToolCalls(dataset, 40);
    expect(additionalContextOf(promptEvent(dataset))).not.toContain("Internal testing stage");
  });

  it("stays silent before the tool-call threshold is crossed", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true, nudgeEveryNToolCalls: 6 });
    seedToolCalls(dataset, 3);
    expect(additionalContextOf(promptEvent(dataset))).not.toContain("Internal testing stage");
  });

  it("restates the expectation once the threshold is crossed", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true, nudgeEveryNToolCalls: 6 });
    seedToolCalls(dataset, 6);
    const context = additionalContextOf(promptEvent(dataset));
    expect(context).toContain("Internal testing stage");
    expect(context).toContain("nothing logged yet this session");
  });

  it("stamps the spent bucket so a second prompt at the same tool count cannot double-nudge", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true, nudgeEveryNToolCalls: 6 });
    seedToolCalls(dataset, 6);

    const first = promptEvent(dataset);
    expect(first.event.metadata?.[TESTING_STAGE_REINFORCEMENT_BUCKET_KEY]).toBe(1);

    dataset.hookEvents.push(first.event);
    const second = promptEvent(dataset);
    expect(additionalContextOf(second)).not.toContain("Internal testing stage");
    expect(second.event.metadata?.[TESTING_STAGE_REINFORCEMENT_BUCKET_KEY]).toBeUndefined();
  });

  it("fires again at the next bucket after more tool calls", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true, nudgeEveryNToolCalls: 6 });
    seedToolCalls(dataset, 6);
    dataset.hookEvents.push(promptEvent(dataset).event);

    seedToolCalls(dataset, 6);
    const later = promptEvent(dataset);
    expect(additionalContextOf(later)).toContain("Internal testing stage");
    expect(later.event.metadata?.[TESTING_STAGE_REINFORCEMENT_BUCKET_KEY]).toBe(2);
  });

  it("stops nagging an agent that already hit the session target", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true, nudgeEveryNToolCalls: 6, minNotesPerSession: 1 });
    seedToolCalls(dataset, 12);
    seedNote(dataset, "note_ts_1");
    expect(additionalContextOf(promptEvent(dataset))).not.toContain("Internal testing stage");
  });

  it("ignores notes logged under a different session", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true, nudgeEveryNToolCalls: 6, minNotesPerSession: 1 });
    seedToolCalls(dataset, 6);
    seedNote(dataset, "note_ts_other", "some_other_session");
    expect(additionalContextOf(promptEvent(dataset))).toContain("Internal testing stage");
  });
});

describe("PostToolUse friction nudge", () => {
  it("stays silent while the stage is off", () => {
    const dataset = createDemoDataset();
    expect(additionalContextOf(failedToolEvent(dataset))).not.toContain("Internal testing stage");
  });

  it("uses CLI verbs on a filesystem surface and MCP tool names on a desktop one", () => {
    const dataset = createDemoDataset();
    // surface "all" so the same profile governs both the codex and mcp evaluations below —
    // the copy must follow what the CALLING agent can run, not what the profile was scoped to.
    const profile = seedStage(dataset, { enabled: true });
    profile.surface = "all";

    const codex = additionalContextOf(failedToolEvent(dataset));
    expect(codex).toContain("hub report-tool-issue --tool");

    const mcp = additionalContextOf(
      evaluateHookEvent(dataset, {
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        surface: "mcp",
        sessionId: SESSION,
        eventName: "PostToolUse",
        toolName: "hub_invoke_tool",
        toolOutput: { error: "connector timed out" }
      })
    );
    expect(mcp).toContain("hub_report_tool_issue");
    expect(mcp).not.toContain("hub report-tool-issue --tool");
  });

  it("asks for a report on a failed call, naming the tool", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true });
    const context = additionalContextOf(failedToolEvent(dataset, "hub_invoke_tool"));
    expect(context).toContain("that failure is data");
    expect(context).toContain("hub_invoke_tool");
  });

  it("stays silent on a SUCCESSFUL call — a nudge per tool call would be noise", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true });
    const result = evaluateHookEvent(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      eventName: "PostToolUse",
      toolName: "hub_invoke_tool",
      toolOutput: { ok: true }
    });
    expect(additionalContextOf(result)).not.toContain("Internal testing stage");
  });

  it("keeps asking on repeated failures — every failure is its own datapoint", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true });
    dataset.hookEvents.push(failedToolEvent(dataset).event);
    expect(additionalContextOf(failedToolEvent(dataset))).toContain("that failure is data");
  });

  it("does not displace the failure-precedent recall it rides alongside", () => {
    const dataset = createDemoDataset();
    seedStage(dataset, { enabled: true });
    const context = additionalContextOf(failedToolEvent(dataset));
    // Both channels write into the same additionalContext; the nudge is appended last so
    // precedent recall (the more actionable half) is never truncated in its favor.
    expect(context.trimEnd().endsWith("."), context).toBe(true);
    expect(context).toContain("Internal testing stage");
  });
});
