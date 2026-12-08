import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  clearRetrievalCache,
  BENCH_TRACE_TUNING_NOT_CONSUMED,
  countTokens,
  createReceipt,
  createDemoDataset,
  DEFAULT_TUNING,
  InMemoryHubStore,
  knobNumber,
  resolveAuthorityGates,
  resolvedTuningSnapshotIdentity,
  resolveWorkspaceTuning,
  sha256,
  type BenchTraceRecord,
  type HubDataset,
  type HubTuning
} from "@serai/core";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { hookExecutionContextFromOutput, resolveHarnessHookOutput, type HookStore } from "../src/harness-hook-core.js";
import { newBenchTraceCollector as newManualCliBenchTraceCollector } from "../src/bench/latency-telemetry.js";
import { resolveStoreForCommand } from "../src/runtime-store.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  hydrated: true
} as const;

const FLAGS = {
  surface: "codex",
  workspace: SCOPE.workspaceId,
  project: SCOPE.projectId,
  actor: SCOPE.actorId,
  harness: true
} as const;

const QUERY_EMBEDDING = {
  queryEmbedding: [0.11, 0.22, 0.33],
  queryEmbeddingMetadata: {
    provider: "openai-compatible" as const,
    model: "text-embedding-3-small",
    inputVersion: "v1",
    dims: 3
  }
};

const EVENTS = [
  { label: "normal SessionStart", command: "hook-start", eventName: "SessionStart", source: undefined },
  { label: "compact SessionStart", command: "hook-start", eventName: "SessionStart", source: "compact" },
  { label: "UserPromptSubmit", command: "hook-prompt", eventName: "UserPromptSubmit", source: undefined },
  { label: "PostCompact", command: "hook-postcompact", eventName: "PostCompact", source: undefined }
] as const;

function addPromptDocument(dataset: HubDataset): void {
  const id = "doc_r01_hook_tuning";
  const revisionId = `${id}_rev`;
  const content = "R01 installed hook tuning evidence for lexical retrieval.";
  const path = "runbooks/r01-hook-tuning.md";
  const now = "2026-09-12T00:00:00.000Z";
  const contentHash = sha256(content);
  dataset.documents.push({
    id,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    sourceUri: `serai://documents/${SCOPE.workspaceId}/${SCOPE.projectId}/${path}`,
    path,
    title: "R01 Hook Tuning",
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
    title: "R01 Hook Tuning",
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
    semanticPath: "R01 Hook Tuning",
    metadata: { documentKind: "markdown" },
    createdAt: now
  });
}

async function freshGovernedStore(
  candidate: boolean,
  prepareDataset?: (dataset: HubDataset) => void
): Promise<{
  store: InMemoryHubStore;
  tuning: HubTuning;
  tuningReadCount: () => number;
}> {
  const dataset = createDemoDataset();
  addPromptDocument(dataset);
  prepareDataset?.(dataset);
  const store = new InMemoryHubStore(dataset);
  if (candidate) {
    const proposed = await store.proposeWorkspaceTuningOverride({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: "codex",
      values: {
        "retrieval.authorityContextEnabled": 0,
        "retrieval.requirePositiveEvidenceEnabled": 1,
        "retrieval.lowBudgetMaxItems": 1,
        "retrieval.mediumBudgetMaxItems": 6,
        "retrieval.highBudgetMaxItems": 16,
        "skillForge.annHintArmEnabled": 1,
        "skillForge.signalWeight.receiptThreshold": 0.6
      },
      reason: "R01 isolated candidate fixture"
    });
    store.decideApproval({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    });
  }

  const tuning = await resolveWorkspaceTuning(store, SCOPE.workspaceId);
  const originalRead = store.getActiveWorkspaceTuningOverride.bind(store);
  let reads = 0;
  store.getActiveWorkspaceTuningOverride = async (workspaceId) => {
    reads += 1;
    return originalRead(workspaceId);
  };
  return { store, tuning, tuningReadCount: () => reads };
}

const PRETOOL_PRECEDENT_CASES = [
  {
    label: "write alias",
    requestedToolName: "GITHUB_PUSH_BRANCH",
    canonicalToolName: "github.push_branch",
    riskLevel: "write" as const,
    toolInput: { repo: "owner/repo", branch: "review" }
  },
  {
    label: "destructive",
    requestedToolName: "hub.grant_owner_elevation",
    canonicalToolName: "hub.grant_owner_elevation",
    riskLevel: "destructive" as const,
    toolInput: { targetActorId: SCOPE.actorId, tier: "workspace-owner", grantedBy: "user_avenox" }
  },
  {
    label: "external",
    requestedToolName: "smartlead.create_campaign",
    canonicalToolName: "smartlead.create_campaign",
    riskLevel: "external" as const,
    toolInput: { campaignName: "R01 review", leads: [] }
  }
] as const;

function addReflectionTask(dataset: HubDataset, taskId: string): void {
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
}

function expectedMaxItems(trace: BenchTraceRecord, tuning: HubTuning): number {
  if (trace.payload.kind !== "retrieval.rank") throw new Error("expected retrieval trace");
  if (trace.payload.budgetTier === "low") return knobNumber("retrieval.lowBudgetMaxItems", tuning);
  if (trace.payload.budgetTier === "medium") return knobNumber("retrieval.mediumBudgetMaxItems", tuning);
  if (trace.payload.budgetTier === "high") return knobNumber("retrieval.highBudgetMaxItems", tuning);
  throw new Error(`unexpected retrieval tier ${String(trace.payload.budgetTier)}`);
}

describe("installed hook tuning propagation", () => {
  let homeDir: string;
  let priorTrace: string | undefined;
  let priorRuntimeMode: string | undefined;
  let priorSessionEndTrusted: string | undefined;

  beforeAll(() => {
    homeDir = mkdtempSync(join(tmpdir(), "serai-r01-hook-tuning-"));
    priorTrace = process.env.SERAI_BENCH_TRACE;
    priorRuntimeMode = process.env.SERAI_RUNTIME_MODE;
    priorSessionEndTrusted = process.env.SERAI_CODEX_SESSION_END_TRUSTED;
    process.env.SERAI_BENCH_TRACE = "1";
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_CODEX_SESSION_END_TRUSTED = "0";
  });

  afterAll(() => {
    if (priorTrace === undefined) delete process.env.SERAI_BENCH_TRACE;
    else process.env.SERAI_BENCH_TRACE = priorTrace;
    if (priorRuntimeMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = priorRuntimeMode;
    if (priorSessionEndTrusted === undefined) delete process.env.SERAI_CODEX_SESSION_END_TRUSTED;
    else process.env.SERAI_CODEX_SESSION_END_TRUSTED = priorSessionEndTrusted;
    rmSync(homeDir, { recursive: true, force: true });
  });

  it.each(EVENTS.flatMap((event) =>
    [false, true].flatMap((providerAvailable) =>
      [false, true].map((candidate) => ({ ...event, providerAvailable, candidate }))
    )
  ))(
    "$label provider=$providerAvailable candidate=$candidate uses one effective snapshot",
    async ({ label, command, eventName, source, providerAvailable, candidate }) => {
      clearRetrievalCache();
      const { store, tuning, tuningReadCount } = await freshGovernedStore(candidate);
      const identity = resolvedTuningSnapshotIdentity(tuning);
      const embedQuery = vi.fn(async () => QUERY_EMBEDDING);
      const sessionId = `sess_r01_${eventName}_${label.startsWith("compact") ? "compact" : "normal"}_${Number(providerAvailable)}_${Number(candidate)}`;
      const out = await resolveHarnessHookOutput(store as HookStore, {
        command,
        surface: "codex",
        scope: SCOPE,
        payload: parseHarnessHookPayload(JSON.stringify({
          session_id: sessionId,
          task: "retrieval quality matrix",
          taskHint: "retrieval quality matrix",
          ...(source ? { source } : {})
        })),
        flags: { ...FLAGS, homeDir },
        ...(providerAvailable ? { skillHintEmbedQuery: embedQuery } : {})
      });

      expect(out.exitCode).toBe(0);
      // Context hooks consume the tuning already admitted with their hydrated snapshot;
      // prompt-only hooks retain their single repository read.
      expect(tuningReadCount()).toBe(eventName === "UserPromptSubmit" ? 1 : 0);
      const context = hookExecutionContextFromOutput(out);
      expect(context?.tuning.kind).toBe("resolved");
      if (context?.tuning.kind !== "resolved") throw new Error("expected resolved hook tuning");
      expect(context.tuning.identity).toEqual(identity);
      expect(Object.isFrozen(context.tuning.value)).toBe(true);
      expect(tuning.tuningVersion).toBe(candidate
        ? `${DEFAULT_TUNING.tuningVersion}+ws.1`
        : DEFAULT_TUNING.tuningVersion);
      expect(knobNumber("retrieval.authorityContextEnabled", tuning)).toBe(0);
      expect(knobNumber("retrieval.requirePositiveEvidenceEnabled", tuning)).toBe(candidate ? 1 : 0);
      expect(knobNumber("skillForge.annHintArmEnabled", tuning)).toBe(candidate ? 1 : 0);
      expect(resolveAuthorityGates(tuning)).toMatchObject({
        demotion: false,
        annotation: false
      });

      const traces = await store.listBenchTraces({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId
      });
      const retrievalTraces = traces.filter((trace) => trace.decisionKind === "retrieval.rank");
      expect(retrievalTraces).toHaveLength(1);
      const retrievalTrace = retrievalTraces[0];
      expect(retrievalTrace).toBeDefined();
      expect(retrievalTrace?.tuningVersion).toBe(identity.tuningVersion);
      expect(retrievalTrace?.inputsRef.tuningContentHash).toBe(identity.contentHash);
      if (!retrievalTrace || retrievalTrace.payload.kind !== "retrieval.rank") return;
      expect(retrievalTrace.payload.maxItems).toBe(expectedMaxItems(retrievalTrace, tuning));

      const event = [...store.snapshot().hookEvents]
        .reverse()
        .find((item) => item.eventName === eventName && item.sessionId === sessionId);
      const plan = event?.metadata?.skillHintPlan as { annExecution?: { status?: string } } | undefined;
      if (eventName === "PostCompact") {
        expect(plan).toBeUndefined();
        expect(embedQuery).not.toHaveBeenCalled();
      } else if (source === "compact") {
        expect(plan?.annExecution?.status).toBe(providerAvailable && !candidate
          ? "skipped-disabled"
          : "skipped-unused-boot");
        expect(embedQuery).not.toHaveBeenCalled();
      } else if (!providerAvailable) {
        expect(plan?.annExecution?.status).toBe("skipped-no-provider");
        expect(embedQuery).not.toHaveBeenCalled();
      } else if (!candidate) {
        expect(plan?.annExecution?.status).toBe("skipped-disabled");
        expect(embedQuery).not.toHaveBeenCalled();
      } else {
        expect(plan?.annExecution?.status).toBe("empty");
        expect(embedQuery).toHaveBeenCalledTimes(1);
      }

      const receipt = [...store.snapshot().retrievalReceipts]
        .reverse()
        .find((item) => item.eventName === eventName);
      if (receipt) {
        expect(receipt.metadata?.consumedTuning).toEqual(identity);
        if (candidate) {
          expect(receipt.metadata?.admissionSelection).toMatchObject({ requirePositiveEvidence: true });
        }
      }
    }
  );

  it.each([
    { label: "Stop", command: "hook-stop", eventName: "Stop" },
    { label: "PreCompact", command: "hook-precompact", eventName: "PreCompact" },
    { label: "failed PostToolUse", command: "hook-posttool", eventName: "PostToolUse" }
  ].flatMap((event) =>
    [false, true].flatMap((providerAvailable) =>
      [false, true].map((candidate) => ({ ...event, providerAvailable, candidate }))
    )
  ))(
    "$label provider=$providerAvailable candidate=$candidate consumes the same resolved snapshot",
    async ({ command, eventName, providerAvailable, candidate }) => {
      clearRetrievalCache();
      const { store, tuning, tuningReadCount } = await freshGovernedStore(candidate);
      const identity = resolvedTuningSnapshotIdentity(tuning);
      const sessionId = `sess_r01_${eventName}_${Number(providerAvailable)}_${Number(candidate)}`;
      if (eventName === "PostToolUse") {
        store.appendReceipt(createReceipt({
          id: `receipt_prior_failure_${Number(providerAvailable)}_${Number(candidate)}`,
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          actorId: SCOPE.actorId,
          toolName: "github.push_branch",
          riskLevel: "write",
          status: "failed",
          input: {}
        }));
      }
      const embedQuery = vi.fn(async () => QUERY_EMBEDDING);
      const out = await resolveHarnessHookOutput(store as HookStore, {
        command,
        surface: "codex",
        scope: SCOPE,
        payload: parseHarnessHookPayload(JSON.stringify({
          session_id: sessionId,
          task: "closeout and failure tuning matrix",
          ...(eventName === "PostToolUse"
            ? { tool_name: "github.push_branch", tool_response: { ok: false, exitCode: 1 } }
            : {})
        })),
        flags: { ...FLAGS, homeDir },
        ...(providerAvailable ? { skillHintEmbedQuery: embedQuery } : {})
      });

      expect(out.exitCode).toBe(0);
      expect(tuningReadCount()).toBe(1);
      expect(embedQuery).not.toHaveBeenCalled();
      if (eventName === "PostToolUse") {
        const traces = await store.listBenchTraces({
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId
        });
        const retrievalTrace = traces.find((trace) => trace.decisionKind === "retrieval.rank");
        expect(retrievalTrace?.tuningVersion).toBe(identity.tuningVersion);
        expect(retrievalTrace?.inputsRef.tuningContentHash).toBe(identity.contentHash);
        expect(store.snapshot().retrievalReceipts.some((receipt) =>
          receipt.id === (retrievalTrace?.payload.kind === "retrieval.rank" ? retrievalTrace.payload.retrievalReceiptId : undefined) &&
          JSON.stringify(receipt.metadata?.consumedTuning) === JSON.stringify(identity)
        )).toBe(true);
        const failedReceipt = store.snapshot().receipts.find((receipt) =>
          receipt.sessionId === sessionId && receipt.toolName === "github.push_branch" && receipt.status === "failed"
        );
        expect(failedReceipt?.metadata?.failurePrecedentConsumedTuning).toEqual(identity);
        expect(failedReceipt?.metadata?.failurePrecedentRetrievalReceiptId)
          .toBe(retrievalTrace?.payload.kind === "retrieval.rank" ? retrievalTrace.payload.retrievalReceiptId : undefined);
      }
    }
  );

  it.each(PRETOOL_PRECEDENT_CASES.flatMap((tool) =>
    [false, true].flatMap((providerAvailable) =>
      [false, true].map((candidate) => ({ ...tool, providerAvailable, candidate }))
    )
  ))(
    "PreToolUse $label provider=$providerAvailable candidate=$candidate consumes the governed snapshot",
    async ({ requestedToolName, canonicalToolName, riskLevel, toolInput, providerAvailable, candidate }) => {
      clearRetrievalCache();
      const { store, tuning, tuningReadCount } = await freshGovernedStore(candidate);
      const identity = resolvedTuningSnapshotIdentity(tuning);
      const sessionId = `sess_r01_pretool_${riskLevel}_${Number(providerAvailable)}_${Number(candidate)}`;
      store.appendReceipt(createReceipt({
        id: `receipt_prior_pretool_${riskLevel}_${Number(providerAvailable)}_${Number(candidate)}`,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolName: canonicalToolName,
        riskLevel,
        status: "failed",
        input: {}
      }));
      const embedQuery = vi.fn(async () => QUERY_EMBEDDING);

      const out = await resolveHarnessHookOutput(store as HookStore, {
        command: "hook-pretool",
        surface: "codex",
        scope: SCOPE,
        payload: parseHarnessHookPayload(JSON.stringify({
          session_id: sessionId,
          task: "PreToolUse tuning matrix",
          tool_name: requestedToolName,
          tool_input: toolInput
        })),
        flags: { ...FLAGS, homeDir },
        ...(providerAvailable ? { skillHintEmbedQuery: embedQuery } : {})
      });

      expect(out.exitCode).toBe(2);
      expect(tuningReadCount()).toBe(1);
      expect(embedQuery).not.toHaveBeenCalled();
      const traces = await store.listBenchTraces({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId
      });
      const retrievalTraces = traces.filter((trace) => trace.decisionKind === "retrieval.rank");
      expect(retrievalTraces).toHaveLength(1);
      const retrievalTrace = retrievalTraces[0];
      expect(retrievalTrace?.tuningVersion).toBe(identity.tuningVersion);
      expect(retrievalTrace?.inputsRef.tuningContentHash).toBe(identity.contentHash);
      const event = [...store.snapshot().hookEvents]
        .reverse()
        .find((item) => item.eventName === "PreToolUse" && item.sessionId === sessionId);
      expect(event?.metadata?.additionalContext).toContain(`this failed before: ${canonicalToolName}`);
      const retrievalReceiptId = event?.metadata?.failurePrecedentRetrievalReceiptId;
      expect(typeof retrievalReceiptId).toBe("string");
      const persistedRetrieval = store.snapshot().retrievalReceipts.find((item) => item.id === retrievalReceiptId);
      expect(persistedRetrieval?.metadata?.consumedTuning).toEqual(identity);
      expect(retrievalTrace?.payload.kind).toBe("retrieval.rank");
      if (retrievalTrace?.payload.kind === "retrieval.rank") {
        expect(retrievalTrace.payload.retrievalReceiptId).toBe(retrievalReceiptId);
      }
      const decisionReceipt = store.snapshot().receipts.find((item) => item.id === event?.receiptId);
      expect(decisionReceipt?.metadata?.failurePrecedentRetrievalReceiptId).toBe(retrievalReceiptId);
    }
  );

  it("keeps PermissionRequest decision-only, zero-read, and byte-identical when precedent context exists", async () => {
    clearRetrievalCache();
    const { store, tuningReadCount } = await freshGovernedStore(true);
    const { store: baselineStore, tuningReadCount: baselineTuningReadCount } = await freshGovernedStore(true);
    store.appendReceipt(createReceipt({
      id: "receipt_prior_permission_pretool",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "failed",
      input: {}
    }));

    const invocation = {
      command: "hook-permission-request",
      surface: "codex",
      scope: SCOPE,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_r01_permission_pretool",
        tool_name: "GITHUB_PUSH_BRANCH",
        tool_input: { repo: "owner/repo", branch: "review" }
      })),
      flags: { ...FLAGS, homeDir }
    } as const;
    const out = await resolveHarnessHookOutput(store as HookStore, invocation);
    const baseline = await resolveHarnessHookOutput(baselineStore as HookStore, invocation);

    expect(out).toEqual(baseline);
    expect(out.exitCode).toBe(0);
    expect(tuningReadCount()).toBe(0);
    expect(baselineTuningReadCount()).toBe(0);
    expect(store.snapshot().retrievalReceipts).toHaveLength(baselineStore.snapshot().retrievalReceipts.length);
    expect(await store.listBenchTraces({ workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }))
      .toEqual([]);
  });

  it.each([
    {
      label: "not-consumed",
      provenance: { kind: "not-consumed" as const },
      expectedVersion: BENCH_TRACE_TUNING_NOT_CONSUMED
    },
    {
      label: "consumed",
      provenance: { kind: "consumed" as const, tuningVersion: "1.0.0+ws.manual" },
      expectedVersion: "1.0.0+ws.manual"
    }
  ])("manual CLI collector preserves explicit $label hook provenance without a tuning read", async ({ provenance, expectedVersion }) => {
    // A nonexistent workspace makes any fallback resolution fail. Explicit provenance must bypass it.
    const collector = await newManualCliBenchTraceCollector("ws_missing_r01_manual", {
      tuningProvenance: provenance,
      sessionRef: "sess_r01_manual_provenance"
    });
    expect(collector).toBeDefined();
    collector?.emit({
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: "codex",
      decisionKind: "hook.decision",
      inputsRef: {},
      payload: {
        kind: "hook.decision",
        eventName: "PostToolUse",
        inputEnvelopeHash: sha256({ eventName: "PostToolUse" }),
        decision: "record",
        reason: "manual provenance fixture",
        branch: "posttool.success"
      },
      timingMs: 0
    });
    expect(collector?.drain()).toEqual([
      expect.objectContaining({
        sessionRef: "sess_r01_manual_provenance",
        tuningVersion: expectedVersion
      })
    ]);
  });

  // GPFW2-FU-L3 (4): with no tuning or provenance handed in, the manual collector read the
  // workspace tuning through the silent resolver and stamped DEFAULT_TUNING's version on every
  // trace even when that read had FAILED, so the traces claimed a tuning nobody read. A failed
  // read now stamps not-consumed; capture itself still never breaks the operation.
  const manualDraft = (reason: string) => ({
    at: "2026-10-02T00:00:00.000Z",
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: SCOPE.actorId,
    surface: "codex" as const,
    decisionKind: "hook.decision" as const,
    inputsRef: {},
    payload: {
      kind: "hook.decision" as const,
      eventName: "PostToolUse",
      inputEnvelopeHash: sha256({ eventName: "PostToolUse" }),
      decision: "record" as const,
      reason,
      branch: "posttool.success"
    },
    timingMs: 0
  });

  async function manualCollectorVersion(readActiveOverride: () => Promise<unknown>): Promise<string | undefined> {
    const store = new InMemoryHubStore(createDemoDataset());
    Object.assign(store, { getActiveWorkspaceTuningOverride: readActiveOverride });
    resolveStoreForCommand({ command: "not-a-command", liveStore: store });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const collector = await newManualCliBenchTraceCollector(SCOPE.workspaceId, { sessionRef: "sess_manual_tuning_read" });
      expect(collector).toBeDefined();
      collector?.emit(manualDraft("manual tuning read fixture") as Parameters<NonNullable<typeof collector>["emit"]>[0]);
      const drained = collector?.drain() ?? [];
      expect(drained).toHaveLength(1);
      return drained[0]?.tuningVersion;
    } finally {
      warn.mockRestore();
      resolveStoreForCommand({ command: "not-a-command", liveStore: new InMemoryHubStore(createDemoDataset()) });
    }
  }

  it("manual CLI collector stamps not-consumed, not the default version, when its own tuning read fails", async () => {
    const version = await manualCollectorVersion(async () => { throw new Error("fixture tuning backend offline"); });
    expect(version).toBe(BENCH_TRACE_TUNING_NOT_CONSUMED);
    expect(version).not.toBe(DEFAULT_TUNING.tuningVersion);
  });

  it("manual CLI collector stamps not-consumed when the stored override cannot apply", async () => {
    const version = await manualCollectorVersion(async () => ({
      id: "override-manual-invalid",
      workspaceId: SCOPE.workspaceId,
      revision: 4,
      values: { "fixture.retired_knob": 1 },
      status: "active",
      proposedBy: "actor",
      proposedAt: "2026-10-02T00:00:00.000Z",
      activatedAt: "2026-10-02T00:00:01.000Z"
    }));
    expect(version).toBe(BENCH_TRACE_TUNING_NOT_CONSUMED);
  });

  it("manual CLI collector keeps the version it read when the read succeeds (pinned)", async () => {
    expect(await manualCollectorVersion(async () => undefined)).toBe(DEFAULT_TUNING.tuningVersion);
    const applied = await manualCollectorVersion(async () => ({
      id: "override-manual-valid",
      workspaceId: SCOPE.workspaceId,
      revision: 6,
      values: { "retrieval.lexicalIdfEnabled": 1 },
      status: "active",
      proposedBy: "actor",
      proposedAt: "2026-10-02T00:00:00.000Z",
      activatedAt: "2026-10-02T00:00:01.000Z"
    }));
    expect(applied).toBe(`${DEFAULT_TUNING.tuningVersion}+ws.6`);
  });

  it.each([
    { label: "SessionStart host render", command: "hook-start", eventName: "SessionStart" },
    { label: "UserPromptSubmit hint plan", command: "hook-prompt", eventName: "UserPromptSubmit" }
  ])("resolves tuning for $label even without a matching harness profile", async ({ command, eventName }) => {
    clearRetrievalCache();
    const { store, tuningReadCount } = await freshGovernedStore(true, (dataset) => {
      dataset.harnessProfiles = [];
    });
    const sessionId = `sess_r01_no_profile_${eventName}`;

    const out = await resolveHarnessHookOutput(store as HookStore, {
      command,
      surface: "codex",
      scope: SCOPE,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: sessionId,
        task: "no profile host consumer"
      })),
      flags: { ...FLAGS, homeDir }
    });

    expect(out.exitCode).toBe(0);
    expect(tuningReadCount()).toBe(eventName === "SessionStart" ? 0 : 1);
    const context = hookExecutionContextFromOutput(out);
    expect(context?.tuning.kind).toBe("resolved");
    if (context?.tuning.kind !== "resolved") throw new Error("expected resolved host tuning");
    expect(context.tuning.value.tuningVersion).toBe(`${DEFAULT_TUNING.tuningVersion}+ws.1`);
    const event = [...store.snapshot().hookEvents]
      .reverse()
      .find((item) => item.eventName === eventName && item.sessionId === sessionId);
    expect((event?.metadata?.skillHintPlan as { annExecution?: { status?: string } } | undefined)
      ?.annExecution?.status).toBe("skipped-unused-boot");
  });

  it.each([
    { label: "read risk despite a prior failure", kind: "read-prior" },
    { label: "write risk without a prior failure", kind: "no-prior" },
    { label: "write risk with only an out-of-scope failure", kind: "wrong-scope" },
    { label: "write risk without a matching profile", kind: "no-profile" },
    { label: "reflection-blocked write risk", kind: "reflection-block" }
  ])("does not resolve workspace tuning for PreToolUse $label", async ({ kind }) => {
    clearRetrievalCache();
    const reflectionTaskId = "task_r01_pretool_reflection";
    const { store, tuningReadCount } = await freshGovernedStore(true, (dataset) => {
      if (kind === "no-profile") dataset.harnessProfiles = [];
      if (kind === "reflection-block") addReflectionTask(dataset, reflectionTaskId);
    });
    const readRisk = kind === "read-prior";
    const toolName = readRisk ? "local.resource_read" : "github.push_branch";
    if (kind !== "no-prior") {
      store.appendReceipt(createReceipt({
        id: `receipt_pretool_nonconsumer_${kind}`,
        workspaceId: SCOPE.workspaceId,
        projectId: kind === "wrong-scope" ? "proj_other" : SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolName,
        riskLevel: readRisk ? "read" : "write",
        status: "failed",
        input: {}
      }));
    }

    await resolveHarnessHookOutput(store as HookStore, {
      command: "hook-pretool",
      surface: "codex",
      scope: SCOPE,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: `sess_r01_pretool_nonconsumer_${kind}`,
        ...(kind === "reflection-block" ? { task_id: reflectionTaskId } : {}),
        tool_name: toolName,
        tool_input: readRisk ? { path: "README.md" } : { repo: "owner/repo", branch: "review" }
      })),
      flags: { ...FLAGS, homeDir }
    });

    expect(tuningReadCount()).toBe(0);
    const traces = await store.listBenchTraces({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId
    });
    expect(traces.some((trace) => trace.decisionKind === "retrieval.rank")).toBe(false);
  });

  it.each([
    { label: "successful PostToolUse", toolResponse: { ok: true } },
    { label: "first failed PostToolUse without a precedent", toolResponse: { ok: false, exitCode: 1 } }
  ])("does not resolve workspace tuning for $label, which has no tuning consumer", async ({ toolResponse }) => {
    clearRetrievalCache();
    const { store, tuningReadCount } = await freshGovernedStore(true);
    const out = await resolveHarnessHookOutput(store as HookStore, {
      command: "hook-posttool",
      surface: "codex",
      scope: SCOPE,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_r01_no_consumer",
        tool_name: "github.push_branch",
        tool_response: toolResponse
      })),
      flags: { ...FLAGS, homeDir }
    });

    expect(out.exitCode).toBe(0);
    expect(tuningReadCount()).toBe(0);
    const traces = await store.listBenchTraces({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId
    });
    expect(traces.filter((trace) => trace.decisionKind === "hook.decision")).toEqual([
      expect.objectContaining({ tuningVersion: BENCH_TRACE_TUNING_NOT_CONSUMED })
    ]);
    expect(traces.some((trace) => trace.decisionKind === "retrieval.rank")).toBe(false);
  });

  it.each([
    { label: "review-off PreCompact", command: "hook-precompact", eventName: "PreCompact" },
    { label: "SubagentStart", command: "hook-subagent-start", eventName: "SubagentStart" },
    { label: "SubagentStop", command: "hook-subagent-stop", eventName: "SubagentStop" }
  ] as const)("keeps an observable not-consumed trace for $label", async ({ command, eventName }) => {
    clearRetrievalCache();
    const { store, tuningReadCount } = await freshGovernedStore(true, (dataset) => {
      if (eventName === "PreCompact") {
        for (const profile of dataset.harnessProfiles) profile.rules.skillReviewMode = "off";
      }
    });

    await resolveHarnessHookOutput(store as HookStore, {
      command,
      surface: "codex",
      scope: SCOPE,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: `sess_r01_not_consumed_${eventName}`,
        ...(eventName.startsWith("Subagent") ? {
          fan_out_group_id: "fanout_r01_not_consumed",
          subagent_session_id: `subagent_r01_${eventName}`
        } : {})
      })),
      flags: { ...FLAGS, homeDir }
    });

    expect(tuningReadCount()).toBe(0);
    const traces = await store.listBenchTraces({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId
    });
    expect(traces.filter((trace) => trace.decisionKind === "hook.decision")).toEqual([
      expect.objectContaining({ tuningVersion: BENCH_TRACE_TUNING_NOT_CONSUMED })
    ]);
    expect(traces.some((trace) => trace.decisionKind === "retrieval.rank")).toBe(false);
  });

  it.each(["append", "flush"] as const)(
    "does not persist a retrieval trace when the prerequisite artifact $s fails",
    async (failure) => {
      clearRetrievalCache();
      const { store } = await freshGovernedStore(true);
      store.appendReceipt(createReceipt({
        id: `receipt_prior_barrier_${failure}`,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "failed",
        input: {}
      }));
      const appendTrace = vi.spyOn(store, "appendBenchTraces");
      if (failure === "append") {
        vi.spyOn(store, "appendRetrievalReceipt").mockImplementation(() => {
          throw new Error("fixture retrieval receipt append failed");
        });
      } else {
        (store as InMemoryHubStore & { flush?: () => Promise<void> }).flush = async () => {
          throw new Error("fixture artifact flush failed");
        };
      }

      await resolveHarnessHookOutput(store as HookStore, {
        command: "hook-pretool",
        surface: "codex",
        scope: SCOPE,
        payload: parseHarnessHookPayload(JSON.stringify({
          session_id: `sess_r01_barrier_${failure}`,
          tool_name: "github.push_branch",
          tool_input: { repo: "owner/repo", branch: "review" }
        })),
        flags: { ...FLAGS, homeDir }
      });

      expect(appendTrace).not.toHaveBeenCalled();
      expect(await store.listBenchTraces({ workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }))
        .toEqual([]);
    }
  );

  it("allows trace persistence to fail only after the retrieval receipt is durable", async () => {
    clearRetrievalCache();
    const { store } = await freshGovernedStore(true);
    store.appendReceipt(createReceipt({
      id: "receipt_prior_trace_failure",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "failed",
      input: {}
    }));
    const flush = vi.fn(async () => undefined);
    (store as InMemoryHubStore & { flush?: () => Promise<void> }).flush = flush;
    vi.spyOn(store, "appendBenchTraces").mockRejectedValue(new Error("fixture trace write failed"));

    await resolveHarnessHookOutput(store as HookStore, {
      command: "hook-pretool",
      surface: "codex",
      scope: SCOPE,
      payload: parseHarnessHookPayload(JSON.stringify({
        session_id: "sess_r01_trace_failure",
        tool_name: "github.push_branch",
        tool_input: { repo: "owner/repo", branch: "review" }
      })),
      flags: { ...FLAGS, homeDir }
    });

    expect(flush).toHaveBeenCalledTimes(1);
    const event = store.snapshot().hookEvents.find((item) => item.sessionId === "sess_r01_trace_failure");
    expect(store.snapshot().retrievalReceipts.some((receipt) =>
      receipt.id === event?.metadata?.failurePrecedentRetrievalReceiptId
    )).toBe(true);
    expect(await store.listBenchTraces({ workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId }))
      .toEqual([]);
  });
});
