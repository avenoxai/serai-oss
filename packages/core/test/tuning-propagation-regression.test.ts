import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createBufferingBenchTraceCollector,
  type BenchTraceCollector,
  type BenchTraceRecord
} from "../src/bench-trace/index.js";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache, resolveRetrievalQueryContext } from "../src/retrieval/index.js";
import { InMemoryHubStore } from "../src/store.js";
import { DEFAULT_TUNING, resolveWorkspaceTuning, type HubTuning } from "../src/tuning/index.js";
import type { ContextBundleInput, ContextFrameV1 } from "../src/types.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const TASK = "serai governed session skill forge diagnostics context";

function traceCollector(tuningVersion: string): BenchTraceCollector {
  let nextId = 0;
  return createBufferingBenchTraceCollector({
    tuningVersion,
    codeVersion: "tuning-propagation-regression",
    idFactory: () => `trace_tuning_${nextId++}`
  });
}

function compileFrame(
  store: InMemoryHubStore,
  tuning?: HubTuning,
  collector?: BenchTraceCollector
): ContextFrameV1 {
  const contextInput: ContextBundleInput = {
    ...SCOPE,
    task: TASK,
    framePurpose: "boot",
    forceRefresh: true,
    ...(tuning ? { tuning } : {})
  };
  const bundle = buildContextBundle(store.snapshot(), contextInput, {}, collector);
  return buildContextFrameFromBundle(bundle, {
    framePurpose: "boot",
    ...(tuning ? { tuning } : {})
  }, collector);
}

function frameCompileTrace(records: BenchTraceRecord[]): BenchTraceRecord {
  const trace = records.find((record) => record.decisionKind === "frame.compile");
  if (!trace || trace.payload.kind !== "frame.compile") throw new Error("missing frame.compile trace");
  return trace;
}

async function activateCandidate(store: InMemoryHubStore): Promise<HubTuning> {
  const proposed = await store.proposeWorkspaceTuningOverride({
    ...SCOPE,
    values: {
      "hints.skillDefaultLimit": 0,
      "hints.toolDefaultLimit": 0,
      "retrieval.defaultSourceWeight.docs": 1.7
    },
    reason: "bench-l2 candidate override"
  });
  store.decideApproval({
    ...SCOPE,
    approvalId: proposed.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    ownerOverride: true
  });
  await store.activateWorkspaceTuningOverride({
    ...SCOPE,
    revisionId: proposed.override.id,
    approvalId: proposed.approval.id
  });
  return resolveWorkspaceTuning(store, SCOPE.workspaceId);
}

describe("candidate tuning propagation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T00:00:00.000Z"));
    clearRetrievalCache();
  });

  afterEach(() => {
    clearRetrievalCache();
    vi.useRealTimers();
  });

  it("applies an approved active candidate to rendered hints and stamps the same version on traces", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const incumbentTuning = await resolveWorkspaceTuning(store, SCOPE.workspaceId);
    const incumbentCollector = traceCollector(incumbentTuning.tuningVersion);
    const incumbentFrame = compileFrame(store, incumbentTuning, incumbentCollector);
    const incumbentRecords = incumbentCollector.drain();

    expect(incumbentTuning).toBe(DEFAULT_TUNING);
    expect(incumbentFrame.untrustedEvidence.length).toBeGreaterThan(0);
    expect(incumbentFrame.toolHints.length).toBeGreaterThan(0);

    const candidateTuning = await activateCandidate(store);
    const candidateCollector = traceCollector(candidateTuning.tuningVersion);
    const candidateFrame = compileFrame(store, candidateTuning, candidateCollector);
    const candidateRecords = candidateCollector.drain();

    expect(candidateTuning.tuningVersion).toBe(`${DEFAULT_TUNING.tuningVersion}+ws.1`);
    expect(candidateFrame.untrustedEvidence).toEqual([]);
    expect(candidateFrame.toolHints).toEqual([]);
    expect({ untrustedEvidence: candidateFrame.untrustedEvidence, toolHints: candidateFrame.toolHints }).not.toEqual({
      untrustedEvidence: incumbentFrame.untrustedEvidence,
      toolHints: incumbentFrame.toolHints
    });

    expect(candidateRecords.length).toBeGreaterThan(0);
    expect(candidateRecords.every((record) => record.tuningVersion === candidateTuning.tuningVersion)).toBe(true);
    expect(candidateRecords.find((record) => record.decisionKind === "hints.skills")?.payload).toMatchObject({
      kind: "hints.skills",
      limit: 0
    });
    expect(candidateRecords.find((record) => record.decisionKind === "hints.tools")?.payload).toMatchObject({
      kind: "hints.tools",
      limit: 0
    });

    const incumbentFrameTrace = frameCompileTrace(incumbentRecords);
    const candidateFrameTrace = frameCompileTrace(candidateRecords);
    expect(candidateFrameTrace.tuningVersion).toBe(candidateTuning.tuningVersion);
    expect(candidateFrameTrace.payload).toMatchObject({ kind: "frame.compile" });
    if (incumbentFrameTrace.payload.kind !== "frame.compile" || candidateFrameTrace.payload.kind !== "frame.compile") {
      throw new Error("expected frame.compile payloads");
    }
    expect(candidateFrameTrace.payload.renderedFrameHash).not.toBe(incumbentFrameTrace.payload.renderedFrameHash);
  });

  it("produces byte-identical frames when the candidate-shaped path resolves no active override", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const resolvedWithoutOverride = await resolveWorkspaceTuning(store, SCOPE.workspaceId);

    const incumbentFrame = compileFrame(store);
    const candidatePathFrame = compileFrame(store, resolvedWithoutOverride);

    expect(resolvedWithoutOverride).toBe(DEFAULT_TUNING);
    expect(candidatePathFrame).toEqual(incumbentFrame);
  });

  it("carries an activated workspace source weight through the default classifier", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const incumbent = resolveRetrievalQueryContext(store.snapshot(), {
      ...SCOPE,
      task: "ordinary operator note with no durable anchor",
      tuning: await resolveWorkspaceTuning(store, SCOPE.workspaceId)
    });

    const candidateTuning = await activateCandidate(store);
    const candidate = resolveRetrievalQueryContext(store.snapshot(), {
      ...SCOPE,
      task: "ordinary operator note with no durable anchor",
      tuning: candidateTuning
    });

    expect(candidate.rule.name).toBe("default");
    expect(candidate.sourceWeights.docs).not.toBe(incumbent.sourceWeights.docs);
    expect(candidate.sourceWeights.docs).toBe(candidateTuning.knobs["retrieval.defaultSourceWeight.docs"]?.value);
  });

  it("keeps a workspace without an override on the default weights after another workspace activates one", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = "ordinary operator note with no durable anchor";
    const incumbent = resolveRetrievalQueryContext(store.snapshot(), {
      ...SCOPE,
      task,
      tuning: await resolveWorkspaceTuning(store, SCOPE.workspaceId)
    });

    const tunedWorkspace = await activateCandidate(store);
    const otherWorkspaceTuning = await resolveWorkspaceTuning(store, "ws_without_override");
    const otherWorkspace = resolveRetrievalQueryContext(store.snapshot(), { ...SCOPE, task, tuning: otherWorkspaceTuning });
    const untuned = resolveRetrievalQueryContext(store.snapshot(), { ...SCOPE, task });

    expect(tunedWorkspace.knobs["retrieval.defaultSourceWeight.docs"]?.value).toBe(1.7);
    expect(otherWorkspaceTuning).toBe(DEFAULT_TUNING);
    expect(otherWorkspace.rule.name).toBe("default");
    expect(otherWorkspace.sourceWeights).toEqual(incumbent.sourceWeights);
    expect(untuned.sourceWeights).toEqual(incumbent.sourceWeights);
  });
});
