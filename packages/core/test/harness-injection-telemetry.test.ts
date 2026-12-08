import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildContextBundle } from "../src/context.js";
import {
  CONTEXT_INJECTION_TELEMETRY_METADATA_KEY,
  type ContextInjectionTelemetry
} from "../src/context-stats.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent, evaluateHookEventFromBundle } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { countTokens } from "../src/tokenizer.js";
import type { ContextBundle, HookEvaluationInput, HubDataset, RetrievalItem } from "../src/types.js";

const NOW = "2026-08-23T12:00:00.000Z";
const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_injection_telemetry"
};

function hookInput(eventName: "SessionStart" | "UserPromptSubmit"): HookEvaluationInput {
  return {
    ...scope,
    eventName,
    task: "alpha operating notes"
  };
}

function retrievalDoc(documentId: string, score: number, index: number): RetrievalItem {
  return {
    id: `retrieval_${documentId}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    sourceKind: "docs",
    sourceId: documentId,
    title: `Doc ${index}`,
    content: `alpha operating note ${index}`,
    score,
    tokenCount: 12,
    citationId: `citation_${documentId}`,
    scopePath: `notes/doc-${index}.md`,
    semanticPath: `Serai / Doc ${index}`,
    redactedForEmbedding: false,
    metadata: { documentId }
  };
}

function bundleWithPromptDocs(
  dataset: HubDataset,
  input: HookEvaluationInput,
  items: RetrievalItem[],
  corpusSize: number
): ContextBundle {
  const bundle = buildContextBundle(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    task: input.task,
    lifecycle: input.eventName === "SessionStart" ? "session-start" : "manual"
  });
  return {
    ...bundle,
    items,
    diagnostics: {
      ...bundle.diagnostics,
      counts: {
        ...bundle.diagnostics.counts,
        documents: {
          returned: Math.min(corpusSize, items.length),
          total: corpusSize,
          truncated: corpusSize > items.length
        }
      }
    }
  };
}

function telemetry(metadata: Record<string, unknown> | undefined): ContextInjectionTelemetry | undefined {
  return metadata?.[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY] as ContextInjectionTelemetry | undefined;
}

function addPromptDocument(dataset: HubDataset): void {
  const documentId = "doc_writer_telemetry";
  const revisionId = `${documentId}_rev`;
  const content = "Writer telemetry persistence runbook for the hook render seam.";
  const path = "runbooks/writer-telemetry.md";
  const title = "Writer Telemetry Persistence Runbook";
  dataset.documents.push({
    id: documentId,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    sourceUri: `serai://documents/${scope.workspaceId}/${scope.projectId}/${path}`,
    path,
    title,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: 1,
    contentHash: sha256(content),
    createdBy: scope.actorId,
    updatedBy: scope.actorId,
    createdAt: NOW,
    updatedAt: NOW,
    lastIndexedAt: NOW
  });
  dataset.documentRevisions.push({
    id: revisionId,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    documentId,
    version: 1,
    operation: "create",
    actorId: scope.actorId,
    sourceUri: `serai://documents/${scope.workspaceId}/${scope.projectId}/${path}`,
    path,
    title,
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content,
    contentHash: sha256(content),
    byteLength: Buffer.byteLength(content),
    createdAt: NOW
  });
  dataset.documentChunks.push({
    id: `${documentId}_chunk`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    documentId,
    revisionId,
    chunkIndex: 0,
    content,
    contentHash: sha256(content),
    tokenCount: countTokens(content, "markdown"),
    tokenizerName: "serai-tokenizer",
    tokenizerLibrary: "serai",
    tokenizerLibraryVersion: "0.0.0",
    chunkerVersion: "test",
    embeddingModel: "deterministic-local",
    embeddingDimensions: 1536,
    scopePath: path,
    semanticPath: title,
    metadata: { documentKind: "markdown" },
    createdAt: NOW
  });
}

describe("context-injection telemetry persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    vi.stubEnv("SERAI_TOKENIZER_FAST_ESTIMATE", "0");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each(["SessionStart", "UserPromptSubmit"] as const)(
    "persists matching redacted telemetry on the %s hook event and receipt",
    (eventName) => {
      const dataset = createDemoDataset();
      const input = hookInput(eventName);
      const evaluation = eventName === "SessionStart"
        ? evaluateHookEventFromBundle(
            dataset,
            input,
            bundleWithPromptDocs(dataset, input, [retrievalDoc("doc_writer", 0.2, 0)], 1)
          )
        : (() => {
            vi.stubEnv("SERAI_PROMPT_DOC_INJECTION_MIN_SCORE", "0");
            addPromptDocument(dataset);
            return evaluateHookEvent(dataset, {
              ...input,
              task: "writer telemetry persistence runbook"
            });
          })();
      const receiptTelemetry = telemetry(evaluation.receipt?.metadata);

      expect(receiptTelemetry).toMatchObject({
        hookKind: eventName,
        tokenBudget: 400
      });
      expect(receiptTelemetry!.corpusSize).toBeGreaterThanOrEqual(1);
      expect(receiptTelemetry!.candidateCount).toBeGreaterThanOrEqual(1);
      expect(receiptTelemetry!.eligibleCount).toBeGreaterThanOrEqual(1);
      expect(receiptTelemetry!.selectedCount).toBeGreaterThanOrEqual(1);
      expect(receiptTelemetry!.tokensConsumed).toBeGreaterThan(0);
      expect(receiptTelemetry!.tokensConsumed).toBeLessThanOrEqual(receiptTelemetry!.tokenBudget);
      expect(telemetry(evaluation.event.metadata)).toEqual(receiptTelemetry);

      const store = new InMemoryHubStore(dataset);
      persistHookEvaluationOnHostStore({ store, evaluation, ...scope });
      const snapshot = store.snapshot();
      const persistedReceipt = snapshot.receipts.find((receipt) => receipt.id === evaluation.receipt?.id);
      const persistedEvent = snapshot.hookEvents.find((event) => event.id === evaluation.event.id);

      expect(telemetry(persistedReceipt?.metadata)).toEqual(receiptTelemetry);
      expect(telemetry(persistedEvent?.metadata)).toEqual(receiptTelemetry);
      expect(persistedEvent?.receiptId).toBe(persistedReceipt?.id);
    }
  );

  it("records an adaptive zero-selection decision when eligible content cannot fit the token cap", () => {
    const dataset = createDemoDataset();
    const input = hookInput("SessionStart");
    const tokenHeavy = "🧠".repeat(300);
    const item = {
      ...retrievalDoc("doc_token_cap", 0.2, 0),
      title: tokenHeavy,
      content: tokenHeavy,
      scopePath: `${tokenHeavy}.md`
    };
    const evaluation = evaluateHookEventFromBundle(
      dataset,
      input,
      bundleWithPromptDocs(dataset, input, [item], 2_000)
    );
    const receiptTelemetry = telemetry(evaluation.receipt?.metadata);

    expect(receiptTelemetry).toMatchObject({
      thresholdSource: "adaptive-corpus",
      tokenBudget: 400,
      tokensConsumed: 0,
      corpusSize: 2_000,
      candidateCount: 1,
      eligibleCount: 1,
      selectedCount: 0,
      documents: []
    });
    expect(telemetry(evaluation.event.metadata)).toEqual(receiptTelemetry);
    expect(String(evaluation.event.metadata?.additionalContext)).not.toContain("Relevant workspace documents");
  });

  it("keeps telemetry silent when prompt-document injection is disabled", () => {
    vi.stubEnv("SERAI_PROMPT_DOC_INJECTION_DISABLED", "1");
    const dataset = createDemoDataset();
    const input = hookInput("SessionStart");
    const evaluation = evaluateHookEventFromBundle(
      dataset,
      input,
      bundleWithPromptDocs(dataset, input, [retrievalDoc("doc_disabled", 0.2, 0)], 1)
    );

    expect(telemetry(evaluation.receipt?.metadata)).toBeUndefined();
    expect(telemetry(evaluation.event.metadata)).toBeUndefined();
  });
});

describe("session document delivery", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
  afterEach(() => { vi.useRealTimers(); });

  it("suppresses already delivered documents across prompts, but delivers a changed revision", () => {
    const dataset = createDemoDataset();
    addPromptDocument(dataset);
    const input: HookEvaluationInput = { ...scope, eventName: "UserPromptSubmit", task: "writer telemetry persistence runbook" };
    const first = evaluateHookEvent(dataset, input);
    expect(first.event.metadata?.additionalContext).toContain("Relevant workspace documents");
    const deliveries = first.receipt?.metadata?.documentContextDeliveries;
    expect(deliveries).toEqual(expect.arrayContaining([expect.objectContaining({
      hash: expect.stringMatching(/^[a-f0-9]{64}$/), lineHash: expect.stringMatching(/^[a-f0-9]{64}$/)
    })]));
    expect(JSON.stringify(deliveries)).not.toContain("Writer telemetry");
    dataset.hookEvents.push(first.event);
    const second = evaluateHookEvent(dataset, input);
    expect(String(second.event.metadata?.additionalContext ?? "")).not.toContain("Relevant workspace documents");
    expect(telemetry(second.receipt?.metadata)?.documents).toEqual([]);
    for (let prompt = 0; prompt < 40; prompt += 1) {
      const repeated = evaluateHookEvent(dataset, input);
      expect(String(repeated.event.metadata?.additionalContext ?? "")).not.toContain("Relevant workspace documents");
      dataset.hookEvents.push(repeated.event);
    }
    const doc = dataset.documents.find((row) => row.id === "doc_writer_telemetry")!;
    doc.currentRevisionId = "doc_writer_telemetry_rev2";
    const revision = dataset.documentRevisions.find((row) => row.documentId === doc.id)!;
    dataset.documentRevisions.push({ ...revision, id: doc.currentRevisionId, version: 2 });
    const chunk = dataset.documentChunks.find((row) => row.documentId === doc.id)!;
    dataset.documentChunks.push({ ...chunk, id: "doc_writer_telemetry_chunk2", revisionId: doc.currentRevisionId });
    const changed = evaluateHookEvent(dataset, input);
    expect(changed.event.metadata?.additionalContext).toContain("Relevant workspace documents");
  }, 30_000);

  it.each(["sessionId", "actorId", "surface", "projectId", "workspaceId"] as const)("does not suppress from another %s", (field) => {
    const dataset = createDemoDataset();
    addPromptDocument(dataset);
    const input: HookEvaluationInput = { ...scope, eventName: "UserPromptSubmit", task: "writer telemetry persistence runbook" };
    const first = evaluateHookEvent(dataset, input);
    dataset.hookEvents.push({ ...first.event, [field]: `different_${field}` } as typeof first.event);
    expect(evaluateHookEvent(dataset, input).event.metadata?.additionalContext).toContain("Relevant workspace documents");
  });

  it("retries an excerpt that was cut before its final line was completely delivered", () => {
    const dataset = createDemoDataset();
    addPromptDocument(dataset);
    const input: HookEvaluationInput = { ...scope, eventName: "UserPromptSubmit", task: "writer telemetry persistence runbook" };
    const first = evaluateHookEvent(dataset, input);
    const text = String(first.event.metadata?.additionalContext);
    dataset.hookEvents.push({ ...first.event, metadata: { ...first.event.metadata, additionalContext: text.slice(0, -1) } });
    expect(evaluateHookEvent(dataset, input).event.metadata?.additionalContext).toContain("Relevant workspace documents");
  });

  it("does not suppress sessionless calls or documents merely selected but not emitted", () => {
    const dataset = createDemoDataset();
    addPromptDocument(dataset);
    const input: HookEvaluationInput = { ...scope, eventName: "UserPromptSubmit", task: "writer telemetry persistence runbook" };
    const first = evaluateHookEvent(dataset, input);
    dataset.hookEvents.push({ ...first.event, metadata: { ...first.event.metadata, additionalContext: "" } });
    expect(evaluateHookEvent(dataset, input).event.metadata?.additionalContext).toContain("Relevant workspace documents");
    const sessionless = { ...input, sessionId: undefined };
    dataset.hookEvents.push(evaluateHookEvent(dataset, sessionless).event);
    expect(evaluateHookEvent(dataset, sessionless).event.metadata?.additionalContext).toContain("Relevant workspace documents");
  });
});
