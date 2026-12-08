import { createHash } from "node:crypto";

import { decodeConductorJournalLine } from "./journal.js";
import { CONDUCTOR_MAX_ANSWER_CHARS, CONDUCTOR_MAX_GATE_COMMAND_CHARS } from "./policy.js";
import type { ConductorJournalEntry, ConductorLaneSeed } from "./types.js";

export interface ProgramCallRecord {
  callIndex: number;
  callKind: "lane" | "gate" | "report" | "integrate";
  specHash: string;
  started: boolean;
  finished: boolean;
  laneId?: string;
  taskId?: string;
  result?: unknown;
  error?: string;
}

export interface ProgramCallCache {
  calls: Map<number, ProgramCallRecord>;
  warnings: string[];
}

type ProgramCallJournalEntry = Extract<ConductorJournalEntry, { kind: "program-call" }>;

export const CONDUCTOR_MAX_LANE_SEEDS_PER_BATCH = 32;
export const CONDUCTOR_MAX_LANE_ANSWER_RULES = 20;

export function buildProgramCallCache(lines: readonly string[]): ProgramCallCache {
  const calls = new Map<number, ProgramCallRecord>();
  const warnings: string[] = [];

  for (const line of lines) {
    const entry = decodeConductorJournalLine(line);
    if (entry?.kind !== "program-call") continue;
    const existing = calls.get(entry.callIndex);

    if (entry.status === "started") {
      calls.set(entry.callIndex, mergeStartedProgramCall(existing, entry));
      continue;
    }

    if (existing?.finished === true) {
      warnings.push(`program-call ${entry.callIndex}: duplicate finished entry ignored`);
      continue;
    }
    if (!existing?.started) {
      warnings.push(`program-call ${entry.callIndex}: finished without a started entry`);
    }
    calls.set(entry.callIndex, mergeFinishedProgramCall(existing, entry));
  }

  return { calls, warnings };
}

function mergeStartedProgramCall(existing: ProgramCallRecord | undefined, entry: ProgramCallJournalEntry): ProgramCallRecord {
  const base: ProgramCallRecord = existing ?? {
    callIndex: entry.callIndex,
    callKind: entry.callKind,
    specHash: entry.specHash,
    started: false,
    finished: false
  };
  return {
    ...base,
    started: true,
    laneId: base.laneId ?? entry.laneId,
    taskId: base.taskId ?? entry.taskId
  };
}

function mergeFinishedProgramCall(existing: ProgramCallRecord | undefined, entry: ProgramCallJournalEntry): ProgramCallRecord {
  return {
    ...(existing ?? {
      callIndex: entry.callIndex,
      callKind: entry.callKind,
      specHash: entry.specHash,
      started: false,
      finished: false
    }),
    callKind: entry.callKind,
    specHash: entry.specHash,
    finished: true,
    laneId: entry.laneId ?? existing?.laneId,
    taskId: entry.taskId ?? existing?.taskId,
    result: entry.result,
    error: entry.error
  };
}

export function hashProgramCallSpec(spec: unknown): string {
  const stable = stableForJson(spec);
  return createHash("sha256").update(JSON.stringify(stable) ?? "undefined").digest("hex");
}

function stableForJson(value: unknown): unknown {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stableForJson(item));

  const withToJson = value as { toJSON?: () => unknown };
  if (typeof withToJson.toJSON === "function") return stableForJson(withToJson.toJSON());

  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const stableValue = stableForJson(record[key]);
    if (stableValue !== undefined) sorted[key] = stableValue;
  }
  return sorted;
}

export function validateConductorLaneSeeds(lanes: readonly ConductorLaneSeed[]): void {
  if (lanes.length > CONDUCTOR_MAX_LANE_SEEDS_PER_BATCH) {
    throw new Error(`Conductor lane seeds exceeds ${CONDUCTOR_MAX_LANE_SEEDS_PER_BATCH} lanes per batch.`);
  }
  lanes.forEach((lane, laneIndex) => {
    validateRequiredString(lane.laneId, `lane seeds[${laneIndex}].laneId`, Number.POSITIVE_INFINITY);
    validateRequiredString(lane.taskId, `lane seeds[${laneIndex}].taskId`, Number.POSITIVE_INFINITY);
    if (lane.answers !== undefined) {
      if (lane.answers.length > CONDUCTOR_MAX_LANE_ANSWER_RULES) {
        throw new Error(`Conductor lane seeds[${laneIndex}].answers exceeds ${CONDUCTOR_MAX_LANE_ANSWER_RULES} rules.`);
      }
      lane.answers.forEach((rule, ruleIndex) => {
        validateRequiredString(
          rule.questionEquals,
          `lane seeds[${laneIndex}].answers[${ruleIndex}].questionEquals`,
          CONDUCTOR_MAX_ANSWER_CHARS
        );
        validateRequiredString(
          rule.answer,
          `lane seeds[${laneIndex}].answers[${ruleIndex}].answer`,
          CONDUCTOR_MAX_ANSWER_CHARS
        );
      });
    }
    if (lane.gate !== undefined) {
      validateRequiredString(lane.gate.command, `lane seeds[${laneIndex}].gate.command`, CONDUCTOR_MAX_GATE_COMMAND_CHARS);
    }
  });
}

function validateRequiredString(value: unknown, label: string, maxChars: number): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Conductor ${label} must be a non-empty string.`);
  }
  if (value.length > maxChars) {
    throw new Error(`Conductor ${label} exceeds ${maxChars} characters.`);
  }
}
