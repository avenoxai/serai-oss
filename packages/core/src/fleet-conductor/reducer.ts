import { matchConductorAnswer } from "./policy.js";
import type {
  ConductorAnswerRule,
  ConductorAttentionItem,
  ConductorAttentionKind,
  ConductorEffect,
  ConductorEvent,
  ConductorGateBaselineState,
  ConductorGateFailureClassification,
  ConductorGateOutputTail,
  ConductorGroupRef,
  ConductorLaneSeed,
  ConductorLaneState,
  ConductorPolicy,
  ConductorQuestionEvent,
  ConductorReduceResult,
  ConductorState
} from "./types.js";

// ---------------------------------------------------------------------------
// The conductor state machine. Pure and deterministic: same events in the same
// order fold to a deep-equal state (resume depends on this — see journal.ts).
//
// Safety invariants enforced HERE, not in the shell:
//   I1  Events for tasks the conductor does not own are ignored — a foreign
//       orchestrator's question must never be auto-answered.
//   I2  A question is answered at most once, and only from the declared table
//       (exact match); any prior attention or in-flight answer for the same
//       message suppresses re-attempts.
//   I3  Respawns are capped per lane; past the cap the lane quarantines and
//       escalates — the conductor never respawn-loops a broken lane.
//   I4  Settled lanes accept no lifecycle transitions; additive reap metrics may
//       arrive afterward. Quarantined lanes only accept durable hub completion.
//   I5  The fleet finishes exactly once, and only when every hub task settled
//       (or an explicit halt accepts quarantined local lanes).
// ---------------------------------------------------------------------------

export function createInitialConductorState(group: ConductorGroupRef): ConductorState {
  return {
    version: 1,
    group,
    phase: "boot",
    mode: "policy",
    lanes: {},
    gateBaselines: {},
    attention: [],
    answeredMessageIds: [],
    answerInFlightMessageIds: [],
    seenCompletionTaskIds: []
  };
}

const TERMINAL_LANE_STATUSES = new Set<ConductorLaneState["status"]>(["settled", "quarantined", "settling-gate"]);

const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const VOLATILE_GATE_OUTPUT_LINE = /^(?:Start at|Duration|Test Files|Tests|Snapshots|Time)\b/i;
const GATE_STACK_LINE = /^(?:at\s|❯\s)/;

/**
 * Remove runner noise which changes between the base checkout and a lane
 * worktree while retaining test names and assertion messages.
 */
function normalizedGateFailure(outputTail: ConductorGateOutputTail | undefined): string | undefined {
  if (!outputTail?.text.trim()) return undefined;
  const normalized = outputTail.text
    .replace(ANSI_ESCAPE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !VOLATILE_GATE_OUTPUT_LINE.test(line) && !GATE_STACK_LINE.test(line))
    .map((line) => line
      .replace(/(^|[\s("'`])(?:\/[^/\s:]+)+?\/(?=(?:apps|packages|test|tests|src)\/)/g, "$1")
      .replace(/\b\d+(?:\.\d+)?(?:ms|s|m)\b/g, "<duration>")
      .replace(/\s+/g, " "))
    .sort()
    .join("\n");
  return normalized || undefined;
}

export function classifyConductorGateFailure(input: {
  baseline?: ConductorGateBaselineState;
  exitCode: number;
  outputTail?: ConductorGateOutputTail;
}): ConductorGateFailureClassification {
  const baselineFailure = normalizedGateFailure(input.baseline?.outputTail);
  const laneFailure = normalizedGateFailure(input.outputTail);
  return input.baseline
    && input.baseline.exitCode !== 0
    && input.baseline.exitCode === input.exitCode
    && input.baseline.outputTail?.truncated === false
    && input.outputTail?.truncated === false
    && baselineFailure !== undefined
    && baselineFailure === laneFailure
    ? "baseline-red"
    : "lane-red";
}

function laneByTaskId(state: ConductorState, taskId: string): ConductorLaneState | undefined {
  return Object.values(state.lanes).find((lane) => lane.taskId === taskId);
}

function attentionId(kind: ConductorAttentionKind, subject: string): string {
  return `${kind}:${subject}`;
}

function laneFromSeed(seed: ConductorLaneSeed): ConductorLaneState {
  return {
    laneId: seed.laneId,
    taskId: seed.taskId,
    runId: seed.runId,
    worktreePath: seed.worktreePath,
    readOnly: seed.readOnly === true,
    programPhase: seed.programPhase,
    answers: seed.answers,
    seedGate: seed.gate,
    status: "delegated",
    respawnCount: 0
  };
}

function hasOpenAttentionForMessage(state: ConductorState, messageId: string): boolean {
  return state.attention.some((item) => item.messageId === messageId && !item.resolvedAt);
}

function pushAttention(
  state: ConductorState,
  effects: ConductorEffect[],
  item: Omit<ConductorAttentionItem, "id"> & { subject: string }
): ConductorState {
  const id = attentionId(item.kind, item.subject);
  if (state.attention.some((existing) => existing.id === id && !existing.resolvedAt)) return state;
  const { subject, ...rest } = item;
  void subject;
  const next: ConductorState = { ...state, attention: [...state.attention, { id, ...rest }] };
  effects.push({ kind: "emit-attention", itemId: id });
  return next;
}

function replaceLane(state: ConductorState, lane: ConductorLaneState): ConductorState {
  return { ...state, lanes: { ...state.lanes, [lane.laneId]: lane } };
}

function maybeFinish(state: ConductorState, effects: ConductorEffect[], at: string): ConductorState {
  if (state.phase !== "running" && state.phase !== "halting") return state;
  const lanes = Object.values(state.lanes);
  if (state.mode === "policy" && lanes.length === 0) return state;
  if (state.mode === "program" && state.programDone !== true) return state;
  const laneIsFinishable = (lane: ConductorLaneState): boolean =>
    lane.status === "settled" || (state.phase === "halting" && lane.status === "quarantined");
  if (!lanes.every(laneIsFinishable)) return state;

  const gateFailed = lanes.filter(
    (lane) => lane.gate?.status === "failed" && lane.gate.failureClassification !== "baseline-red"
  ).length;
  const gateBaselineRed = lanes.filter(
    (lane) => lane.gate?.status === "failed" && lane.gate.failureClassification === "baseline-red"
  ).length;
  const outcome = state.phase === "halting" || state.programOutcome === "escalated" || gateFailed > 0
    ? "halted"
    : "completed";
  const succeeded = lanes.filter(
    (lane) => lane.runStatus === "succeeded"
      && (lane.gate?.status !== "failed" || lane.gate.failureClassification === "baseline-red")
  ).length;
  const quarantined = lanes.filter((lane) => lane.status === "quarantined").length;
  // Lanes whose durable hub completion reported anything but success (failed, blocked, cancelled).
  // Reported, never decisive: each one already raised `lane-failed` attention, and a fleet program
  // may branch on a failed lane and still complete, so this count does not change the outcome.
  const failed = lanes.filter((lane) => lane.runStatus !== undefined && lane.runStatus !== "succeeded").length;
  const haltReason = outcome === "halted" && state.phase !== "halting"
    ? state.escalationReason ?? (gateFailed > 0 ? `${gateFailed} lane gate failed` : undefined)
    : state.haltReason;
  let next: ConductorState = { ...state, phase: "finished", outcome, haltReason };
  next = pushAttention(next, effects, {
    kind: "completed",
    subject: state.group.fanOutGroupId,
    summary: `Fleet ${outcome}: ${succeeded}/${lanes.length} lanes succeeded${failed > 0 ? `, ${failed} failed` : ""}${quarantined > 0 ? `, ${quarantined} quarantined` : ""}${gateFailed > 0 ? `, ${gateFailed} gate failed` : ""}${gateBaselineRed > 0 ? `, ${gateBaselineRed} gate baseline-red` : ""}.`,
    at
  });
  effects.push({
    kind: "record-checkpoint",
    summary: `fleet-conductor ${outcome}`,
    body: {
      fanOutGroupId: state.group.fanOutGroupId,
      outcome,
      lanes: lanes.length,
      succeeded,
      failed,
      quarantined,
      gateFailed,
      ...(gateBaselineRed > 0 ? { gateBaselineRed } : {}),
      haltReason,
      ...(state.mode === "program"
        ? { mode: state.mode, programPath: state.programPath, programOutcome: state.programOutcome }
        : {})
    }
  });
  effects.push({ kind: "finish", outcome });
  return next;
}

function matchLaneAnswer(lane: ConductorLaneState, questionBody: string): ConductorAnswerRule | undefined {
  const trimmed = questionBody.trim();
  return lane.answers?.find((rule) => rule.questionEquals === trimmed);
}

function reduceQuestion(
  state: ConductorState,
  event: ConductorQuestionEvent,
  policy: ConductorPolicy,
  effects: ConductorEffect[]
): ConductorState {
  const lane = laneByTaskId(state, event.taskId);
  if (!lane) return state; // I1: not ours — never touch foreign dialogue.
  if (state.answeredMessageIds.includes(event.messageId)) return state;
  if (state.answerInFlightMessageIds.includes(event.messageId)) return state;
  if (hasOpenAttentionForMessage(state, event.messageId)) return state; // I2: prior escalation owns it.

  const rule = matchLaneAnswer(lane, event.body) ?? matchConductorAnswer(policy, event.body);
  if (rule) {
    effects.push({
      kind: "answer-question",
      messageId: event.messageId,
      taskId: event.taskId,
      answer: rule.answer,
      ownerOverride: true,
      conductorAnswered: true
    });
    return { ...state, answerInFlightMessageIds: [...state.answerInFlightMessageIds, event.messageId] };
  }
  return pushAttention(state, effects, {
    kind: "question",
    subject: event.messageId,
    laneId: lane.laneId,
    taskId: event.taskId,
    messageId: event.messageId,
    summary: event.body.length > 200 ? `${event.body.slice(0, 200)}…` : event.body,
    at: event.at
  });
}

/**
 * Fold one event into the state, producing follow-up effects for the shell.
 * Never throws on well-typed events: journal replay must survive any recorded
 * sequence, so unknown lanes/messages degrade to no-ops instead of errors.
 */
export function conductorReduce(state: ConductorState, event: ConductorEvent, policy: ConductorPolicy): ConductorReduceResult {
  const effects: ConductorEffect[] = [];
  let next = state;

  switch (event.kind) {
    case "program-declared": {
      if (state.phase !== "boot" || state.mode !== "policy") break;
      next = { ...state, mode: "program", programPath: event.programPath };
      break;
    }

    case "lanes-registered": {
      if (state.phase !== "boot") break;
      const lanes: Record<string, ConductorLaneState> = {};
      for (const seed of event.lanes) {
        if (lanes[seed.laneId]) continue; // first registration wins — deterministic.
        lanes[seed.laneId] = laneFromSeed(seed);
      }
      next = { ...state, phase: "running", lanes };
      effects.push({
        kind: "record-checkpoint",
        summary: "fleet-conductor started",
        body: { fanOutGroupId: state.group.fanOutGroupId, lanes: Object.keys(lanes).length }
      });
      break;
    }

    case "lanes-added": {
      if (state.phase !== "running") break;
      const lanes: Record<string, ConductorLaneState> = { ...state.lanes };
      for (const seed of event.lanes) {
        if (lanes[seed.laneId]) continue; // first registration wins, including terminal lanes.
        lanes[seed.laneId] = laneFromSeed(seed);
      }
      next = { ...state, lanes };
      break;
    }

    case "program-phase": {
      if (state.mode !== "program" || state.phase !== "running") break;
      next = { ...state, programPhase: event.name };
      effects.push({
        kind: "record-checkpoint",
        summary: `fleet-program phase: ${event.name}`,
        body: { programPath: state.programPath, phase: event.name }
      });
      break;
    }

    case "program-escalated": {
      if (state.mode !== "program" || (state.phase !== "running" && state.phase !== "halting")) break;
      if (state.programDone === true) break;
      next = {
        ...state,
        programDone: true,
        programOutcome: "escalated",
        escalationReason: event.reason
      };
      next = pushAttention(next, effects, {
        kind: "escalation",
        subject: event.reason.slice(0, 120),
        summary: `Fleet program escalated: ${event.reason}`,
        at: event.at
      });
      next = maybeFinish(next, effects, event.at);
      break;
    }

    case "program-finished": {
      if (state.mode !== "program" || (state.phase !== "running" && state.phase !== "halting")) break;
      if (state.programDone === true) break;
      next = {
        ...state,
        programDone: true,
        programOutcome: state.programOutcome ?? "completed"
      };
      next = maybeFinish(next, effects, event.at);
      break;
    }

    case "lane-spawned": {
      const lane = state.lanes[event.laneId];
      if (!lane || TERMINAL_LANE_STATUSES.has(lane.status)) break; // I4
      next = replaceLane(state, { ...lane, status: "spawned", spawnedAt: event.at });
      break;
    }

    case "question": {
      next = reduceQuestion(state, event, policy, effects);
      break;
    }

    case "question-resolved": {
      const attention = state.attention.map((item) =>
        item.messageId === event.messageId && !item.resolvedAt ? { ...item, resolvedAt: event.at } : item
      );
      next = {
        ...state,
        attention,
        answerInFlightMessageIds: state.answerInFlightMessageIds.filter((id) => id !== event.messageId),
        answeredMessageIds: state.answeredMessageIds.includes(event.messageId)
          ? state.answeredMessageIds
          : [...state.answeredMessageIds, event.messageId]
      };
      break;
    }

    case "attention-raised": {
      next = pushAttention(state, effects, {
        kind: event.attentionKind,
        subject: event.subject,
        ...(event.laneId ? { laneId: event.laneId } : {}),
        ...(event.taskId ? { taskId: event.taskId } : {}),
        ...(event.messageId ? { messageId: event.messageId } : {}),
        summary: event.summary,
        ...(event.outputTail ? { outputTail: event.outputTail } : {}),
        at: event.at
      });
      break;
    }

    case "answer-posted": {
      next = {
        ...state,
        answerInFlightMessageIds: state.answerInFlightMessageIds.filter((id) => id !== event.messageId),
        answeredMessageIds: state.answeredMessageIds.includes(event.messageId)
          ? state.answeredMessageIds
          : [...state.answeredMessageIds, event.messageId]
      };
      break;
    }

    case "answer-failed": {
      const withoutInFlight: ConductorState = {
        ...state,
        answerInFlightMessageIds: state.answerInFlightMessageIds.filter((id) => id !== event.messageId)
      };
      next = pushAttention(withoutInFlight, effects, {
        kind: "answer-error",
        subject: event.messageId,
        messageId: event.messageId,
        summary: `Declared answer failed to post: ${event.error}`,
        at: event.at
      });
      break;
    }

    case "completion": {
      const lane = laneByTaskId(state, event.taskId);
      if (!lane || lane.status === "settled") break; // I4; quarantine still awaits durable task truth.
      if (state.seenCompletionTaskIds.includes(event.taskId)) break;
      next = {
        ...state,
        seenCompletionTaskIds: [...state.seenCompletionTaskIds, event.taskId],
        attention: state.attention.map((item) =>
          item.kind === "quarantined" && item.laneId === lane.laneId && !item.resolvedAt
            ? { ...item, resolvedAt: event.at }
            : item
        )
      };

      const gateRule = policy.gates[lane.laneId] ?? lane.seedGate;
      if (event.runStatus === "succeeded" && gateRule && !lane.readOnly) {
        next = replaceLane(next, {
          ...lane,
          ...(event.laneMetrics ? { laneMetrics: event.laneMetrics } : {}),
          status: "settling-gate",
          runStatus: event.runStatus,
          gate: { command: gateRule.command, status: "pending" }
        });
        effects.push({
          kind: "run-gate",
          laneId: lane.laneId,
          command: gateRule.command,
          worktreePath: lane.worktreePath,
          timeoutMinutes: gateRule.timeoutMinutes
        });
        break;
      }

      next = replaceLane(next, {
        ...lane,
        status: "settled",
        runStatus: event.runStatus,
        settledAt: event.at,
        ...(event.laneMetrics ? { laneMetrics: event.laneMetrics } : {})
      });
      if (event.runStatus !== "succeeded") {
        next = pushAttention(next, effects, {
          kind: "lane-failed",
          subject: event.taskId,
          laneId: lane.laneId,
          taskId: event.taskId,
          summary: `Lane ${lane.laneId} settled ${event.runStatus} — read its completion report before re-spawning.`,
          at: event.at
        });
      }
      next = maybeFinish(next, effects, event.at);
      break;
    }
    case "lane-metrics-recorded": {
      const lane = state.lanes[event.laneId];
      if (!lane || lane.taskId !== event.taskId || lane.status !== "settled" || lane.laneMetrics) break;
      next = replaceLane(state, { ...lane, laneMetrics: event.laneMetrics });
      break;
    }


    case "stall": {
      const lane = laneByTaskId(state, event.taskId);
      if (!lane) break;
      // Only a lane believed live can stall; spawn-pending means a respawn is
      // already in flight and terminal lanes are done (I3/I4).
      if (lane.status !== "spawned" && lane.status !== "delegated") break;
      if (lane.respawnCount < policy.respawn.maxRespawns) {
        next = replaceLane(state, { ...lane, status: "spawn-pending", respawnCount: lane.respawnCount + 1 });
        effects.push({ kind: "respawn-lane", laneId: lane.laneId });
        break;
      }
      next = replaceLane(state, {
        ...lane,
        status: "quarantined",
        quarantineReason: `stalled (${event.stallKind}) after ${lane.respawnCount} respawns`
      });
      next = pushAttention(next, effects, {
        kind: "quarantined",
        subject: lane.laneId,
        laneId: lane.laneId,
        taskId: lane.taskId,
        summary: `Lane ${lane.laneId} quarantined: stalled (${event.stallKind}) after ${lane.respawnCount} respawns.`,
        at: event.at
      });
      next = maybeFinish(next, effects, event.at);
      break;
    }

    case "lane-overrun": {
      const lane = laneByTaskId(state, event.taskId);
      if (!lane || lane.laneId !== event.laneId) break;
      if (lane.status !== "spawned" && lane.status !== "delegated") break;
      const elapsedMs = Date.parse(event.at) - Date.parse(event.spawnedAt);
      const limitMinutes = typeof event.limitMinutes === "number" && Number.isFinite(event.limitMinutes) ? event.limitMinutes : 0;
      const observedMinutes = Number.isFinite(elapsedMs) && elapsedMs >= 0
        ? Math.floor(elapsedMs / 60_000)
        : limitMinutes;
      const quarantineReason =
        `runtime ceiling exceeded after ${observedMinutes} ${Math.abs(observedMinutes) === 1 ? "minute" : "minutes"} ` +
        `(limit ${limitMinutes} ${Math.abs(limitMinutes) === 1 ? "minute" : "minutes"})`;
      next = replaceLane(state, {
        ...lane,
        status: "quarantined",
        quarantineReason
      });
      next = pushAttention(next, effects, {
        kind: "quarantined",
        subject: lane.laneId,
        laneId: lane.laneId,
        taskId: lane.taskId,
        summary: `Lane ${lane.laneId} quarantined: ${quarantineReason}.`,
        at: event.at
      });
      next = maybeFinish(next, effects, event.at);
      break;
    }

    case "terminal-stall-ignored": {
      // Durable hub truth was checked by the shell before a stall action. The
      // paired completion event owns the state transition; this additive event
      // exists so the journal says why no respawn/quarantine followed.
      break;
    }

    case "respawn-deferred": {
      const lane = state.lanes[event.laneId];
      if (!lane || lane.status !== "spawn-pending") break;
      next = replaceLane(state, { ...lane, status: lane.spawnedAt ? "spawned" : "delegated" });
      break;
    }

    case "respawn-failed": {
      const lane = state.lanes[event.laneId];
      if (!lane || TERMINAL_LANE_STATUSES.has(lane.status)) break;
      next = replaceLane(state, { ...lane, status: "quarantined", quarantineReason: `respawn failed: ${event.error}` });
      next = pushAttention(next, effects, {
        kind: "quarantined",
        subject: lane.laneId,
        laneId: lane.laneId,
        taskId: lane.taskId,
        summary: `Lane ${lane.laneId} quarantined: respawn failed (${event.error}).`,
        at: event.at
      });
      next = maybeFinish(next, effects, event.at);
      break;
    }

    case "gate-baseline-recorded": {
      const command = policy.gates[event.laneId]?.command;
      const lane = state.lanes[event.laneId];
      // Startup records policy-bound baselines before registering lanes; an existing
      // terminal lane must still ignore a late baseline event.
      if (!command || (lane && TERMINAL_LANE_STATUSES.has(lane.status))) break;
      next = {
        ...state,
        gateBaselines: {
          ...(state.gateBaselines ?? {}),
          [event.laneId]: {
            laneId: event.laneId,
            command,
            recordedAt: event.at,
            exitCode: event.exitCode,
            ...(event.outputTail ? { outputTail: event.outputTail } : {})
          }
        }
      };
      break;
    }

    case "gate-started": {
      const lane = state.lanes[event.laneId];
      if (!lane?.gate || lane.status !== "settling-gate") break;
      next = replaceLane(state, { ...lane, gate: { ...lane.gate, status: "running" } });
      break;
    }

    case "gate-finished": {
      const lane = state.lanes[event.laneId];
      if (!lane?.gate || lane.status !== "settling-gate") break;
      const passed = event.exitCode === 0;
      const baseline = state.gateBaselines?.[lane.laneId];
      const failureClassification = classifyConductorGateFailure({
        exitCode: event.exitCode,
        ...(baseline ? { baseline } : {}),
        ...(event.outputTail ? { outputTail: event.outputTail } : {})
      });
      next = replaceLane(state, {
        ...lane,
        status: "settled",
        settledAt: event.at,
        gate: {
          ...lane.gate,
          status: passed ? "passed" : "failed",
          exitCode: event.exitCode,
          ...(!passed && event.outputTail ? { outputTail: event.outputTail } : {}),
          ...(!passed ? { failureClassification } : {}),
          ...(!passed && baseline ? { baseline } : {})
        }
      });
      if (!passed) {
        next = pushAttention(next, effects, {
          kind: "gate-failed",
          subject: lane.laneId,
          laneId: lane.laneId,
          taskId: lane.taskId,
          summary: `Lane ${lane.laneId} gate exited ${event.exitCode}: ${lane.gate.command}`,
          ...(event.outputTail ? { outputTail: event.outputTail } : {}),
          failureClassification,
          ...(baseline ? { baseline } : {}),
          at: event.at
        });
      }
      next = maybeFinish(next, effects, event.at);
      break;
    }

    case "cursor-advanced": {
      next = { ...state, sinceTime: event.sinceTime };
      break;
    }

    case "halt-ignored":
      break;

    case "halt-requested": {
      if (state.phase === "finished") break;
      next = { ...state, phase: "halting", haltReason: event.reason };
      next = maybeFinish(next, effects, event.at);
      break;
    }
  }

  return { state: next, effects };
}
