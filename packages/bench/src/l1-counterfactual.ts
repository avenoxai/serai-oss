import { readFileSync } from "node:fs";
import {
  buildContextFrame,
  clearRetrievalCache,
  createBufferingBenchTraceCollector,
  createDemoDataset,
  type AgentSurface,
  type BenchTraceRecord,
  type ContextBundleInput,
  type HubDataset,
  type HubTuning,
  type RetrievalSourceKind,
  type RetrievalUsageRecord,
  type SkillUsageRecord,
  type ToolCallReceipt
} from "@serai/core";
import { createCycleComparator, type CycleComparatorArtifact } from "./comparator.js";
import { computeL1Metrics, type BenchL1Metrics, type BenchSessionBundle } from "./l1.js";
import { withFrozenClock } from "./micro/clock.js";
import type { BenchDatasetOverlay, BenchScenarioRequest } from "./types.js";

const DEMO_DEFAULTS = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex"
} as const;

type L1CounterfactualContextInput = ContextBundleInput & Pick<BenchScenarioRequest, "maxFrameTokens">;

export interface L1CounterfactualObservedLabels {
  retrievalUsage: Array<{
    sourceKind: RetrievalSourceKind;
    sourceId: string;
    lastUsedAt: string;
  }>;
  skillUsage: Array<{
    name: string;
    lastUsedAt: string;
    outcomes: {
      helped: number;
      neutral?: number;
      misled?: number;
      stale?: number;
    };
  }>;
  receipts: Array<{
    toolName: string;
    status: ToolCallReceipt["status"];
    startedAt: string;
    completedAt?: string;
  }>;
}

export interface L1CounterfactualCase {
  caseId: string;
  dataset: {
    base: "demo";
    overlay?: BenchDatasetOverlay;
  };
  request: BenchScenarioRequest;
  observed: L1CounterfactualObservedLabels;
}

export interface L1CounterfactualFixture {
  schemaVersion: "serai.l1-counterfactual.v1";
  sessionRef: string;
  nowIso: string;
  codeVersion: string;
  cases: L1CounterfactualCase[];
}

export interface L1CounterfactualCaseDecision {
  caseId: string;
  selectedSourceIds: string[];
  selectedSkillRefs: string[];
}

export interface L1CounterfactualArmResult {
  metrics: BenchL1Metrics;
  composite: number | undefined;
  decisions: L1CounterfactualCaseDecision[];
}

export interface L1CounterfactualPairResult {
  incumbent: L1CounterfactualArmResult;
  candidate: L1CounterfactualArmResult;
  discriminatingCaseIds: string[];
  comparator: CycleComparatorArtifact;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`L1 counterfactual fixture ${path} must be a non-empty string.`);
  }
  return value;
}

export function parseL1CounterfactualFixture(value: unknown): L1CounterfactualFixture {
  if (!isRecord(value)) throw new Error("L1 counterfactual fixture must be an object.");
  if (value.schemaVersion !== "serai.l1-counterfactual.v1") {
    throw new Error("L1 counterfactual fixture schemaVersion mismatch.");
  }
  requireString(value.sessionRef, "sessionRef");
  const nowIso = requireString(value.nowIso, "nowIso");
  if (!Number.isFinite(Date.parse(nowIso))) throw new Error("L1 counterfactual fixture nowIso must be an ISO timestamp.");
  requireString(value.codeVersion, "codeVersion");
  if (!Array.isArray(value.cases) || value.cases.length === 0) {
    throw new Error("L1 counterfactual fixture cases must be a non-empty array.");
  }

  const caseIds = new Set<string>();
  for (const [index, item] of value.cases.entries()) {
    if (!isRecord(item)) throw new Error(`L1 counterfactual fixture cases[${index}] must be an object.`);
    const caseId = requireString(item.caseId, `cases[${index}].caseId`);
    if (caseIds.has(caseId)) throw new Error(`L1 counterfactual fixture has duplicate caseId ${caseId}.`);
    caseIds.add(caseId);
    if (!isRecord(item.dataset) || item.dataset.base !== "demo") {
      throw new Error(`L1 counterfactual fixture cases[${index}].dataset.base must equal demo.`);
    }
    if (!isRecord(item.request)) throw new Error(`L1 counterfactual fixture cases[${index}].request must be an object.`);
    if (!isRecord(item.observed)) throw new Error(`L1 counterfactual fixture cases[${index}].observed must be an object.`);
    for (const key of ["retrievalUsage", "skillUsage", "receipts"] as const) {
      if (!Array.isArray(item.observed[key])) {
        throw new Error(`L1 counterfactual fixture cases[${index}].observed.${key} must be an array.`);
      }
    }
  }

  return JSON.parse(JSON.stringify(value)) as L1CounterfactualFixture;
}

export function readL1CounterfactualFixture(path: string | URL): L1CounterfactualFixture {
  return parseL1CounterfactualFixture(JSON.parse(readFileSync(path, "utf8")));
}

function appendOverlay(dataset: HubDataset, overlay: BenchDatasetOverlay | undefined): void {
  if (!overlay) return;
  for (const key of Object.keys(overlay) as Array<keyof HubDataset>) {
    const rows = overlay[key];
    const target = dataset[key];
    if (!Array.isArray(rows) || !Array.isArray(target)) continue;
    (target as unknown[]).push(...JSON.parse(JSON.stringify(rows)) as unknown[]);
  }
}

function contextInput(request: BenchScenarioRequest, tuning: HubTuning): L1CounterfactualContextInput {
  return {
    workspaceId: request.workspaceId ?? DEMO_DEFAULTS.workspaceId,
    projectId: request.projectId ?? DEMO_DEFAULTS.projectId,
    actorId: request.actorId ?? DEMO_DEFAULTS.actorId,
    surface: (request.surface ?? DEMO_DEFAULTS.surface) as AgentSurface,
    lifecycle: request.lifecycle as ContextBundleInput["lifecycle"],
    framePurpose: request.framePurpose ?? "boot",
    task: request.task,
    taskHint: request.taskHint,
    sessionIntent: request.sessionIntent,
    goalId: request.goalId,
    include: request.include as ContextBundleInput["include"],
    budget: request.budget,
    maxFrameTokens: request.maxFrameTokens,
    knownContractHash: request.knownContractHash === "AUTO_WARM" ? undefined : request.knownContractHash,
    knownStateHash: request.knownStateHash === "AUTO_WARM" ? undefined : request.knownStateHash,
    tuning
  };
}

function caseDecision(caseId: string, traces: BenchTraceRecord[]): L1CounterfactualCaseDecision {
  const selectedSourceIds = new Set<string>();
  const selectedSkillRefs = new Set<string>();
  for (const trace of traces) {
    if (trace.payload.kind === "retrieval.rank") {
      for (const candidate of trace.payload.candidates) {
        if (candidate.selected) selectedSourceIds.add(candidate.sourceId);
      }
    }
    if (trace.payload.kind === "hints.skills") {
      for (const candidate of trace.payload.candidates) {
        if (candidate.selected) selectedSkillRefs.add(candidate.ref);
      }
    }
  }
  return {
    caseId,
    selectedSourceIds: [...selectedSourceIds].sort(),
    selectedSkillRefs: [...selectedSkillRefs].sort()
  };
}

function observedBundleRecords(
  fixture: L1CounterfactualFixture,
  item: L1CounterfactualCase
): Pick<BenchSessionBundle, "retrievalUsage" | "skillUsage" | "receipts"> {
  const workspaceId = item.request.workspaceId ?? DEMO_DEFAULTS.workspaceId;
  const projectId = item.request.projectId ?? DEMO_DEFAULTS.projectId;
  const actorId = item.request.actorId ?? DEMO_DEFAULTS.actorId;
  const scope = projectId ? "project" as const : "global" as const;
  const prefix = `${fixture.sessionRef}_${item.caseId}`;

  const retrievalUsage: RetrievalUsageRecord[] = item.observed.retrievalUsage.map((usage, index) => ({
    id: `${prefix}_retrieval_${index}`,
    workspaceId,
    projectId,
    scope,
    sourceKind: usage.sourceKind,
    sourceId: usage.sourceId,
    useCount: 1,
    lastUsedAt: usage.lastUsedAt,
    createdAt: fixture.nowIso,
    updatedAt: usage.lastUsedAt
  }));
  const skillUsage: SkillUsageRecord[] = item.observed.skillUsage.map((usage, index) => ({
    id: `${prefix}_skill_${index}`,
    workspaceId,
    projectId,
    scope,
    skillId: `${prefix}_skill_id_${index}`,
    name: usage.name,
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 1,
    patchCount: 0,
    outcomes: {
      helped: usage.outcomes.helped,
      neutral: usage.outcomes.neutral ?? 0,
      misled: usage.outcomes.misled ?? 0,
      stale: usage.outcomes.stale ?? 0
    },
    createdAt: fixture.nowIso,
    updatedAt: usage.lastUsedAt,
    lastUsedAt: usage.lastUsedAt
  }));
  const receipts: ToolCallReceipt[] = item.observed.receipts.map((receipt, index) => ({
    id: `${prefix}_receipt_${index}`,
    workspaceId,
    projectId,
    actorId,
    toolName: receipt.toolName,
    riskLevel: "read",
    inputHash: `${prefix}_input_${index}`,
    status: receipt.status,
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt
  }));
  return { retrievalUsage, skillUsage, receipts };
}

function compileArm(fixture: L1CounterfactualFixture, tuning: HubTuning, arm: "incumbent" | "candidate"): L1CounterfactualArmResult {
  return withFrozenClock(fixture.nowIso, () => {
    const traces: BenchTraceRecord[] = [];
    const decisions: L1CounterfactualCaseDecision[] = [];
    const retrievalUsage: RetrievalUsageRecord[] = [];
    const skillUsage: SkillUsageRecord[] = [];
    const receipts: ToolCallReceipt[] = [];

    for (const item of fixture.cases) {
      const dataset = createDemoDataset();
      appendOverlay(dataset, item.dataset.overlay);
      let traceIndex = 0;
      const collector = createBufferingBenchTraceCollector({
        sessionRef: fixture.sessionRef,
        tuningVersion: tuning.tuningVersion,
        codeVersion: fixture.codeVersion,
        random: () => 0,
        idFactory: () => `${fixture.sessionRef}_${arm}_${item.caseId}_${traceIndex++}`
      });
      clearRetrievalCache();
      buildContextFrame(dataset, contextInput(item.request, tuning), collector);
      const caseTraces = collector.drain();
      traces.push(...caseTraces);
      decisions.push(caseDecision(item.caseId, caseTraces));
      const observed = observedBundleRecords(fixture, item);
      retrievalUsage.push(...observed.retrievalUsage);
      skillUsage.push(...observed.skillUsage);
      receipts.push(...observed.receipts);
    }

    const metrics = computeL1Metrics({
      sessionRef: fixture.sessionRef,
      traces,
      retrievalUsage,
      skillUsage,
      receipts
    });
    return { metrics, composite: l1FloorComposite(metrics), decisions };
  });
}

/**
 * Maps the three frozen SystemEval L1 floor directions onto [0,1] goodness.
 * Undefined denominators stay undefined; they never become a perfect zero-rate.
 */
export function l1FloorComposite(metrics: BenchL1Metrics): number | undefined {
  const values = [metrics.neverUsedRate, metrics.hintHitRate, metrics.badHintRate];
  if (values.some((value) => value === undefined || !Number.isFinite(value))) return undefined;
  const [neverUsedRate, hintHitRate, badHintRate] = values as [number, number, number];
  return ((1 - neverUsedRate) + hintHitRate + (1 - badHintRate)) / 3;
}

export function runL1CounterfactualPair(input: {
  fixture: L1CounterfactualFixture;
  incumbentTuning: HubTuning;
  candidateTuning: HubTuning;
  cycleId: string;
  manifestHash: string;
}): L1CounterfactualPairResult {
  const fixture = parseL1CounterfactualFixture(input.fixture);
  const incumbent = compileArm(fixture, input.incumbentTuning, "incumbent");
  const candidate = compileArm(fixture, input.candidateTuning, "candidate");
  const candidateByCase = new Map(candidate.decisions.map((decision) => [decision.caseId, decision]));
  const discriminatingCaseIds = incumbent.decisions
    .filter((decision) => JSON.stringify(decision) !== JSON.stringify(candidateByCase.get(decision.caseId)))
    .map((decision) => decision.caseId);
  if (discriminatingCaseIds.length === 0) {
    throw new Error("L1 counterfactual fixture does not discriminate between incumbent and candidate tuning.");
  }

  const comparator = createCycleComparator({
    cycleId: input.cycleId,
    manifestHash: input.manifestHash,
    incumbent: incumbent.composite,
    candidate: candidate.composite,
    insufficientData: incumbent.composite === undefined || candidate.composite === undefined,
    epsilon: 0
  });
  return { incumbent, candidate, discriminatingCaseIds, comparator };
}
