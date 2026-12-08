// Fleet Conductor pure core (ADR codex-fleet-conductor.v2, P0): policy parsing,
// the deterministic state machine, and the crash-safe journal codec. The
// process shell (realtime subscription, spawning, hub writes) lives in apps/cli.
export {
  CONDUCTOR_MAX_ANSWER_CHARS,
  CONDUCTOR_MAX_ANSWER_RULES,
  CONDUCTOR_MAX_GATE_COMMAND_CHARS,
  CONDUCTOR_MAX_RESPAWNS_CAP,
  matchConductorAnswer,
  parseConductorPolicy
} from "./policy.js";
export { conductorReduce, createInitialConductorState } from "./reducer.js";
export { classifyConductorStartup } from "./startup.js";
export {
  decodeConductorJournalLine,
  encodeConductorJournalEntry,
  replayConductorJournal
} from "./journal.js";
export {
  buildProgramCallCache,
  CONDUCTOR_MAX_LANE_ANSWER_RULES,
  CONDUCTOR_MAX_LANE_SEEDS_PER_BATCH,
  hashProgramCallSpec,
  validateConductorLaneSeeds
} from "./program-call.js";
export type {
  ConductorAnswerRule,
  ConductorAttentionItem,
  ConductorAttentionKind,
  ConductorEffect,
  ConductorEvent,
  ConductorHaltDisposition,
  ConductorGateOutputTail,
  ConductorGateRule,
  ConductorGroupRef,
  ConductorJournalEntry,
  ConductorJournalReplay,
  ConductorLaneGateState,
  ConductorLaneMetrics,
  ConductorLaneSeed,
  ConductorLaneState,
  ConductorLaneStatus,
  ConductorOutcome,
  ConductorPhase,
  ConductorPolicy,
  ConductorPolicyInput,
  ConductorOperatorAttestation,
  ConductorQuestionEvent,
  ConductorReduceResult,
  ConductorRespawnPolicy,
  ConductorState
} from "./types.js";
export type { ConductorStartupDecision } from "./startup.js";
export type { ProgramCallCache, ProgramCallRecord } from "./program-call.js";
