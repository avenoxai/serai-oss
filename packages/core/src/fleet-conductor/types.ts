import type { ReceiptUsageReport, UUID } from "../types.js";

// ---------------------------------------------------------------------------
// Fleet Conductor core (ADR codex-fleet-conductor.v2, P0).
//
// The conductor is a deterministic supervisor for one fleet fan-out: it absorbs
// the mechanical loops (watch, respawn, declared answers, gates, collection)
// and escalates everything that needs reasoning. This module is the PURE core:
// a state machine (`conductorReduce`) that consumes events and emits effects,
// plus the journal codec that makes the process crash-safe and resumable.
//
// Division of intelligence (binding, from the ADR):
//   - the reducer executes DECLARATIONS (policy) — it never improvises;
//   - anything outside the declared space becomes an attention item;
//   - all hub writes happen in the shell (apps/cli) via existing governed
//     primitives, so every conductor action is receipt-audited like any agent's.
//
// Purity contract: no clocks, no randomness, no IO. Every event carries its
// own `at` timestamp; attention ids derive from event identity. Replaying the
// same event sequence MUST fold to a deep-equal state — resume depends on it.
// ---------------------------------------------------------------------------

/** Scope + identity of the fan-out this conductor supervises. */
export interface ConductorGroupRef {
  fanOutGroupId: string;
  workspaceId: UUID;
  projectId?: UUID;
  /** The orchestrator actor the lanes were delegated by (watch + answer identity). */
  actorId: UUID;
  surface: string;
  /** Parent run minted by delegate-batch — checkpoint events land on its timeline. */
  parentRunId?: UUID;
}

/** One lane the conductor tracks, seeded from the fleet manifest after delegate-batch. */
export interface ConductorLaneSeed {
  laneId: string;
  taskId: UUID;
  runId?: UUID;
  worktreePath?: string;
  /** Read-only lanes never gate and never block completion on verification. */
  readOnly?: boolean;
  /** Program phase label this lane belongs to (display/journal only). */
  programPhase?: string;
  /** Per-lane declared answer table, checked before the policy table. */
  answers?: ConductorAnswerRule[];
  /** Per-lane completion gate, used when policy.gates has no entry for this laneId. */
  gate?: ConductorGateRule;
}

export type ConductorLaneStatus =
  | "delegated"
  | "spawn-pending"
  | "spawned"
  | "settling-gate"
  | "settled"
  | "quarantined";

export type ConductorGateFailureClassification = "baseline-red" | "lane-red";

export interface ConductorLaneGateState {
  command: string;
  status: "pending" | "running" | "passed" | "failed";
  exitCode?: number;
  /** Redacted, bounded combined stdout/stderr tail. Omitted for passing gates. */
  outputTail?: ConductorGateOutputTail;
  /**
   * A red gate is attributed to the lane only when its failure differs from the
   * pre-lane baseline. Older journals omit the classification.
   */
  failureClassification?: ConductorGateFailureClassification;
  /** Baseline result used for the failure attribution. */
  baseline?: ConductorGateBaselineState;
}

export interface ConductorGateOutputTail {
  text: string;
  /** True when bytes were discarded from the front of the combined output. */
  truncated: boolean;
}

/** Result of running one declared lane gate in the untouched main checkout. */
export interface ConductorGateBaselineState {
  laneId: string;
  command: string;
  recordedAt: string;
  exitCode: number;
  outputTail?: ConductorGateOutputTail;
}

/**
 * Usage evidence captured from a lane's provider output immediately before the
 * conductor reaps it. `unavailable` is an explicit observation, never a
 * synthetic zero-cost report.
 */
export interface ConductorLaneMetrics {
  usage: ReceiptUsageReport | "unavailable";
  source: string;
  recordedAt: string;
  /** Receipt whose metadata.usage exposes observed usage to the ROI reader. */
  receiptId?: UUID;
}

export interface ConductorLaneState {
  laneId: string;
  taskId: UUID;
  runId?: UUID;
  worktreePath?: string;
  readOnly: boolean;
  programPhase?: string;
  answers?: ConductorAnswerRule[];
  seedGate?: ConductorGateRule;
  status: ConductorLaneStatus;
  /** Terminal hub status once the lane's task settled. */
  runStatus?: "succeeded" | "failed" | "blocked" | "cancelled";
  /** Respawns REQUESTED by the reducer (the shell's manifest count may lag by in-flight ones). */
  respawnCount: number;
  spawnedAt?: string;
  settledAt?: string;
  quarantineReason?: string;
  /** Additive reap-time telemetry; older journals and manifests omit it. */
  laneMetrics?: ConductorLaneMetrics;
  gate?: ConductorLaneGateState;
}

export type ConductorAttentionKind =
  | "question"
  | "lane-failed"
  | "gate-failed"
  | "quarantined"
  | "answer-error"
  | "escalation"
  | "lane-uncommitted-work-kill-suppressed"
  // A clean lane whose combined log is STILL GROWING at finish time: the process is
  // provably alive (likely printing its final report), so the terminal kill is
  // withheld the same way an uncommitted worktree withholds it.
  | "lane-still-writing-kill-suppressed"
  | "lane-liveness-suspect"
  | "completed-but-unintegrated"
  | "completed";

/**
 * A genuine decision for the orchestrator. Attention items are the conductor's
 * ONLY escalation channel: `fleet attend` displays them in shared urgency/age/ID order. Question
 * items resolve automatically when the underlying question resolves; the rest
 * stay open — resolving them is orchestrator work outside the conductor.
 */
export interface ConductorAttentionItem {
  /** Deterministic: `${kind}:${messageId ?? taskId ?? laneId ?? fanOutGroupId}`. */
  id: string;
  kind: ConductorAttentionKind;
  laneId?: string;
  taskId?: UUID;
  messageId?: UUID;
  summary: string;
  /** Failure diagnostic copied from the gate event for fleet attend. */
  outputTail?: ConductorGateOutputTail;
  /** Failure attribution copied from the reducer's baseline comparison. */
  failureClassification?: ConductorGateFailureClassification;
  /** Baseline result used for the failure attribution. */
  baseline?: ConductorGateBaselineState;
  at: string;
  resolvedAt?: string;
}

export type ConductorPhase = "boot" | "running" | "halting" | "finished";
export type ConductorOutcome = "completed" | "halted";

export interface ConductorState {
  version: 1;
  group: ConductorGroupRef;
  phase: ConductorPhase;
  /** "policy" = P0 behavior (default). "program" = a fleet program drives lifecycle. */
  mode: "policy" | "program";
  /** Repo-relative program module path (program mode only). */
  programPath?: string;
  /** Latest phase(name) announced by the program. */
  programPhase?: string;
  /** True once the program function has returned or escalated. */
  programDone?: boolean;
  programOutcome?: "completed" | "escalated";
  escalationReason?: string;
  outcome?: ConductorOutcome;
  haltReason?: string;
  lanes: Record<string, ConductorLaneState>;
  /** laneId → pre-lane gate result. Additive so journals predating baselines still replay. */
  gateBaselines?: Record<string, ConductorGateBaselineState>;
  attention: ConductorAttentionItem[];
  /** Questions already answered (or self-resolved) — double-answer guard. */
  answeredMessageIds: string[];
  /** Questions whose declared answer is dispatched but not yet confirmed posted. */
  answerInFlightMessageIds: string[];
  /** Completions already consumed — the watch re-lists settled tasks across ticks. */
  seenCompletionTaskIds: string[];
  /** Next all-tasks watch cursor the shell should pass (from the latest hub signal). */
  sinceTime?: string;
}

// --- events (shell → reducer) ----------------------------------------------
// Every event carries `at` (ISO). The shell is the only clock.

export interface ConductorQuestionEvent {
  kind: "question";
  at: string;
  taskId: UUID;
  messageId: UUID;
  /** Trimmed question body — the answer table matches against this, exactly. */
  body: string;
  options?: string[];
  proposedDefault?: string;
  expiresAt?: string;
}

export type ConductorHaltDisposition = "obeyed" | "ignored:predates-generation" | "ignored:unparseable";

export type ConductorEvent =
  | { kind: "program-declared"; at: string; programPath: string }
  | { kind: "lanes-registered"; at: string; lanes: ConductorLaneSeed[] }
  | { kind: "lanes-added"; at: string; lanes: ConductorLaneSeed[] }
  | { kind: "program-phase"; at: string; name: string }
  | { kind: "program-escalated"; at: string; reason: string }
  | { kind: "program-finished"; at: string }
  | { kind: "lane-spawned"; at: string; laneId: string; pid?: number }
  | ConductorQuestionEvent
  | { kind: "question-resolved"; at: string; messageId: UUID }
  | {
      kind: "attention-raised";
      at: string;
      attentionKind: ConductorAttentionKind;
      subject: string;
      laneId?: string;
      taskId?: UUID;
      messageId?: UUID;
      summary: string;
      outputTail?: ConductorGateOutputTail;
    }
  | { kind: "answer-posted"; at: string; messageId: UUID }
  | { kind: "answer-failed"; at: string; messageId: UUID; error: string }
  | {
      kind: "completion";
      at: string;
      taskId: UUID;
      runStatus: "succeeded" | "failed" | "blocked" | "cancelled";
      safeResult?: Record<string, unknown>;
      resultReceiptId?: UUID;
      /** May already be present when task metadata was enriched before replay. */
      laneMetrics?: ConductorLaneMetrics;
    }
  | { kind: "lane-metrics-recorded"; at: string; laneId: string; taskId: UUID; laneMetrics: ConductorLaneMetrics }
  | { kind: "stall"; at: string; taskId: UUID; stallKind: "never-checked-in" | "silent"; stalledSince: string }
  | { kind: "lane-overrun"; at: string; taskId: UUID; laneId: string; spawnedAt: string; limitMinutes: number }
  | {
      kind: "terminal-stall-ignored";
      at: string;
      taskId: UUID;
      runStatus: "succeeded" | "failed" | "blocked" | "cancelled";
      attemptedAction: "respawn" | "quarantine";
    }
  | { kind: "respawn-deferred"; at: string; laneId: string; reason: string }
  | { kind: "respawn-failed"; at: string; laneId: string; error: string }
  | { kind: "gate-started"; at: string; laneId: string }
  | {
      kind: "gate-baseline-recorded";
      at: string;
      laneId: string;
      exitCode: number;
      outputTail?: ConductorGateOutputTail;
    }
  | {
      kind: "gate-finished";
      at: string;
      laneId: string;
      exitCode: number;
      /** Additive: older journals omit this field and still replay cleanly. */
      outputTail?: ConductorGateOutputTail;
    }
  | { kind: "cursor-advanced"; at: string; sinceTime: string }
  | {
      kind: "halt-ignored";
      at: string;
      requestedAt: string;
      reason: string;
      disposition: ConductorHaltDisposition;
    }
  | { kind: "halt-requested"; at: string; reason: string };

// --- effects (reducer → shell) ----------------------------------------------
// Effects are INSTRUCTIONS, not records: the shell executes them through the
// existing governed CLI/core primitives and feeds the outcome back as events.
// On journal replay the shell MUST suppress execution and reconcile from state.

export type ConductorEffect =
  | {
      kind: "answer-question";
      messageId: UUID;
      taskId: UUID;
      answer: string;
      /** Always true: solo-operator fleets share one owner; recorded on the receipt. */
      ownerOverride: true;
      /** Receipt metadata marker distinguishing conductor answers from human ones. */
      conductorAnswered: true;
    }
  | { kind: "respawn-lane"; laneId: string }
  | { kind: "terminate-lane"; laneId: string }
  | { kind: "run-gate"; laneId: string; command: string; worktreePath?: string; timeoutMinutes?: number }
  | { kind: "emit-attention"; itemId: string }
  | { kind: "record-checkpoint"; summary: string; body: Record<string, unknown> }
  | { kind: "finish"; outcome: ConductorOutcome };

export interface ConductorReduceResult {
  state: ConductorState;
  effects: ConductorEffect[];
}

// --- policy ------------------------------------------------------------------

export interface ConductorRespawnPolicy {
  /** Respawns per lane before quarantine. Hard cap enforced at parse time. */
  maxRespawns: number;
}

export interface ConductorAnswerRule {
  /**
   * EXACT match (after trim) against the question body. Deliberately brittle:
   * a near-miss must escalate, never fuzzy-match — the answer table is a
   * declaration, not a model.
   */
  questionEquals: string;
  answer: string;
}

export interface ConductorGateRule {
  /** Shell command run in the lane worktree after the lane settles succeeded. */
  command: string;
  timeoutMinutes?: number;
}

export interface ConductorOperatorAttestation {
  by: string;
  reason: string;
}

export interface ConductorPolicy {
  respawn: ConductorRespawnPolicy;
  answers: ConductorAnswerRule[];
  /** laneId → gate. Gates run only for succeeded, writable lanes. */
  gates: Record<string, ConductorGateRule>;
  /**
   * Maximum per-lane gate commands running at once across this conductor.
   * The parser supplies a default of 1; optionality preserves hand-authored v1 policies.
   */
  gateConcurrency?: number;
  /** Poll fallback cadence when realtime is quiet (seconds). */
  pollFallbackSeconds: number;
  /**
   * Cadence of the authoritative all-lanes task-terminality reconcile (seconds).
   * The finish decision must not depend on the event watch alone: a store outage
   * or a hydration window that never re-lists a settled task leaves a fully
   * terminal fleet watched forever (BL-1743). Omitted means the shell derives a
   * cadence from `pollFallbackSeconds` — the reconcile is never off.
   */
  finishReconcileSeconds?: number;
  /**
   * Absolute wall-clock ceiling for ONE conductor generation, in hours. On expiry
   * the conductor journals a loud checkpoint naming every non-terminal lane,
   * terminates residual lane processes and finishes halted. Omitted means the
   * shell applies its own default — a conductor is never unbounded.
   */
  maxConductorHours?: number;
  /** Maximum concurrently spawned local lanes. Defaults to the manifest resource budget. */
  maxConcurrentLanes?: number;
  /** Passed through to the hub watch: no-hub-contact stall threshold. */
  checkinTimeoutMinutes: number;
  /** Local combined stdout+stderr no-growth threshold. */
  logStallMinutes: number;
  /** Passed through to the hub watch: post-contact silence threshold. Off when omitted. */
  silenceTimeoutMinutes?: number;
  /** Hard per-lane wall-clock ceiling in minutes, measured from spawn. Off when omitted. */
  maxLaneMinutes?: number;
  /** Human authorization required before any permission-skipped launch template may spawn. */
  operatorAttestation?: ConductorOperatorAttestation;
}

/** Loose input shape accepted from a policy JSON file; normalized by `parseConductorPolicy`. */
export interface ConductorPolicyInput {
  respawn?: Partial<ConductorRespawnPolicy>;
  answers?: Array<Partial<ConductorAnswerRule>>;
  gates?: Record<string, Partial<ConductorGateRule>>;
  gateConcurrency?: number;
  pollFallbackSeconds?: number;
  finishReconcileSeconds?: number;
  maxConductorHours?: number;
  maxConcurrentLanes?: number;
  checkinTimeoutMinutes?: number;
  logStallMinutes?: number;
  silenceTimeoutMinutes?: number;
  maxLaneMinutes?: number;
  operatorAttestation?: Partial<ConductorOperatorAttestation>;
}

// --- journal -----------------------------------------------------------------

/**
 * Journal doctrine (matches the manifest's): local supervision state, ignored
 * by git, reconstructable in principle from hub rows + process metadata. The
 * journal is the conductor's ONLY durable memory — `resume` folds it back into
 * state, so entries are events-first (effects/results are audit color, never
 * replayed).
 */
export type ConductorJournalEntry =
  | {
      v: 1;
      kind: "meta";
      at: string;
      /** Human-legible daemon generation label; never an ownership token. */
      generation?: number;
      group: ConductorGroupRef;
      policy: ConductorPolicy;
      manifestPath: string;
    }
  | {
      v: 1;
      kind: "generation";
      at: string;
      /** Human-legible daemon generation label; never an ownership token. */
      generation: number;
      /** Durable identity paired with the generation label and pidfile owner. */
      startedAt: string;
    }
  | { v: 1; kind: "event"; at: string; event: ConductorEvent }
  | { v: 1; kind: "effect"; at: string; effect: ConductorEffect }
  | { v: 1; kind: "effect-result"; at: string; effectKind: ConductorEffect["kind"]; ok: boolean; detail?: string }
  | {
      v: 1;
      kind: "program-call";
      at: string;
      /** 0-based, assigned synchronously at invocation. */
      callIndex: number;
      callKind: "lane" | "gate" | "report" | "integrate";
      specHash: string;
      status: "started" | "finished";
      laneId?: string;
      taskId?: string;
      /** Finished only; JSON-serializable. */
      result?: unknown;
      /** Finished-with-failure. */
      error?: string;
    };

export interface ConductorJournalReplay {
  meta?: Extract<ConductorJournalEntry, { kind: "meta" }>;
  state?: ConductorState;
  /** Events folded (meta/effect lines excluded). */
  eventCount: number;
  /** Non-fatal anomalies: corrupt tail line, unknown versions, events before meta. */
  warnings: string[];
}
