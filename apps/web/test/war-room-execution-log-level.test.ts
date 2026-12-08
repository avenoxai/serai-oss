import type { WarRoomEventType, WarRoomEventView, WarRoomExecutionLog } from "@serai/core";
import { classifyWarRoomExecutionLogLane, classifyWarRoomExecutionLogLevel, warRoomExecutionLogLevels } from "@serai/core";
import { describe, expect, it } from "vitest";
import { eventToExecutionLog, warRoomEventLogLevel } from "../app/app/activity/use-war-room-realtime";

// The war-room execution-log LEVEL table exists twice on purpose: once in
// packages/core/src/war-room.ts (snapshot render) and once in
// apps/web/app/app/activity/use-war-room-realtime.ts (realtime merge render). The hook is a
// client component and must not pull the core runtime barrel into the browser bundle, so the
// copies cannot be collapsed. This file is the guard that keeps them identical: one case table,
// asserted against BOTH implementations plus the expected level inlined in the table itself.
//
// The defect this pins: the only production emitter of tool-call events
// (packages/core/src/tool-router/run-events-projection.ts) writes `{ toolName, decision }` with
// no `status` key, and its decision values are executed | blocked | failed | needs_approval.
// Both copies used to compare `decision` against `block` / `rejected` only, so a BLOCKED or
// FAILED governed tool call rendered at level `info`.

interface LevelCase {
  readonly name: string;
  // The real union from core, not `string`: a typo'd event type must fail to compile rather than
  // silently fall to the default branch on both sides and pass.
  readonly eventType: WarRoomEventType;
  readonly safePayload: Record<string, unknown>;
  readonly expected: WarRoomExecutionLog["level"];
}

const LEVEL_CASES: readonly LevelCase[] = [
  // --- payload shapes the tool router actually emits (no `status` key at all) ---
  {
    name: "executed governed call",
    eventType: "tool_call_finished",
    safePayload: { toolName: "github.create_issue", decision: "executed" },
    expected: "info"
  },
  {
    name: "blocked governed call (the regression)",
    eventType: "tool_call_finished",
    safePayload: { toolName: "github.push_branch", decision: "blocked" },
    expected: "warn"
  },
  {
    name: "failed governed call (the regression)",
    eventType: "tool_call_finished",
    safePayload: { toolName: "github.push_branch", decision: "failed", executorBackend: "native" },
    expected: "error"
  },
  {
    // Fifth ToolInvocationDecision member: a ticket is the SUCCESS-path handoff of an already
    // approved host command awaiting its pre-spawn claim, not a condition needing a human.
    name: "host execution ticket issued",
    eventType: "tool_call_finished",
    safePayload: { toolName: "host.run_command", decision: "host_execution_ticket" },
    expected: "info"
  },
  {
    name: "governed call waiting on a human",
    eventType: "approval_requested",
    safePayload: { toolName: "github.push_branch", decision: "needs_approval" },
    expected: "warn"
  },
  {
    name: "needs_approval off the tool-call lane",
    eventType: "workflow_state_changed",
    safePayload: { decision: "needs_approval" },
    expected: "warn"
  },
  {
    name: "approval_requested with no decision key",
    eventType: "approval_requested",
    safePayload: { toolName: "github.push_branch" },
    expected: "warn"
  },
  {
    name: "failed off the tool-call lane is attention, not an execution error",
    eventType: "workflow_state_changed",
    safePayload: { decision: "failed" },
    expected: "warn"
  },
  {
    name: "harness report failure (status on receipt_committed)",
    eventType: "receipt_committed",
    safePayload: { status: "failed", summary: "gate red" },
    expected: "warn"
  },
  // --- delegation dialogue ---
  {
    name: "delegate blocked on a question",
    eventType: "delegation_question_asked",
    safePayload: { messageId: "msg_1", blocking: true },
    expected: "warn"
  },
  {
    name: "question answered",
    eventType: "delegation_question_answered",
    safePayload: { messageId: "msg_1", resolution: "answered" },
    expected: "info"
  },
  {
    name: "guidance issued",
    eventType: "delegation_guidance_issued",
    safePayload: { messageId: "msg_2" },
    expected: "info"
  },
  {
    name: "progress noted",
    eventType: "delegation_progress_noted",
    safePayload: { taskId: "task_1" },
    expected: "info"
  },
  // --- legacy strings kept for hand-written / client-supplied emitters ---
  { name: "legacy status error", eventType: "tool_call_finished", safePayload: { status: "error" }, expected: "error" },
  { name: "legacy status failed", eventType: "tool_call_finished", safePayload: { status: "failed" }, expected: "error" },
  { name: "legacy status blocked", eventType: "workflow_state_changed", safePayload: { status: "blocked" }, expected: "warn" },
  { name: "legacy decision rejected", eventType: "approval_decided", safePayload: { decision: "rejected" }, expected: "warn" },
  { name: "legacy decision block", eventType: "workflow_state_changed", safePayload: { decision: "block" }, expected: "warn" },
  // --- explicit level wins over every derived rule, in both directions ---
  {
    name: "explicit logLevel demotes a failure",
    eventType: "tool_call_finished",
    safePayload: { decision: "failed", logLevel: "info" },
    expected: "info"
  },
  {
    name: "explicit logLevel promotes a success",
    eventType: "tool_call_finished",
    safePayload: { decision: "executed", logLevel: "error" },
    expected: "error"
  },
  {
    name: "explicit logLevel beats the delegation-question rule",
    eventType: "delegation_question_asked",
    safePayload: { logLevel: "debug" },
    expected: "debug"
  },
  {
    name: "unknown explicit logLevel falls through to the table",
    eventType: "tool_call_finished",
    safePayload: { decision: "blocked", logLevel: "critical" },
    expected: "warn"
  },
  // --- debug lane, unknown vocabulary, and the default ---
  { name: "debug flag", eventType: "workflow_state_changed", safePayload: { debug: true }, expected: "debug" },
  { name: "explicit debug lane", eventType: "tool_call_started", safePayload: { logLane: "debug" }, expected: "debug" },
  { name: "ambient start", eventType: "tool_call_started", safePayload: { toolName: "github.create_issue" }, expected: "info" },
  {
    name: "unrecognised decision string invents nothing",
    eventType: "tool_call_finished",
    safePayload: { toolName: "shell", decision: "partially_executed" },
    expected: "info"
  },
  { name: "empty payload", eventType: "workflow_state_changed", safePayload: {}, expected: "info" }
];

// Fully typed builder (no cast): both implementations read only eventType + safePayload for the
// level, and the realtime copy additionally needs the identity/scope fields it copies onto the
// log row. Typing this as the real WarRoomEventView is what makes a typo'd eventType a compile
// error rather than a silent fall-through to the default branch on both sides.
function ev(eventType: WarRoomEventType, safePayload: Record<string, unknown>): WarRoomEventView {
  return {
    id: "evt_1",
    sequence: 1,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    sessionId: "sess_1",
    actorId: "agent_codex",
    seatOwnerId: "user_avenox",
    surface: "codex",
    eventType,
    risk: "write",
    sensitivity: "internal",
    safeTitle: "codex → github.push_branch",
    safePayload,
    occurredAt: "2026-09-19T12:00:00.000Z",
    redacted: false
  };
}

describe("war-room execution log level parity (core snapshot vs web realtime)", () => {
  it.each(LEVEL_CASES.map((testCase) => [testCase.name, testCase] as const))(
    "%s: core and web agree with the shared table",
    (_name, testCase) => {
      const event = ev(testCase.eventType, testCase.safePayload);
      const lane = classifyWarRoomExecutionLogLane(event);
      expect(classifyWarRoomExecutionLogLevel(event)).toBe(testCase.expected);
      expect(warRoomEventLogLevel(event, lane)).toBe(testCase.expected);
      expect(eventToExecutionLog(event).level).toBe(testCase.expected);
    }
  );

  it("agrees with core on the lane for every case, so the level rules compare like for like", () => {
    for (const testCase of LEVEL_CASES) {
      const event = ev(testCase.eventType, testCase.safePayload);
      expect(eventToExecutionLog(event).lane).toBe(classifyWarRoomExecutionLogLane(event));
    }
  });

  it("regression: a blocked governed tool call is never info on either side", () => {
    const event = ev("tool_call_finished", { toolName: "github.push_branch", decision: "blocked" });
    expect(classifyWarRoomExecutionLogLevel(event)).toBe("warn");
    expect(eventToExecutionLog(event).level).toBe("warn");
  });

  // The last structural drift channel: core accepts an explicit logLevel via
  // warRoomExecutionLogLevels.includes(...) while the web helper compares against four hardcoded
  // literals. Identical today only because the array IS those four. Driving the assertion off the
  // exported array means adding a fifth member to core turns THIS test red instead of shipping a
  // silent divergence where core honours the new level and web falls through to the derived table.
  it.each(warRoomExecutionLogLevels.map((level) => [level] as const))(
    "honours %s as an explicit logLevel identically on both sides",
    (level) => {
      // A payload whose derived level would be `warn` without the explicit override, so the
      // override is actually doing the work for every member (including warn itself).
      const event = ev("tool_call_finished", { toolName: "github.push_branch", decision: "blocked", logLevel: level });
      expect(classifyWarRoomExecutionLogLevel(event)).toBe(level);
      expect(warRoomEventLogLevel(event, classifyWarRoomExecutionLogLane(event))).toBe(level);
      expect(eventToExecutionLog(event).level).toBe(level);
    }
  );

  it.each([["WARN"], ["Error"], ["critical"], [""]])(
    "falls through identically on both sides for the invalid explicit logLevel %j",
    (badLevel) => {
      const event = ev("tool_call_finished", { toolName: "github.push_branch", decision: "blocked", logLevel: badLevel });
      const lane = classifyWarRoomExecutionLogLane(event);
      expect(classifyWarRoomExecutionLogLevel(event)).toBe("warn");
      expect(warRoomEventLogLevel(event, lane)).toBe("warn");
      expect(eventToExecutionLog(event).level).toBe("warn");
    }
  );

  it("only ever produces levels from the locked level list", () => {
    for (const testCase of LEVEL_CASES) {
      const event = ev(testCase.eventType, testCase.safePayload);
      expect(warRoomExecutionLogLevels).toContain(eventToExecutionLog(event).level);
    }
  });

  it("carries the derived level onto the projected log row unchanged", () => {
    const event = ev("tool_call_finished", { toolName: "github.push_branch", decision: "failed" });
    const log = eventToExecutionLog(event);
    expect(log).toMatchObject({
      eventId: "evt_1",
      lane: "execution",
      level: "error",
      eventType: "tool_call_finished",
      message: "codex → github.push_branch"
    });
  });
});
