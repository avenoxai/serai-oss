import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent, planHookEvaluation, resolveHarnessTuningConsumer } from "../src/harness.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { clearRetrievalCache } from "../src/retrieval/index.js";
import { countTokens } from "../src/tokenizer.js";
import { createToolTrustPreset } from "../src/trust-presets.js";
import {
  applyTuningOverrides,
  DEFAULT_TUNING,
  knobNumber,
  resolvedTuningSnapshotIdentity
} from "../src/tuning/index.js";
import type { BenchTraceRecord, HookEvaluationInput, HookEventName, HubDataset } from "../src/index.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const EFFECTIVE_TUNING = applyTuningOverrides(DEFAULT_TUNING, {
  "retrieval.authorityContextEnabled": 0,
  "retrieval.requirePositiveEvidenceEnabled": 1,
  "retrieval.lowBudgetMaxItems": 1,
  "retrieval.mediumBudgetMaxItems": 6,
  "retrieval.highBudgetMaxItems": 16
}, 41);

const EXPECTED_IDENTITY = resolvedTuningSnapshotIdentity(EFFECTIVE_TUNING);

function addPromptDocument(dataset: HubDataset): void {
  const id = "doc_r01_tuning";
  const revisionId = `${id}_rev`;
  const content = "R01 tuning propagation evidence for lexical retrieval and hook context.";
  const path = "runbooks/r01-tuning.md";
  const now = "2026-09-12T00:00:00.000Z";
  const contentHash = sha256(content);
  dataset.documents.push({
    id,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    sourceUri: `serai://documents/${SCOPE.workspaceId}/${SCOPE.projectId}/${path}`,
    path,
    title: "R01 Tuning Propagation",
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: 1,
    contentHash,
    createdBy: SCOPE.actorId,
    updatedBy: SCOPE.actorId,
    createdAt: now,
    updatedAt: now,
    lastIndexedAt: now
  });
  dataset.documentRevisions.push({
    id: revisionId,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    documentId: id,
    version: 1,
    operation: "create",
    actorId: SCOPE.actorId,
    sourceUri: `serai://documents/${SCOPE.workspaceId}/${SCOPE.projectId}/${path}`,
    path,
    title: "R01 Tuning Propagation",
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content,
    contentHash,
    byteLength: Buffer.byteLength(content),
    createdAt: now
  });
  dataset.documentChunks.push({
    id: `${id}_chunk`,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    documentId: id,
    revisionId,
    chunkIndex: 0,
    content,
    contentHash,
    tokenCount: countTokens(content, "markdown"),
    tokenizerName: "serai-tokenizer",
    tokenizerLibrary: "serai",
    tokenizerLibraryVersion: "0.0.0",
    chunkerVersion: "r01-test",
    embeddingModel: "deterministic-local",
    embeddingDimensions: 1536,
    scopePath: path,
    semanticPath: "R01 Tuning Propagation",
    metadata: { documentKind: "markdown" },
    createdAt: now
  });
}

function expectedMaxItems(trace: BenchTraceRecord): number {
  if (trace.payload.kind !== "retrieval.rank") throw new Error("expected retrieval trace");
  const tier = trace.payload.budgetTier;
  if (tier === "low") return knobNumber("retrieval.lowBudgetMaxItems", EFFECTIVE_TUNING);
  if (tier === "medium") return knobNumber("retrieval.mediumBudgetMaxItems", EFFECTIVE_TUNING);
  if (tier === "high") return knobNumber("retrieval.highBudgetMaxItems", EFFECTIVE_TUNING);
  throw new Error(`unexpected retrieval tier ${String(tier)}`);
}

function consumerInput(
  eventName: HookEventName,
  overrides: Partial<HookEvaluationInput> = {}
): HookEvaluationInput {
  return {
    ...SCOPE,
    sessionId: `sess_consumer_${eventName.toLowerCase()}`,
    eventName,
    ...overrides
  };
}

function addPriorFailure(dataset: HubDataset, toolName: string, projectId = SCOPE.projectId): void {
  dataset.receipts.push(createReceipt({
    id: `receipt_prior_${toolName.replaceAll(".", "_")}_${projectId}`,
    workspaceId: SCOPE.workspaceId,
    projectId,
    actorId: SCOPE.actorId,
    toolName,
    riskLevel: "write",
    status: "failed",
    input: {}
  }));
}

describe("installed lifecycle tuning consumer inventory", () => {
  it("names every unconditional context, host-plan, prompt-TTL and closeout consumer", () => {
    const dataset = createDemoDataset();
    dataset.harnessProfiles = [];

    expect(resolveHarnessTuningConsumer(dataset, consumerInput("PostCompact"))).toBe("postcompact-context");
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("SessionStart", { taskHint: "source:compact" })))
      .toBe("postcompact-context");
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("SessionStart")))
      .toBe("session-context-and-host-plan");
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("UserPromptSubmit")))
      .toBe("prompt-context-and-host-plan");
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("Stop"))).toBe("stop-closeout");
  });

  it("matches active PreCompact Skill Forge and keeps review-off as a nonconsumer", () => {
    const active = createDemoDataset();
    expect(resolveHarnessTuningConsumer(active, consumerInput("PreCompact")))
      .toBe("precompact-skill-forge");

    const disabled = createDemoDataset();
    for (const profile of disabled.harnessProfiles) profile.rules.skillReviewMode = "off";
    expect(resolveHarnessTuningConsumer(disabled, consumerInput("PreCompact"))).toBeUndefined();
  });

  it.each([
    ["write", "github.push_branch"],
    ["destructive", "hub.grant_owner_elevation"],
    ["external", "smartlead.create_campaign"]
  ])("recognizes PreToolUse %s-risk precedent retrieval", (_risk, toolName) => {
    const dataset = createDemoDataset();
    addPriorFailure(dataset, toolName);
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("PreToolUse", { toolName })))
      .toBe("pretool-failure-precedent");
  });

  it("resolves PreToolUse aliases to the canonical failed-receipt name", () => {
    const dataset = createDemoDataset();
    addPriorFailure(dataset, "github.push_branch");
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("PreToolUse", { toolName: "GITHUB_PUSH_BRANCH" })))
      .toBe("pretool-failure-precedent");
  });

  it("keeps non-retrieving PreToolUse branches out of the tuning read path", () => {
    const readRisk = createDemoDataset();
    addPriorFailure(readRisk, "local.resource_read");
    expect(resolveHarnessTuningConsumer(readRisk, consumerInput("PreToolUse", { toolName: "local.resource_read" })))
      .toBeUndefined();

    const noPrior = createDemoDataset();
    expect(resolveHarnessTuningConsumer(noPrior, consumerInput("PreToolUse", { toolName: "github.push_branch" })))
      .toBeUndefined();

    const wrongScope = createDemoDataset();
    addPriorFailure(wrongScope, "github.push_branch", "proj_other");
    expect(resolveHarnessTuningConsumer(wrongScope, consumerInput("PreToolUse", { toolName: "github.push_branch" })))
      .toBeUndefined();

    const noProfile = createDemoDataset();
    addPriorFailure(noProfile, "github.push_branch");
    noProfile.harnessProfiles = [];
    expect(resolveHarnessTuningConsumer(noProfile, consumerInput("PreToolUse", { toolName: "github.push_branch" })))
      .toBeUndefined();
  });

  it("keeps reflection-blocked PreToolUse ahead of precedent retrieval", () => {
    const dataset = createDemoDataset();
    addPriorFailure(dataset, "github.push_branch");
    const taskId = "task_r01_reflection_block";
    const now = "2026-09-12T00:00:00.000Z";
    dataset.workflowTasks.push({
      id: taskId,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      kind: "delegation",
      status: "running",
      title: "R01 reflection block fixture",
      actorId: SCOPE.actorId,
      assignedActorId: SCOPE.actorId,
      assignedSurface: "codex",
      safeInput: {},
      metadata: {
        kind: "skill-reflection",
        toolAllowlist: [],
        deniedExternalTools: [],
        noExternalWrites: true,
        noWideReach: true
      },
      sourceReceiptIds: [],
      createdAt: now,
      updatedAt: now
    });

    expect(resolveHarnessTuningConsumer(dataset, consumerInput("PreToolUse", {
      taskId,
      toolName: "github.push_branch"
    }))).toBeUndefined();
  });

  it("distinguishes failed PostToolUse precedent retrieval from genuine nonconsumers", () => {
    const dataset = createDemoDataset();
    const failed = consumerInput("PostToolUse", {
      toolName: "github.push_branch",
      toolOutput: { ok: false, exitCode: 1 }
    });
    expect(resolveHarnessTuningConsumer(dataset, failed)).toBeUndefined();
    addPriorFailure(dataset, "github.push_branch");
    expect(resolveHarnessTuningConsumer(dataset, failed)).toBe("posttool-failure-precedent");
    expect(resolveHarnessTuningConsumer(dataset, { ...failed, toolOutput: { ok: true } })).toBeUndefined();
    expect(resolveHarnessTuningConsumer(dataset, consumerInput("SubagentStop"))).toBeUndefined();
  });
});

describe("hook context constructors consume one supplied tuning snapshot", () => {
  beforeEach(clearRetrievalCache);
  afterEach(clearRetrievalCache);

  it.each([
    { label: "normal SessionStart", eventName: "SessionStart", taskHint: "retrieval quality matrix" },
    { label: "compact SessionStart", eventName: "SessionStart", taskHint: "retrieval quality matrix source:compact" },
    { label: "UserPromptSubmit", eventName: "UserPromptSubmit", taskHint: "retrieval quality matrix" },
    { label: "PostCompact", eventName: "PostCompact", taskHint: "retrieval quality matrix" }
  ] as Array<{ label: string; eventName: HookEventName; taskHint: string }>) (
    "$label records the hash and behavior of the tuning object it received",
    ({ eventName, taskHint }) => {
      const collector = createBufferingBenchTraceCollector({
        tuningVersion: "collector-config-mismatch",
        codeVersion: "r01-constructor-regression"
      });
      const dataset = createDemoDataset();
      addPromptDocument(dataset);
      const result = evaluateHookEvent(dataset, {
        ...SCOPE,
        sessionId: `sess_${eventName.toLowerCase()}_${taskHint.includes("source:compact") ? "compact" : "normal"}`,
        eventName,
        task: "verify retrieval tuning propagation",
        taskHint,
        tuning: EFFECTIVE_TUNING
      }, { benchTrace: collector });

      const traces = collector.drain();
      const retrievalTrace = traces.find((trace) => trace.decisionKind === "retrieval.rank");
      expect(retrievalTrace, "constructor must reach the retrieval engine").toBeDefined();
      expect(retrievalTrace?.tuningVersion).toBe(EXPECTED_IDENTITY.tuningVersion);
      expect(retrievalTrace?.inputsRef.tuningContentHash).toBe(EXPECTED_IDENTITY.contentHash);
      expect(retrievalTrace?.payload.kind).toBe("retrieval.rank");
      if (!retrievalTrace || retrievalTrace.payload.kind !== "retrieval.rank") return;
      expect(retrievalTrace.payload.maxItems).toBe(expectedMaxItems(retrievalTrace));
      expect(traces.find((trace) => trace.decisionKind === "hook.decision")?.tuningVersion)
        .toBe("collector-config-mismatch");

      const retrievalReceipt = result.context?.retrievalReceipt ?? result.contextArtifacts?.retrievalReceipt;
      if (retrievalReceipt) {
        expect(retrievalReceipt.metadata?.consumedTuning).toEqual(EXPECTED_IDENTITY);
        expect(retrievalReceipt.metadata?.admissionSelection).toMatchObject({
          requirePositiveEvidence: true
        });
      }
    }
  );

  it.each(["Stop", "PreCompact"] as const)(
    "%s threads the supplied tuning into Skill Forge",
    (eventName) => {
      const sessionId = `sess_${eventName.toLowerCase()}_skill_forge_tuning`;
      const dataset = createDemoDataset();
      for (let index = 0; index < 8; index += 1) {
        dataset.receipts.push(createReceipt({
          id: `receipt_${eventName.toLowerCase()}_${index}`,
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          actorId: SCOPE.actorId,
          sessionId,
          toolName: `fixture.tool.${index}`,
          riskLevel: "read",
          status: "executed",
          input: {}
        }));
      }
      const tuning = applyTuningOverrides(EFFECTIVE_TUNING, {
        "skillForge.signalWeight.receiptThreshold": 0.6
      }, 42);

      const result = evaluateHookEvent(dataset, {
        ...SCOPE,
        sessionId,
        eventName,
        task: "verify closeout tuning propagation",
        tuning
      });

      expect(result.skillForge?.decision.signals.find((signal) => signal.kind === "receipt-threshold")?.weight)
        .toBe(0.6);
    }
  );

  it("retains failed PostToolUse precedent retrieval with the consumed tuning identity", () => {
    const dataset = createDemoDataset();
    dataset.receipts.push(createReceipt({
      id: "receipt_prior_r01_failure",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "failed",
      input: {}
    }));
    const collector = createBufferingBenchTraceCollector({
      tuningVersion: "collector-config-mismatch",
      codeVersion: "r01-failure-regression"
    });

    const result = evaluateHookEvent(dataset, {
      ...SCOPE,
      sessionId: "sess_failed_posttool_tuning",
      eventName: "PostToolUse",
      toolName: "github.push_branch",
      toolOutput: { ok: false, exitCode: 1 },
      tuning: EFFECTIVE_TUNING
    }, { benchTrace: collector });

    const retrievalTrace = collector.drain().find((trace) => trace.decisionKind === "retrieval.rank");
    expect(retrievalTrace?.tuningVersion).toBe(EXPECTED_IDENTITY.tuningVersion);
    expect(retrievalTrace?.inputsRef.tuningContentHash).toBe(EXPECTED_IDENTITY.contentHash);
    expect(result.contextArtifacts?.retrievalReceipt.metadata?.consumedTuning).toEqual(EXPECTED_IDENTITY);
    expect(result.contextArtifacts?.retrievalReceipt.id).toBe(retrievalTrace?.payload.kind === "retrieval.rank"
      ? retrievalTrace.payload.retrievalReceiptId
      : undefined);
    expect(result.receipt?.metadata?.failurePrecedentConsumedTuning).toEqual(EXPECTED_IDENTITY);
    expect(result.event.metadata?.failurePrecedentRetrievalReceiptId)
      .toBe(result.contextArtifacts?.retrievalReceipt.id);
  });

  it.each([
    { label: "policy block", trust: "never_allow" as const, expected: "block" as const },
    { label: "approval gate", trust: undefined, expected: "needs_approval" as const },
    { label: "ordinary allow", trust: "always_allow" as const, expected: "allow" as const }
  ])("keeps precedent artifacts on the $label return", ({ trust, expected }) => {
    const dataset = createDemoDataset();
    addPriorFailure(dataset, "github.push_branch");
    if (trust) {
      const preset = createToolTrustPreset({
        dataset,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        actorRole: "owner",
        toolPattern: "github.push_branch",
        riskLevel: "write",
        decision: trust,
        reason: `R01 ${trust} fixture.`
      });
      dataset.toolTrustPresets.push(preset.preset);
    }
    const input = consumerInput("PreToolUse", {
      toolName: "github.push_branch",
      tuning: EFFECTIVE_TUNING
    });
    const plan = planHookEvaluation(dataset, input);

    const result = evaluateHookEvent(dataset, input, { plan });

    expect(result.decision).toBe(expected);
    const retrievalId = result.contextArtifacts?.retrievalReceipt.id;
    expect(typeof retrievalId).toBe("string");
    expect(result.event.metadata?.failurePrecedentRetrievalReceiptId).toBe(retrievalId);
    if (result.receipt) {
      expect(result.receipt.metadata?.failurePrecedentRetrievalReceiptId).toBe(retrievalId);
    } else {
      expect(result.policyDecisionEvent).toBeDefined();
      expect(result.policyDecisionEvent?.metadata?.failurePrecedentRetrievalReceiptId).toBe(retrievalId);
    }
    expect(result.contextArtifacts?.retrievalReceipt.metadata?.consumedTuning).toEqual(EXPECTED_IDENTITY);
  });
});
