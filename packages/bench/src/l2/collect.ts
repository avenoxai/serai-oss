import type { BenchExperimentEventRecord, WorkspaceTuningProvenance } from "@serai/core";
import type {
  L2ArmSpec,
  L2ArmTuningOverrideMetadata,
  L2CellAssignment,
  L2CellOutcome,
  L2MeasuredSetup,
  L2StyleExperimentSpec,
  L2TaskSpec
} from "./types.js";

export interface L2OutcomeInput {
  assignment: L2CellAssignment;
  task: L2TaskSpec;
  outcome: L2CellOutcome["outcome"];
  success: boolean;
  markerUsed?: boolean;
  groundTruthReadObserved?: boolean | null;
  agentUsage?: L2CellOutcome["agentUsage"];
  styleApplication?: L2CellOutcome["styleApplication"];
  fidelityJudge?: L2CellOutcome["fidelityJudge"];
  ktokInjectedUncached?: number;
  ktokInjectedCached?: number;
  tokenAccounting?: L2CellOutcome["tokenAccounting"];
  durationMs: number;
  retried: boolean;
  evidence?: string[];
  traceRefs?: string[];
}

export interface L2ExperimentEventInput {
  outcome: L2CellOutcome;
  workspaceId: string;
  projectId?: string;
  runId: string;
  adapter: string;
  battery: string;
  /** Content identity computed when the run collects this event. */
  batteryDigest?: string;
  seed: number;
  scorerVersion: string;
  codeVersion: string;
  tuningVersion: string;
  /**
   * Where `tuningVersion` came from for a hub arm: the workspace read that produced it (override
   * row, default-with-no-override) and its effective content hash. Absent for hub-off, which runs
   * no tuning.
   */
  tuningProvenance?: WorkspaceTuningProvenance;
  armTuningOverride?: L2ArmTuningOverrideMetadata;
  /** Durable variant provenance used by report/rescore consumers. */
  armSpec?: L2ArmSpec;
  styleExperiment?: L2StyleExperimentSpec;
  /** HUBREV-P1 F8: the measured configuration, so `bench-l2 report` can pin it on replay. */
  measuredSetup?: L2MeasuredSetup;
  expectedArmCells: number;
  at: string;
  completedAt: string;
  idFactory?: () => string;
}

export interface L2ExperimentEventStore {
  appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void>;
}

function successForOutcome(outcome: L2CellOutcome["outcome"]): boolean {
  return outcome === "success";
}

export function buildL2CellOutcome(input: L2OutcomeInput): L2CellOutcome {
  const expectedSuccess = successForOutcome(input.outcome);
  if (input.success !== expectedSuccess) {
    throw new Error(`L2 outcome/success mismatch: outcome "${input.outcome}" requires success=${expectedSuccess}`);
  }
  return {
    cellId: input.assignment.cellId,
    taskId: input.task.taskId,
    family: input.task.family,
    stratum: input.task.stratum,
    arm: input.assignment.arm,
    rep: input.assignment.rep,
    outcome: input.outcome,
    success: expectedSuccess,
    markerUsed: input.markerUsed,
    groundTruthReadObserved: input.groundTruthReadObserved ?? null,
    agentUsage: input.agentUsage,
    styleApplication: input.styleApplication,
    fidelityJudge: input.fidelityJudge,
    ktokInjectedUncached: input.ktokInjectedUncached,
    ktokInjectedCached: input.ktokInjectedCached,
    tokenAccounting: input.tokenAccounting,
    durationMs: input.durationMs,
    retried: input.retried,
    evidence: input.evidence ?? [],
    traceRefs: input.traceRefs
  };
}

export function buildL2ExperimentEvent(input: L2ExperimentEventInput): BenchExperimentEventRecord {
  return {
    // A retry after an ambiguous store timeout must address the same durable row.
    // Supabase converts this stable logical id to a deterministic UUID, while the
    // in-memory and JSONL stores de-duplicate the string directly.
    id: input.idFactory?.() ?? `l2-event:${input.runId}:${input.outcome.cellId}`,
    at: input.at,
    completedAt: input.completedAt,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    adapter: input.adapter,
    battery: input.battery,
    codeVersion: input.codeVersion,
    tuningVersion: input.tuningVersion,
    runStatus: "completed",
    expectedArmCells: input.expectedArmCells,
    scenarioId: input.outcome.taskId,
    // The durable sidecar stores this as text and preserves the runtime value.
    // Core's legacy event interface still narrows the field to the original
    // three ids; keep the compatibility cast local because this lane is forbidden
    // from changing packages/core while the bench arm space is intentionally wider.
    arm: input.outcome.arm as BenchExperimentEventRecord["arm"],
    scorerVersion: input.scorerVersion,
    seed: String(input.seed),
    traceRefs: input.outcome.traceRefs,
    metadata: {
      cellId: input.outcome.cellId,
      rep: input.outcome.rep,
      outcome: input.outcome.outcome,
      success: input.outcome.success,
      markerUsed: input.outcome.markerUsed,
      groundTruthReadObserved: input.outcome.groundTruthReadObserved,
      agentUsage: input.outcome.agentUsage,
      styleApplication: input.outcome.styleApplication,
      fidelityJudge: input.outcome.fidelityJudge,
      ktokInjectedUncached: input.outcome.ktokInjectedUncached,
      ktokInjectedCached: input.outcome.ktokInjectedCached,
      tokenAccounting: input.outcome.tokenAccounting,
      durationMs: input.outcome.durationMs,
      retried: input.outcome.retried,
      evidence: input.outcome.evidence,
      ...(input.outcome.seedDelivery ? { seedDelivery: input.outcome.seedDelivery } : {}),
      ...(input.outcome.promptDelivery ? { promptDelivery: input.outcome.promptDelivery } : {}),
      ...(input.batteryDigest ? { batteryDigest: input.batteryDigest } : {}),
      ...(input.tuningProvenance ? { tuningProvenance: input.tuningProvenance } : {}),
      armTuningOverride: input.armTuningOverride,
      armSpec: input.armSpec,
      styleExperiment: input.styleExperiment,
      ...(input.measuredSetup ? { measuredSetup: input.measuredSetup } : {})
    }
  };
}

export async function appendL2ExperimentEvent(store: L2ExperimentEventStore, input: L2ExperimentEventInput): Promise<BenchExperimentEventRecord> {
  const record = buildL2ExperimentEvent(input);
  await store.appendBenchExperimentEvents([record]);
  return record;
}
