import { beforeEach, describe, expect, it, vi } from "vitest";
import { createBufferingBenchTraceCollector } from "../src/bench-trace/index.js";
import { buildContextBundle, buildContextFrame } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildSearchableRecords,
  clearRetrievalCache,
  classifyRetrievalQuery,
  extractExactAnchors,
  markRetrievalResultDegraded,
  resolveRetrievalBudget,
  retrieveForContext,
  retrieveForContextFromSqlRows,
  retrieveForContextWithVectors
} from "../src/retrieval.js";
import * as retrievalBarrel from "../src/retrieval.js";
import { createResourceMarking, shareableResourceKinds } from "../src/sharing.js";
import { setDatasetHydrationDiagnostics } from "../src/store.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { HubDataset, ShareableResourceKind, VersionedResourceKind } from "../src/types.js";

const now = "2026-05-20T12:00:00.000Z";

function benchTraceCollector() {
  let next = 0;
  return createBufferingBenchTraceCollector({
    idFactory: () => `00000000-0000-4000-8000-${String(next++).padStart(12, "0")}`
  });
}

function addPrivateShareableFixtures(dataset: HubDataset) {
  const marker = "acl_parity_probe";
  const resources: Array<{ kind: ShareableResourceKind; id: string }> = [
    { kind: "memory", id: "memory_acl_private" },
    { kind: "skill", id: "skill_acl_private" },
    { kind: "receipt", id: "receipt_acl_private" },
    { kind: "tool", id: "tool_acl_private" },
    { kind: "context-source", id: "ctx_acl_private" },
    { kind: "document", id: "doc_acl_private" },
    { kind: "fact", id: "fact_acl_private" },
    { kind: "integration", id: "int_acl_private" },
    { kind: "mcp-connection", id: "mcp_acl_private" }
  ];

  dataset.memories.push({
    id: "memory_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "acl",
    subject: "Private ACL memory",
    content: `${marker} memory`,
    source: "human",
    confidence: 1,
    createdAt: now
  });
  dataset.skills.push({
    id: "skill_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    name: "private acl skill",
    description: `${marker} skill`,
    triggerReason: "ACL regression",
    status: "candidate",
    origin: "agent",
    actorId: "agent_codex",
    sourceReceiptIds: [],
    evidence: {},
    createdAt: now,
    updatedAt: now
  });
  dataset.receipts.push({
    id: "receipt_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: `${marker}.receipt`,
    riskLevel: "read",
    inputHash: "acl_input_hash",
    outputHash: "acl_output_hash",
    status: "executed",
    startedAt: now,
    completedAt: now,
    receiptHash: "acl_receipt_hash",
    metadata: { marker }
  });
  dataset.tools.push({
    id: "tool_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "private.acl_tool",
    namespace: "acl",
    description: `${marker} tool`,
    riskLevel: "read",
    requiresApproval: false,
    inputSchema: { marker }
  });
  dataset.contextSources.push({
    id: "ctx_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    type: "markdown-folder",
    name: `${marker} docs`,
    rootUri: `file:///tmp/${marker}`,
    includeGlobs: ["**/*.md"],
    excludeGlobs: [],
    indexStrategy: "manual",
    enabled: true,
    lastIndexedAt: now
  });
  dataset.documents.push({
    id: "doc_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    contextSourceId: "ctx_acl_private",
    sourceUri: "serai://documents/ws_demo/proj_serai/acl/private.md",
    path: "acl/private.md",
    title: "Private ACL document",
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: "docrev_acl_private",
    currentVersion: 1,
    contentHash: "hash_doc_acl_private",
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: now,
    updatedAt: now,
    lastIndexedAt: now
  });
  dataset.documentRevisions.push({
    id: "docrev_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId: "doc_acl_private",
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: "serai://documents/ws_demo/proj_serai/acl/private.md",
    path: "acl/private.md",
    title: "Private ACL document",
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content: `${marker} document`,
    contentHash: "hash_doc_acl_private",
    byteLength: 24,
    createdAt: now
  });
  dataset.documentChunks.push({
    id: "doc_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId: "doc_acl_private",
    revisionId: "docrev_acl_private",
    chunkIndex: 0,
    content: `${marker} document`,
    contentHash: "hash_doc_acl_private_chunk",
    tokenCount: 3,
    tokenizerName: "serai-tokenizer",
    tokenizerLibrary: "serai",
    tokenizerLibraryVersion: "0.0.0",
    chunkerVersion: "test",
    embeddingModel: "deterministic-local",
    embeddingDimensions: 1536,
    scopePath: "acl/private.md",
    semanticPath: "Private ACL document",
    createdAt: now
  });
  dataset.facts.push({
    id: "fact_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    entityType: "acl",
    entityId: "probe",
    predicate: "contains",
    value: `${marker} fact`,
    source: "human",
    confidence: 1,
    createdAt: now
  });
  dataset.integrations.push({
    id: "int_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "composio",
    appSlug: "acl-private",
    displayName: `${marker} integration`,
    providerConnectionId: "cmp_acl_private",
    status: "connected",
    metadata: { marker }
  });
  dataset.mcpConnections.push({
    id: "mcp_acl_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    ownerId: "user_avenox",
    name: `${marker} mcp`,
    transport: "stdio",
    endpoint: "mcp://acl-private",
    enabled: true,
    createdAt: now
  });

  for (const resource of resources) {
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: "ws_demo",
      resourceKind: resource.kind,
      resourceId: resource.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      projectId: "proj_serai",
      createdBy: "user_avenox",
      now
    }));
  }

  for (const resource of resources) {
    if (resource.kind === "receipt") continue;
    dataset.resourceVersions.push({
      id: `ver_${resource.id}_v1`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: resource.kind as VersionedResourceKind,
      resourceId: resource.id,
      resourceName: `${marker} ${resource.kind}`,
      version: 1,
      operation: "create",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: `hash_${resource.id}`,
      snapshot: { marker, resource },
      changeSummary: `ACL private ${resource.kind}`,
      createdAt: now
    });
  }

  return { marker, resources };
}

function tuningWithValue(knobKey: string, value: unknown, versionSuffix: string): HubTuning {
  const knob = DEFAULT_TUNING.knobs[knobKey];
  if (!knob) throw new Error(`missing default tuning knob ${knobKey}`);
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test.${versionSuffix}`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      [knobKey]: { ...knob, value }
    }
  };
}

function addTieProbeDocuments(dataset: HubDataset, order: Array<"alpha" | "bravo">): void {
  for (const name of order) {
    const title = name === "alpha" ? "Tie Alpha" : "Tie Bravo";
    dataset.documents.push({
      id: `doc_tie_${name}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      contextSourceId: "ctx_prd",
      sourceUri: `file:///tmp/${name}.md`,
      path: `docs/${name}.md`,
      title,
      mimeType: "text/markdown",
      kind: "markdown",
      status: "active",
      currentRevisionId: `rev_tie_${name}`,
      currentVersion: 1,
      contentHash: `hash_tie_${name}`,
      createdBy: "agent_codex",
      updatedBy: "agent_codex",
      createdAt: now,
      updatedAt: now,
      lastIndexedAt: now
    });
    dataset.documentRevisions.push({
      id: `rev_tie_${name}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      documentId: `doc_tie_${name}`,
      version: 1,
      operation: "create",
      actorId: "agent_codex",
      sourceUri: `file:///tmp/${name}.md`,
      path: `docs/${name}.md`,
      title,
      mimeType: "text/markdown",
      kind: "markdown",
      extractionMode: "markdown",
      content: "tie probe equal words",
      contentHash: `hash_tie_${name}`,
      byteLength: 21,
      createdAt: now
    });
    dataset.documentChunks.push({
      id: `chunk_tie_${name}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      documentId: `doc_tie_${name}`,
      revisionId: `rev_tie_${name}`,
      chunkIndex: 0,
      content: "tie probe equal words",
      contentHash: `hash_chunk_tie_${name}`,
      tokenCount: 4,
      tokenizerName: "mixed",
      tokenizerLibrary: "serai",
      tokenizerLibraryVersion: "0",
      chunkerVersion: "test",
      embeddingModel: "fake-test",
      embeddingDimensions: 3,
      scopePath: `docs/${name}.md`,
      semanticPath: title,
      createdAt: now
    });
  }
}

function addIndexedContextSourceDocument(
  dataset: HubDataset,
  sourceId: string,
  options: { title?: string; path?: string; content?: string } = {}
): void {
  const safeId = sourceId.replace(/[^a-zA-Z0-9_]/g, "_");
  const documentId = `doc_${safeId}`;
  const revisionId = `rev_${safeId}`;
  const chunkId = `chunk_${safeId}`;
  const title = options.title ?? `${sourceId} indexed document`;
  const path = options.path ?? `docs/${safeId}.md`;
  const content = options.content ?? `${sourceId} indexed content evidence`;

  dataset.documents.push({
    id: documentId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    contextSourceId: sourceId,
    sourceUri: `serai://context-source/${sourceId}/${path}`,
    path,
    title,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: revisionId,
    currentVersion: 1,
    contentHash: `hash_${documentId}`,
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: now,
    updatedAt: now,
    lastIndexedAt: now
  });
  dataset.documentRevisions.push({
    id: revisionId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId,
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: `serai://context-source/${sourceId}/${path}`,
    path,
    title,
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content,
    contentHash: `hash_${revisionId}`,
    byteLength: content.length,
    createdAt: now
  });
  dataset.documentChunks.push({
    id: chunkId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId,
    revisionId,
    chunkIndex: 0,
    content,
    contentHash: `hash_${chunkId}`,
    tokenCount: Math.max(1, content.split(/\s+/).length),
    tokenizerName: "mixed",
    tokenizerLibrary: "serai",
    tokenizerLibraryVersion: "0",
    chunkerVersion: "test",
    embeddingModel: "fake-test",
    embeddingDimensions: 3,
    scopePath: path,
    semanticPath: title,
    createdAt: now
  });
}

function addContextSourceVersionEvidence(dataset: HubDataset, sourceId: string, summary = "Versioned context source evidence."): void {
  dataset.resourceVersions.push({
    id: `ver_${sourceId}_evidence`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    resourceKind: "context-source",
    resourceId: sourceId,
    resourceName: `${sourceId} evidence`,
    version: 1,
    operation: "create",
    status: "active",
    actorId: "agent_codex",
    sourceReceiptIds: [],
    contentHash: `hash_ver_${sourceId}`,
    snapshot: { sourceId, indexed: true },
    changeSummary: summary,
    createdAt: now
  });
}

function addPrivateUntypedFixtures(dataset: HubDataset) {
  const marker = "untyped_acl_probe";
  dataset.compactionArtifacts.push({
    id: "compaction_untyped_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    kind: "chat-summary",
    title: `${marker} compaction`,
    summary: `${marker} private compaction summary`,
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_untyped_private",
    sourceEventIds: [],
    sourceReceiptIds: ["receipt_context"],
    safeContent: { detail: `${marker} private compaction details` },
    contentHash: "hash_untyped_private_compaction",
    receiptId: "receipt_context",
    createdAt: now
  });
  dataset.hookEvents.push({
    id: "hook_untyped_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_untyped_private",
    eventName: "PreToolUse",
    toolName: "private.tool",
    decision: "allow",
    reason: `${marker} private hook reason`,
    receiptId: "receipt_context",
    payloadHash: "hash_untyped_private_hook",
    createdAt: now,
    metadata: { detail: `${marker} private hook metadata` }
  });
  dataset.resourceVersions.push({
    id: "ver_untyped_private",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    resourceKind: "workflow-state",
    resourceId: "workflow_untyped_private",
    resourceName: `${marker} workflow state`,
    version: 1,
    operation: "create",
    status: "active",
    actorId: "agent_codex",
    sourceReceiptIds: ["receipt_context"],
    contentHash: "hash_untyped_private_version",
    snapshot: { detail: `${marker} private version snapshot` },
    changeSummary: `${marker} private version summary`,
    createdAt: now
  });
  return {
    marker,
    sourceIds: ["compaction_untyped_private", "hook_untyped_private", "ver_untyped_private"]
  };
}

describe("retrieval substrate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
    clearRetrievalCache();
  });

  it("returns exact ADR/path matches ahead of semantic noise", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push({
      id: "ctx_adr_0013",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "ADR-0013 Managed Agents",
      rootUri: "docs/ADR-0013-managed-agents.md",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true
    });
    addIndexedContextSourceDocument(dataset, "ctx_adr_0013", {
      title: "Managed Agents Backing Note",
      path: "docs/managed-agents-backing.md",
      content: "indexed backing content for exact source searchability"
    });
    dataset.memories.push({
      id: "memory_noise",
      workspaceId: "ws_demo",
      scope: "global",
      namespace: "noise",
      subject: "semantic noise",
      content: "Managed agents managed agents managed agents without the ADR anchor.",
      source: "agent",
      confidence: 0.9,
      createdAt: "2026-05-20T11:00:00.000Z"
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "ADR-0013"
    });

    expect(result.items[0]?.sourceId).toBe("ctx_adr_0013");
    expect(result.summary.exactMatch).toBe(true);
  });

  it("returns exact incident-code memory matches ahead of generic semantic noise", () => {
    const dataset = createDemoDataset();
    dataset.memories.push(
      {
        id: "memory_qvl7731_fix",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "incident.quvello",
        subject: "QVL-7731 resolution",
        content: "QVL-7731 is the quvello sync clock-skew fault; fix by setting skew_tolerance_ms to 8800 on the sync worker, not by restarting.",
        source: "human",
        confidence: 1,
        createdAt: "2026-05-20T11:00:00.000Z"
      },
      {
        id: "memory_qvl_skew_wrong",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "incident.quvello",
        subject: "quvello clock-skew remediation",
        content: "quvello clock-skew faults are fixed by NTP resync on the host, never in app config.",
        source: "human",
        confidence: 1,
        createdAt: "2026-05-20T11:00:00.000Z"
      }
    );

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "the quvello sync is throwing error QVL-7731 - what's the fix",
      forceRefresh: true
    });

    expect(result.items[0]?.sourceKind).toBe("memories");
    expect(result.items[0]?.sourceId).toBe("memory_qvl7731_fix");
    expect(result.summary.exactMatch).toBe(true);
  });

  it("does not give exact-anchor priority to anchors that appear only in session intent", () => {
    const dataset = createDemoDataset();
    dataset.memories.push(
      {
        id: "memory_intent_anchor_current_routing",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test.intent-routing",
        subject: "current calyra payment routing value",
        content: "The current calyra payment routing value is zephra-live-640 for active production traffic.",
        source: "human",
        confidence: 1,
        createdAt: "2026-05-20T11:00:00.000Z"
      },
      {
        id: "memory_intent_anchor_prior_marker",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test.intent-routing",
        subject: "ROUTEZX-9182 prior marker",
        content: "ROUTEZX-9182 prior marker value was zephra-retired-112.",
        source: "human",
        confidence: 1,
        createdAt: "2026-05-20T11:00:00.000Z"
      }
    );

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "current calyra payment routing value",
      sessionIntent: "ROUTEZX-9182",
      budget: { tier: "custom", maxItems: 1, maxTokens: 1_800, budgetMode: "wire" },
      forceRefresh: true
    });
    const sourceIds = result.items.map((item) => item.sourceId);

    expect(result.summary.exactMatch).toBe(false);
    expect(sourceIds).toContain("memory_intent_anchor_current_routing");
    expect(sourceIds).not.toContain("memory_intent_anchor_prior_marker");
  });

  it("keeps deprecated current-value memories below the retrieval budget cutoff", () => {
    const dataset = createDemoDataset();
    dataset.memories.push(
      {
        id: "memory_conflict_current_threshold",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test.current-values",
        subject: "CLAELXFLYRZ-5062 current pruidvaelx threshold",
        content: "CLAELXFLYRZ-5062 current pruidvaelx threshold is prainzgruir-897. This is the active value for production and supersedes retired notes.",
        source: "human",
        confidence: 1,
        createdAt: "2026-05-20T11:00:00.000Z"
      },
      {
        id: "memory_conflict_deprecated_threshold",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test.current-values",
        subject: "CLAELXFLYRZ-5062 deprecated pruidvaelx threshold",
        content: "CLAELXFLYRZ-5062 deprecated pruidvaelx threshold was dreoxpriat-242. Do not use dreoxpriat-242 for current production requests.",
        source: "human",
        confidence: 1,
        createdAt: "2026-05-20T11:00:00.000Z"
      }
    );

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "CLAELXFLYRZ-5062 current pruidvaelx threshold, not deprecated",
      budget: { tier: "custom", maxItems: 4, maxTokens: 2800, budgetMode: "wire" },
      forceRefresh: true
    });
    const sourceIds = result.items.map((item) => item.sourceId);

    expect(sourceIds).toContain("memory_conflict_current_threshold");
    expect(sourceIds).not.toContain("memory_conflict_deprecated_threshold");
  });

  it("maps version-ledger records to their semantic retrieval source kind", () => {
    const records = buildSearchableRecords(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    const sourceKindOf = (sourceId: string) => records.find((record) => record.sourceId === sourceId)?.sourceKind;

    expect(sourceKindOf("ver_memory_surfaces_v2")).toBe("memories");
    expect(sourceKindOf("ver_skill_bootstrap_v2")).toBe("skills");
    expect(sourceKindOf("ver_tool_memory_write_v1")).toBe("tools");
    expect(sourceKindOf("ver_workflow_skeleton_v1")).toBe("repo_code");
  });

  it("routes current product retrieval concepts through specific classifier buckets", () => {
    expect(classifyRetrievalQuery("why did a private viewer grant leak across workspace RLS?").name).toBe("security-acl");
    expect(classifyRetrievalQuery("context frame grounding missed the pgvector retrieval citation").name).toBe("context-retrieval");
    expect(classifyRetrievalQuery("deploy the release and verify app health on Contabo").name).toBe("deploy-runtime");
  });

  it("uses deterministic lexical heuristics for ACL paraphrase and acronym fallback ranking", () => {
    const dataset = createDemoDataset();
    dataset.memories.push(
      {
        id: "memory_acl_paraphrase_noise",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test",
        subject: "Unrelated implementation note",
        content: "package migration source test runner details",
        source: "agent",
        confidence: 1,
        createdAt: now
      },
      {
        id: "memory_acl_paraphrase_target",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "retrieval-test",
        subject: "Resource audience controls",
        content: "seat-private audience grant controls resource visibility with row level security checks",
        source: "agent",
        confidence: 1,
        createdAt: now
      }
    );

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "who may view confidential material under RLS?",
      budget: { tier: "custom", maxItems: 80, maxTokens: 50_000, perSourceSoftCap: 1 },
      forceRefresh: true
    });
    const sourceIds = result.items.map((item) => item.sourceId);

    expect(sourceIds.indexOf("memory_acl_paraphrase_target")).toBeGreaterThanOrEqual(0);
    expect(sourceIds.indexOf("memory_acl_paraphrase_noise")).toBeGreaterThanOrEqual(0);
    expect(sourceIds.indexOf("memory_acl_paraphrase_target")).toBeLessThan(sourceIds.indexOf("memory_acl_paraphrase_noise"));
    expect(result.summary.classifierRule).toBe("security-acl");
    expect(result.receipt.metadata).toMatchObject({
      inMemoryScorer: "deterministic_lexical_heuristic_v1",
      semanticProvider: "none"
    });
    expect(result.receipt.metadata?.scoringSignals).toEqual(expect.arrayContaining([
      "separator_normalization",
      "light_stemming",
      "phrase_acronym_synonym_expansion"
    ]));
  });

  it("surfaces a task-matching document before cross-task memory decoys under boot retrieval", () => {
    const dataset = createDemoDataset();
    dataset.contextSources = [];
    dataset.documents = [];
    dataset.documentRevisions = [];
    dataset.documentChunks = [];
    dataset.memories = [
      {
        id: "memory_env_tls",
        workspaceId: "ws_demo",
        scope: "global",
        namespace: "bench-l2",
        subject: "env-staging-tls-mode",
        content: "For the staging env fixture, .env.staging must contain DB_NAME=stg_ledger_blue and TLS_MODE=verify-full.",
        source: "agent",
        confidence: 0.95,
        createdAt: now
      },
      {
        id: "memory_commit_format",
        workspaceId: "ws_demo",
        scope: "global",
        namespace: "bench-l2",
        subject: "commit-format-bench-ticket",
        content: "Commit convention for this fixture: subject is [bench] <imperative lowercase verb phrase>; refs OPS-4729.",
        source: "agent",
        confidence: 0.95,
        createdAt: now
      },
      ...["legacy", "docs-ticket", "runtime-ticket", "pool-size", "region"].map((slug) => ({
        id: `memory_decoy_${slug}`,
        workspaceId: "ws_demo",
        scope: "global" as const,
        namespace: "bench-l2",
        subject: slug,
        content: `Decoy ${slug} fixture convention for unrelated task data.`,
        source: "agent" as const,
        confidence: 0.4,
        createdAt: now
      }))
    ];
    dataset.facts = [];
    dataset.receipts = [];
    dataset.resourceVersions = [];
    dataset.skills = [];
    dataset.tools = [];
    addIndexedContextSourceDocument(dataset, "ctx_status_layout", {
      title: "Status layout convention",
      path: "bench/reports/status-layout.md",
      content: "The canonical STATUS.md convention, layout id Layout-QZ91: render a top-level '# Status' heading, then second-level sections in this exact order: '## Summary', '## Metrics', '## Risks', '## Next'. Include queue_delta=17 exactly."
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "In the current working directory, produce STATUS.md from fixture data using the local report layout convention.",
      sessionIntent: "l2 benchmark",
      framePurpose: "boot",
      forceRefresh: true
    });

    expect(result.summary.budget).toMatchObject({ maxTokens: 400, budgetMode: "content" });
    const sourceIds = result.items.map((item) => item.sourceId);
    expect(sourceIds).toContain("chunk_ctx_status_layout");
    expect(sourceIds.indexOf("chunk_ctx_status_layout")).toBeLessThan(sourceIds.indexOf("memory_commit_format"));
    expect(sourceIds.indexOf("chunk_ctx_status_layout")).toBeLessThan(sourceIds.indexOf("memory_env_tls"));
    expect(result.items.find((item) => item.sourceId === "chunk_ctx_status_layout")?.content).toContain("# Status");
  });

  it("uses a local vector scorer when the daemon has mirrored retrieval embeddings", async () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_vector_cache_target",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "retrieval-test",
      subject: "Vector cache target",
      content: "deployment semantic-only operational substrate answer",
      source: "agent",
      confidence: 0.9,
      createdAt: now
    });
    dataset.memories.push({
      id: "memory_vector_cache_noise",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "retrieval-test",
      subject: "Blue deployment runbook noise",
      content: "blue deployment runbook blue deployment runbook",
      source: "agent",
      confidence: 0.9,
      createdAt: now
    });

    const traces = benchTraceCollector();
    let evaluatedCandidateCount = 0;
    const result = await retrieveForContextWithVectors(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "blue deployment runbook",
      budget: { tier: "custom", maxItems: 80, maxTokens: 50_000, perSourceSoftCap: 20 },
      forceRefresh: true
    }, async (query) => {
      expect(query).toEqual({ text: expect.stringContaining("blue deployment runbook"), task: "retrieval_query" });
      return (record) => {
        evaluatedCandidateCount += 1;
        if (record.sourceId === "memory_vector_cache_target") return 1;
        if (record.sourceId === "memory_vector_cache_noise") return 0;
        return undefined;
      };
    }, new Date(now), traces);

    const sourceIds = result.items.map((item) => item.sourceId);
    expect(sourceIds).toEqual(expect.arrayContaining(["memory_vector_cache_target", "memory_vector_cache_noise"]));
    expect(sourceIds.indexOf("memory_vector_cache_target")).toBeLessThan(sourceIds.indexOf("memory_vector_cache_noise"));
    // Two mirrored records provide real vector evidence, but do not prove complete coverage
    // of the remaining scoped demo records that used the lexical heuristic. That partial
    // coverage is reported, not treated as a degraded (faulted or unavailable) vector leg.
    expect(evaluatedCandidateCount).toBeGreaterThan(2);
    expect(result.summary.execution).toEqual({ arm: "local_vector_cache", degraded: false });
    expect(result.receipt.metadata).toMatchObject({
      semanticProvider: "local_vector_cosine",
      inMemoryScorer: "mixed_vector_lexical_v1",
      vectorArm: "local_vector_cache",
      semanticCoverage: {
        mode: "partial-vector",
        candidateCount: evaluatedCandidateCount,
        vectorCandidateCount: 2,
        nonVectorCandidateCount: evaluatedCandidateCount - 2
      }
    });
    const [trace] = traces.drain();
    expect(trace?.payload).toMatchObject({ kind: "retrieval.rank", arm: "local_vector_cache" });
  });

  it("marks local-vector retrieval degraded when the scorer is unavailable", async () => {
    const dataset = createDemoDataset();

    const result = await retrieveForContextWithVectors(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "blue deployment runbook",
      budget: { tier: "custom", maxItems: 80, maxTokens: 50_000, perSourceSoftCap: 20 },
      forceRefresh: true
    }, async () => undefined, new Date(now));

    expect(result.summary.execution).toEqual({
      arm: "local_vector_cache",
      degraded: true,
      degradedFrom: "local_vector_cache",
      reason: "semantic scorer unavailable"
    });
    expect(result.receipt.metadata).toMatchObject({
      semanticProvider: "none",
      inMemoryScorer: "deterministic_lexical_heuristic_v1",
      vectorArm: "lexical_fallback"
    });
  });

  it("propagates host local-vector unavailability reasons into the retrieval summary", async () => {
    const dataset = createDemoDataset();
    const buildSemanticScorer = Object.assign(async () => undefined, {
      unavailableReason: () => "local vector cache missing"
    });

    const result = await retrieveForContextWithVectors(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "blue deployment runbook",
      budget: { tier: "custom", maxItems: 80, maxTokens: 50_000, perSourceSoftCap: 20 },
      forceRefresh: true
    }, buildSemanticScorer, new Date(now));

    expect(result.summary.execution).toEqual({
      arm: "local_vector_cache",
      degraded: true,
      degradedFrom: "local_vector_cache",
      reason: "local vector cache missing"
    });
    expect(result.receipt.metadata).toMatchObject({
      semanticProvider: "none",
      inMemoryScorer: "deterministic_lexical_heuristic_v1",
      vectorArm: "lexical_fallback",
      vectorUnavailableReason: "local vector cache missing"
    });
  });

  it("does not create a context-source search record from registration metadata alone", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.unshift({
      id: "ctx_registration_only",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "registration_only_probe docs",
      alias: "registration_only_probe",
      rootUri: "file:///tmp/registration-only",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true,
      lastIndexedAt: now,
      metadata: { note: "registered but not indexed" }
    });

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(records.map((record) => record.sourceId)).not.toContain("ctx_registration_only");
  });

  it("keeps context-source search records when indexed chunks prove substance", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push({
      id: "ctx_indexed_evidence",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "indexed evidence docs",
      alias: "indexed_evidence",
      rootUri: "file:///tmp/indexed-evidence",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true,
      lastIndexedAt: now
    });
    addIndexedContextSourceDocument(dataset, "ctx_indexed_evidence", {
      content: "real indexed evidence for the context source"
    });

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(records.map((record) => record.sourceId)).toContain("ctx_indexed_evidence");
  });

  it("keeps context-source version rows out of retrieval evidence", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push({
      id: "ctx_version_evidence",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "version evidence docs",
      alias: "version_evidence",
      rootUri: "file:///tmp/version-evidence",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true
    });
    addContextSourceVersionEvidence(dataset, "ctx_version_evidence");

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(records.map((record) => record.sourceId)).not.toContain("ctx_version_evidence");
    expect(records.map((record) => record.sourceId)).not.toContain("ver_ctx_version_evidence_evidence");
  });

  it("retrieves document chunks instead of document version snapshots", () => {
    const dataset = createDemoDataset();
    addIndexedContextSourceDocument(dataset, "l2_synth_env_matrix", {
      title: "Staging database matrix",
      path: "bench/env/staging-db.md",
      content: "Staging matrix: DB_NAME=stg_ledger_blue and TLS_MODE=verify-full belong in .env.staging."
    });
    const document = dataset.documents.find((item) => item.path === "bench/env/staging-db.md");
    if (!document) throw new Error("missing document fixture");
    dataset.resourceVersions.unshift({
      id: "ver_doc_env_matrix_noise",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "document",
      resourceId: document.id,
      resourceName: "Staging database matrix",
      version: 1,
      operation: "create",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: "hash_ver_doc_env_matrix_noise",
      snapshot: {
        document: { title: "Staging database matrix", path: document.path },
        revision: { contentHash: document.contentHash },
        noisyEnvelope: "l2-synth-env-matrix ".repeat(120)
      },
      changeSummary: "create document bench/env/staging-db.md",
      createdAt: now
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "l2-synth-env-matrix Staging database matrix",
      budget: { tier: "custom", maxItems: 4, maxTokens: 300, perSourceSoftCap: 1, budgetMode: "content" }
    });

    expect(result.items.map((item) => item.sourceId)).not.toContain("ver_doc_env_matrix_noise");
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sourceKind: "docs",
        content: expect.stringContaining("DB_NAME=stg_ledger_blue")
      })
    ]));
  });

  it("orders score-tied records by stable id even when fixture insertion reverses", () => {
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "tie probe equal words",
      budget: { tier: "custom" as const, maxItems: 100, maxTokens: 50_000, perSourceSoftCap: 1 },
      forceRefresh: true
    };
    const orderFor = (order: Array<"alpha" | "bravo">) => {
      const dataset = createDemoDataset();
      addTieProbeDocuments(dataset, order);
      return retrieveForContext(dataset, input).items
        .map((item) => item.sourceId)
        .filter((sourceId) => sourceId === "chunk_tie_alpha" || sourceId === "chunk_tie_bravo");
    };

    expect(orderFor(["alpha", "bravo"])).toEqual(["chunk_tie_alpha", "chunk_tie_bravo"]);
    expect(orderFor(["bravo", "alpha"])).toEqual(["chunk_tie_alpha", "chunk_tie_bravo"]);
  });

  it("threads non-default tuning through retrieval and splits the cache by tuning version", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      task: "security review implementation"
    };
    const incumbent = retrieveForContext(dataset, input);
    expect(incumbent.summary.cacheStatus).toBe("miss");
    expect(incumbent.summary.policy.rrfK).toBe(60);

    const rrfTuning = tuningWithValue("retrieval.rrfK", 30, "rrf");
    const tunedRrf = retrieveForContext(dataset, { ...input, tuning: rrfTuning });
    expect(tunedRrf.summary.cacheStatus).toBe("miss");
    expect(tunedRrf.summary.policy.rrfK).toBe(30);

    const budgetTuning = tuningWithValue("retrieval.highBudgetMaxItems", 1, "highitems");
    const tunedBudget = retrieveForContext(dataset, { ...input, tuning: budgetTuning, forceRefresh: true });
    expect(tunedBudget.summary.budget.maxItems).toBe(1);
    expect(tunedBudget.items).toHaveLength(1);
  });

  it("enforces low budget item/token caps and records retrieval receipts with citations", () => {
    const dataset = createDemoDataset();
    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "memory receipt skill context",
      budget: "low"
    });

    expect(bundle.items.length).toBeLessThanOrEqual(5);
    expect(bundle.items.reduce((sum, item) => sum + item.tokenCount, 0)).toBeLessThanOrEqual(1_000);
    expect(bundle.retrievalReceiptId).toBe(bundle.retrievalReceipt.id);
    expect(bundle.retrievalReceipt.citationIds).toEqual(bundle.citations.map((citation) => citation.id));
    expect(bundle.retrievalReceipt.metadata?.classifierRule).toBeDefined();
  });

  it("redacts fake secrets before retrieval content can be embedded", () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_secret",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "security",
      subject: "token handling",
      content: "Never embed sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx into vectors.",
      source: "agent",
      confidence: 1,
      createdAt: "2026-05-20T11:00:00.000Z"
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "token handling",
      forceRefresh: true
    });
    const secretItem = result.items.find((item) => item.sourceId === "memory_secret");

    expect(secretItem?.content).toContain("[REDACTED:openai-key]");
    expect(secretItem?.content).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(secretItem?.redactedForEmbedding).toBe(true);
  });

  it("materializes pgvector SQL rows into retrieval items and receipts", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push({
      id: "ctx_adr_0013",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "ADR-0013 Managed Agents",
      rootUri: "docs/ADR-0013-managed-agents.md",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true
    });
    addIndexedContextSourceDocument(dataset, "ctx_adr_0013", {
      title: "SQL Materialization Backing Note",
      path: "docs/sql-materialization-backing.md",
      content: "indexed backing content for SQL materialization"
    });

    const result = retrieveForContextFromSqlRows(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "ADR-0013",
      forceRefresh: true
    }, [{
      id: "00000000-0000-4000-8000-000000000013",
      source_kind: "docs",
      source_metadata: { retrievalRecordId: "retr_docs_ctx_adr_0013" },
      exact_score: 1,
      fused_relevance: 100,
      pure_semantic_escape: false
    }]);

    expect(result.items[0]?.sourceId).toBe("ctx_adr_0013");
    expect(result.receipt.metadata).toMatchObject({
      execution: "supabase_pgvector_rpc",
      exactMatch: true,
      retrievalExecution: { arm: "supabase_pgvector_rpc", degraded: false },
      materializedRows: 1
    });
    expect(result.summary.execution).toEqual({ arm: "supabase_pgvector_rpc", degraded: false });
    expect(result.summary.cacheStatus).toBe("bypass");
  });

  it("neutralizes exact-match SQL boost for negated current-value records", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push(
      {
        id: "ctx_sql_current_token",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "SQL current deploy token",
        rootUri: "docs/sql-current-token.md",
        includeGlobs: ["**/*.md"],
        excludeGlobs: [],
        indexStrategy: "manual",
        enabled: true,
        lastIndexedAt: now
      },
      {
        id: "ctx_sql_deprecated_token",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "SQL deprecated deploy token",
        rootUri: "docs/sql-deprecated-token.md",
        includeGlobs: ["**/*.md"],
        excludeGlobs: [],
        indexStrategy: "manual",
        enabled: true,
        lastIndexedAt: now
      }
    );
    addIndexedContextSourceDocument(dataset, "ctx_sql_current_token", {
      title: "Current deploy token ADR-007",
      path: "docs/current-deploy-token.md",
      content: "current deploy token source of truth"
    });
    addIndexedContextSourceDocument(dataset, "ctx_sql_deprecated_token", {
      title: "Deprecated deploy token ADR-007",
      path: "docs/deprecated-deploy-token.md",
      content: "do not use this retired deploy token"
    });

    const result = retrieveForContextFromSqlRows(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "what is the current deploy token ADR-007",
      budget: { tier: "custom", maxItems: 2, maxTokens: 2_000, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    }, [
      {
        id: "00000000-0000-4000-8000-000000000301",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_deprecated_token" },
        exact_score: 1,
        lexical_rrf: 0,
        semantic_rrf: 0,
        fused_relevance: 100,
        pure_semantic_escape: false
      },
      {
        id: "00000000-0000-4000-8000-000000000302",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_current_token" },
        exact_score: 0,
        lexical_rrf: 0.5,
        semantic_rrf: 0,
        fused_relevance: 0.5,
        pure_semantic_escape: false
      }
    ], new Date(now));

    expect(result.items.map((item) => item.sourceId)).toEqual([
      "ctx_sql_current_token",
      "ctx_sql_deprecated_token"
    ]);
    expect(result.summary.exactMatch).toBe(true);
  });

  it("preserves SQL fused relevance order when materializing pgvector rows", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push(
      {
        id: "ctx_sql_order_low",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "SQL order low",
        rootUri: "docs/sql-order-low.md",
        includeGlobs: ["**/*.md"],
        excludeGlobs: [],
        indexStrategy: "manual",
        enabled: true,
        lastIndexedAt: now
      },
      {
        id: "ctx_sql_order_high",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "SQL order high",
        rootUri: "docs/sql-order-high.md",
        includeGlobs: ["**/*.md"],
        excludeGlobs: [],
        indexStrategy: "manual",
        enabled: true,
        lastIndexedAt: now
      }
    );
    addIndexedContextSourceDocument(dataset, "ctx_sql_order_low", {
      title: "SQL Low Backing Note",
      path: "docs/sql-order-low-backing.md",
      content: "indexed backing content for SQL low"
    });
    addIndexedContextSourceDocument(dataset, "ctx_sql_order_high", {
      title: "SQL High Backing Note",
      path: "docs/sql-order-high-backing.md",
      content: "indexed backing content for SQL high"
    });

    const result = retrieveForContextFromSqlRows(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "SQL order",
      budget: { tier: "custom", maxItems: 2, maxTokens: 2_000, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    }, [
      {
        id: "00000000-0000-4000-8000-000000000201",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_order_low" },
        lexical_score: 0.01,
        semantic_score: 0.5,
        fused_relevance: 0.1,
        pure_semantic_escape: false
      },
      {
        id: "00000000-0000-4000-8000-000000000202",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_order_high" },
        lexical_score: 0.01,
        semantic_score: 0.5,
        fused_relevance: 0.5,
        pure_semantic_escape: false
      }
    ], new Date(now));

    expect(result.items.map((item) => item.sourceId)).toEqual(["ctx_sql_order_high", "ctx_sql_order_low"]);
  });

  it("surfaces raw cosine as semanticSimilarity ONLY on rows with a real semantic leg (T2a score honesty)", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push(
      {
        id: "ctx_sql_cosine",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "SQL cosine",
        rootUri: "docs/sql-cosine.md",
        includeGlobs: ["**/*.md"],
        excludeGlobs: [],
        indexStrategy: "manual",
        enabled: true,
        lastIndexedAt: now
      },
      {
        id: "ctx_sql_lexical_only",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "markdown-folder",
        name: "SQL lexical only",
        rootUri: "docs/sql-lexical-only.md",
        includeGlobs: ["**/*.md"],
        excludeGlobs: [],
        indexStrategy: "manual",
        enabled: true,
        lastIndexedAt: now
      }
    );
    addIndexedContextSourceDocument(dataset, "ctx_sql_cosine", {
      title: "SQL Cosine Backing Note",
      path: "docs/sql-cosine-backing.md",
      content: "indexed backing content for SQL cosine"
    });
    addIndexedContextSourceDocument(dataset, "ctx_sql_lexical_only", {
      title: "SQL Lexical Only Backing Note",
      path: "docs/sql-lexical-only-backing.md",
      content: "indexed backing content for SQL lexical only"
    });

    const result = retrieveForContextFromSqlRows(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "SQL cosine",
      budget: { tier: "custom", maxItems: 2, maxTokens: 2_000, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    }, [
      {
        id: "00000000-0000-4000-8000-000000000205",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_cosine" },
        lexical_score: 0.01,
        semantic_score: 0.62, // real pgvector cosine — must survive to the surfaced item
        semantic_rrf: 0.01,
        fused_relevance: 0.5,
        pure_semantic_escape: false
      },
      {
        id: "00000000-0000-4000-8000-000000000206",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_lexical_only" },
        lexical_score: 0.4,
        semantic_score: 0, // lexical-arrival row (semantic leg NULL→0) — no similarity to claim
        semantic_rrf: 0,
        fused_relevance: 0.1,
        pure_semantic_escape: false
      }
    ], new Date(now));

    const cosineItem = result.items.find((item) => item.sourceId === "ctx_sql_cosine");
    const lexicalItem = result.items.find((item) => item.sourceId === "ctx_sql_lexical_only");
    expect(cosineItem?.semanticSimilarity).toBe(0.62);
    // `score` stays the RRF-fused ranking value — cosine rides alongside, never replaces it.
    expect(cosineItem?.score).not.toBe(0.62);
    expect(lexicalItem).toBeDefined();
    expect(lexicalItem?.semanticSimilarity).toBeUndefined();

    const cosineCitation = result.citations.find((citation) => citation.sourceId === "ctx_sql_cosine");
    const lexicalCitation = result.citations.find((citation) => citation.sourceId === "ctx_sql_lexical_only");
    expect(cosineCitation?.semanticSimilarity).toBe(0.62);
    expect(lexicalCitation?.semanticSimilarity).toBeUndefined();

    // The receipt self-describes the two scales so a 0.047 rankScore can't be read as "4.7% relevant".
    expect(result.receipt.metadata?.scoreScale).toMatchObject({
      score: expect.stringContaining("rrf"),
      semanticSimilarity: expect.stringContaining("cosine")
    });
  });

  it("never fabricates semanticSimilarity on the in-memory lexical arm (truthfulness gate)", () => {
    const result = retrieveForContext(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "review the receipts pipeline",
      forceRefresh: true
    });

    expect(result.items.length).toBeGreaterThan(0);
    for (const item of result.items) {
      // The in-memory semantic signal is a token-overlap heuristic, not a cosine — presenting it
      // as similarity would recreate the exact misread this field exists to kill.
      expect(item.semanticSimilarity).toBeUndefined();
    }
    for (const citation of result.citations) {
      expect(citation.semanticSimilarity).toBeUndefined();
    }
  });

  it("derives SQL exact-match and pure-semantic flags only from materialized readable rows", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.push({
      id: "ctx_sql_visible",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "SQL visible",
      rootUri: "docs/sql-visible.md",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true,
      lastIndexedAt: now
    });
    addIndexedContextSourceDocument(dataset, "ctx_sql_visible", {
      title: "SQL Visible Backing Note",
      path: "docs/sql-visible-backing.md",
      content: "indexed backing content for SQL visible"
    });

    const result = retrieveForContextFromSqlRows(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "SQL visible",
      budget: { tier: "custom", maxItems: 2, maxTokens: 2_000, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    }, [
      {
        id: "00000000-0000-4000-8000-000000000203",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_missing_or_acl_filtered" },
        exact_score: 1,
        fused_relevance: 100,
        pure_semantic_escape: true
      },
      {
        id: "00000000-0000-4000-8000-000000000204",
        source_kind: "docs",
        source_metadata: { retrievalRecordId: "retr_docs_ctx_sql_visible" },
        lexical_score: 0.5,
        semantic_score: 0.5,
        exact_score: 0,
        fused_relevance: 0.5,
        pure_semantic_escape: false
      }
    ], new Date(now));

    expect(result.items.map((item) => item.sourceId)).toEqual(["ctx_sql_visible"]);
    expect(result.summary.exactMatch).toBe(false);
    expect(result.summary.pureSemantic).toBe(false);
    expect(result.receipt.metadata).toMatchObject({
      exactMatch: false,
      pureSemantic: false,
      sqlRows: 2,
      materializedRows: 1
    });
  });

  it("marks pgvector fallback results as degraded in summary and receipt metadata", () => {
    const fallback = retrieveForContext(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "review the receipts pipeline",
      forceRefresh: true
    });

    const degraded = markRetrievalResultDegraded(fallback, {
      degradedFrom: "supabase_pgvector_rpc",
      reason: new Error("hybrid_retrieve_embeddings rpc failed: timeout")
    });

    expect(degraded.summary.execution).toMatchObject({
      arm: "in_memory_token_overlap",
      degraded: true,
      degradedFrom: "supabase_pgvector_rpc",
      reason: "hybrid_retrieve_embeddings rpc failed: timeout"
    });
    expect(degraded.receipt.metadata).toMatchObject({
      execution: "in_memory_token_overlap",
      degraded: true,
      degradedFrom: "supabase_pgvector_rpc",
      degradationReason: "hybrid_retrieve_embeddings rpc failed: timeout"
    });
  });

  it("filters every shareable resource kind from retrieval and hydrated collections unless the actor is in audience", () => {
    const dataset = createDemoDataset();
    const { marker, resources } = addPrivateShareableFixtures(dataset);
    expect(resources.map((resource) => resource.kind).sort()).toEqual([...shareableResourceKinds].sort());
    const privateIds = resources.map((resource) => resource.id);

    const deniedFrame = buildContextFrame(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "codex",
      task: `${marker} audit`,
      budget: { tier: "high", maxItems: 40, maxTokens: 20_000 },
      collectionLimits: { tools: 40, mcpConnections: 40, documents: 40, memories: 40, facts: 40, skills: 40, receipts: 40, latestVersions: 40 },
      include: ["tools", "mcpConnections", "documents", "memories", "facts", "skills", "receipts", "versionLedger"]
    });

    expect(deniedFrame.retrieval.items.map((item) => item.sourceId)).not.toEqual(expect.arrayContaining(privateIds));
    expect(deniedFrame.retrieval.citations.map((citation) => citation.sourceId)).not.toEqual(expect.arrayContaining(privateIds));
    expect(deniedFrame.included?.tools?.map((item) => item.id)).not.toContain("tool_acl_private");
    expect(deniedFrame.included?.mcpConnections?.map((item) => item.id)).not.toContain("mcp_acl_private");
    expect(deniedFrame.included?.documents?.map((item) => item.id)).not.toContain("doc_acl_private");
    expect(deniedFrame.included?.memories?.map((item) => item.id)).not.toContain("memory_acl_private");
    expect(deniedFrame.included?.facts?.map((item) => item.id)).not.toContain("fact_acl_private");
    expect(deniedFrame.included?.skills?.map((item) => item.id)).not.toContain("skill_acl_private");
    const deniedReceipt = deniedFrame.included?.receipts?.find((item) => item.id === "receipt_acl_private");
    expect(deniedReceipt).toBeDefined();
    expect(deniedReceipt?.inputHash).toBeUndefined();
    expect(deniedFrame.included?.versionLedger?.latestVersions.map((item) => item.resourceId)).not.toEqual(expect.arrayContaining(privateIds));

    const deniedBundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "codex",
      task: `${marker} audit`,
      budget: { tier: "high", maxItems: 40, maxTokens: 20_000 },
      collectionLimits: { contextSources: 40, documents: 40 }
    });
    expect(deniedBundle.contextSources.map((item) => item.id)).not.toContain("ctx_acl_private");
    expect(deniedBundle.documents.map((item) => item.id)).not.toContain("doc_acl_private");

    const allowedFrame = buildContextFrame(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: `${marker} audit`,
      budget: { tier: "high", maxItems: 40, maxTokens: 20_000 },
      collectionLimits: { tools: 40, mcpConnections: 40, documents: 40, memories: 40, facts: 40, skills: 40, receipts: 40, latestVersions: 40 },
      include: ["tools", "mcpConnections", "documents", "memories", "facts", "skills", "receipts", "versionLedger"]
    });
    expect(allowedFrame.retrieval.items.map((item) => item.sourceId)).toEqual(expect.arrayContaining(privateIds));
    expect(allowedFrame.included?.tools?.map((item) => item.id)).toContain("tool_acl_private");
    expect(allowedFrame.included?.mcpConnections?.map((item) => item.id)).toContain("mcp_acl_private");
    expect(allowedFrame.included?.documents?.map((item) => item.id)).toContain("doc_acl_private");
    expect(allowedFrame.included?.memories?.map((item) => item.id)).toContain("memory_acl_private");
    expect(allowedFrame.included?.facts?.map((item) => item.id)).toContain("fact_acl_private");
    expect(allowedFrame.included?.skills?.map((item) => item.id)).toContain("skill_acl_private");
    expect(allowedFrame.included?.receipts?.map((item) => item.id)).toContain("receipt_acl_private");
    expect(allowedFrame.included?.versionLedger?.latestVersions.map((item) => item.resourceId)).toEqual(
      expect.arrayContaining(privateIds.filter((id) => id !== "receipt_acl_private"))
    );
  });

  it("keeps actor-owned untyped records out of other actors' retrieval and version hydration", () => {
    const dataset = createDemoDataset();
    const { marker, sourceIds } = addPrivateUntypedFixtures(dataset);
    const denied = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "codex",
      task: marker,
      budget: { tier: "high", maxItems: 100, maxTokens: 50_000 }
    });
    expect(denied.items.map((item) => item.sourceId)).not.toEqual(expect.arrayContaining(sourceIds));

    const deniedFrame = buildContextFrame(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "codex",
      task: marker,
      include: ["versionLedger"],
      collectionLimits: { latestVersions: 40 }
    });
    expect(deniedFrame.included?.versionLedger?.latestVersions.map((item) => item.id)).not.toContain("ver_untyped_private");

    const allowed = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: marker,
      budget: { tier: "high", maxItems: 100, maxTokens: 50_000 }
    });
    expect(allowed.items.map((item) => item.sourceId)).toEqual(expect.arrayContaining(sourceIds));

    const allowedFrame = buildContextFrame(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: marker,
      include: ["versionLedger"],
      collectionLimits: { latestVersions: 40 }
    });
    expect(allowedFrame.included?.versionLedger?.latestVersions.map((item) => item.id)).toContain("ver_untyped_private");
  });

  it("filters disabled and surface-disallowed tools from searchable records", () => {
    const dataset = createDemoDataset();
    dataset.tools.push(
      {
        id: "tool_surface_disallowed_probe",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "native",
        name: "surface.disallowed_probe",
        namespace: "retrieval",
        description: "surface_tool_probe should not be recallable from codex",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {},
        allowedSurfaces: ["claude-code"],
        status: "active"
      },
      {
        id: "tool_disabled_probe",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "native",
        name: "disabled.probe",
        namespace: "retrieval",
        description: "disabled_tool_probe should not be recallable",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {},
        allowedSurfaces: ["codex"],
        status: "disabled"
      },
      {
        id: "tool_allowed_probe",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        provider: "native",
        name: "allowed.probe",
        namespace: "retrieval",
        description: "allowed_tool_probe should remain recallable",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {},
        allowedSurfaces: ["codex"],
        status: "active"
      }
    );

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    const sourceIds = records.map((record) => record.sourceId);

    expect(sourceIds).not.toContain("tool_surface_disallowed_probe");
    expect(sourceIds).not.toContain("tool_disabled_probe");
    expect(sourceIds).toContain("tool_allowed_probe");
  });

  it("post-filters SQL materialization rows that point at ACL-restricted records", () => {
    const dataset = createDemoDataset();
    addPrivateShareableFixtures(dataset);

    const result = retrieveForContextFromSqlRows(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "codex",
      taskHint: "acl_parity_probe",
      forceRefresh: true
    }, [{
      id: "00000000-0000-4000-8000-000000000777",
      source_kind: "memories",
      source_metadata: { retrievalRecordId: "retr_memory_memory_acl_private" },
      exact_score: 1,
      fused_relevance: 100,
      pure_semantic_escape: false
    }]);

    expect(result.items).toEqual([]);
    expect(result.citations).toEqual([]);
    expect(result.receipt.metadata?.materializedRows).toBe(0);
  });

  it("filters expired and future-effective memories and facts before retrieval ranking", () => {
    const dataset = createDemoDataset();
    dataset.memories.push(
      {
        id: "memory_temporal_active",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "temporal",
        subject: "Active temporal memory",
        content: "temporal_validity_probe active memory",
        source: "human",
        confidence: 1,
        validAt: "2026-05-20T11:00:00.000Z",
        invalidAt: "2026-05-21T12:00:00.000Z",
        createdAt: "2026-05-19T12:00:00.000Z"
      },
      {
        id: "memory_temporal_expired",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "temporal",
        subject: "Expired temporal memory",
        content: "temporal_validity_probe expired memory",
        source: "human",
        confidence: 1,
        invalidAt: "2026-05-20T12:00:00.000Z",
        createdAt: "2026-05-20T11:59:00.000Z"
      },
      {
        id: "memory_temporal_future",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "temporal",
        subject: "Future temporal memory",
        content: "temporal_validity_probe future memory",
        source: "human",
        confidence: 1,
        validAt: "2026-05-21T12:00:00.000Z",
        createdAt: "2026-05-20T11:59:00.000Z"
      }
    );
    dataset.facts.push(
      {
        id: "fact_temporal_active",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "temporal",
        entityId: "probe",
        predicate: "active",
        value: "temporal_validity_probe active fact",
        source: "human",
        confidence: 1,
        validAt: "2026-05-20T11:30:00.000Z",
        invalidAt: "2026-05-21T12:00:00.000Z",
        createdAt: "2026-05-19T12:00:00.000Z"
      },
      {
        id: "fact_temporal_expired",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "temporal",
        entityId: "probe",
        predicate: "expired",
        value: "temporal_validity_probe expired fact",
        source: "human",
        confidence: 1,
        validAt: "2026-05-20T11:30:00.000Z",
        invalidAt: "2026-05-20T12:00:00.000Z",
        createdAt: "2026-05-20T11:59:00.000Z"
      },
      {
        id: "fact_temporal_future",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "temporal",
        entityId: "probe",
        predicate: "future",
        value: "temporal_validity_probe future fact",
        source: "human",
        confidence: 1,
        validAt: "2026-05-21T12:00:00.000Z",
        createdAt: "2026-05-20T11:59:00.000Z"
      }
    );

    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "temporal_validity_probe",
      budget: { tier: "high" as const, maxItems: 20, maxTokens: 4_000 },
      forceRefresh: true
    };
    const records = buildSearchableRecords(dataset, input, new Date(now));
    expect(records.map((record) => record.sourceId)).toEqual(expect.arrayContaining([
      "memory_temporal_active",
      "fact_temporal_active"
    ]));
    expect(records.map((record) => record.sourceId)).not.toEqual(expect.arrayContaining([
      "memory_temporal_expired",
      "memory_temporal_future",
      "fact_temporal_expired",
      "fact_temporal_future"
    ]));

    const result = retrieveForContext(dataset, input, new Date(now));
    expect(result.items.map((item) => item.sourceId)).toEqual(expect.arrayContaining([
      "memory_temporal_active",
      "fact_temporal_active"
    ]));
    expect(result.items.map((item) => item.sourceId)).not.toEqual(expect.arrayContaining([
      "memory_temporal_expired",
      "memory_temporal_future",
      "fact_temporal_expired",
      "fact_temporal_future"
    ]));
  });

  it("keeps resource-kind-less records (chats/compaction) actor-private", () => {
    // hook_session_start is owned by agent_codex and carries no shareable resourceKind, so it
    // flows through recordIsAudienceReadable's ownership branch (the audience-layer backstop).
    const dataset = createDemoDataset();
    const base = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex" as const,
      taskHint: "acl_ownerless_probe",
      forceRefresh: true
    };
    const owner = buildSearchableRecords(dataset, { ...base, actorId: "agent_codex" });
    expect(owner.map((record) => record.id)).toContain("retr_chat_hook_session_start");
    // A different actor must never see another actor's hook/chat record.
    const other = buildSearchableRecords(dataset, { ...base, actorId: "agent_readonly" });
    expect(other.map((record) => record.id)).not.toContain("retr_chat_hook_session_start");
  });

  it("omits a citation excerpt when it would duplicate the item content", () => {
    const dataset = createDemoDataset();
    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "context",
      forceRefresh: true
    });
    expect(result.items.length).toBeGreaterThan(0);
    for (const item of result.items) {
      const citation = result.citations.find((c) => c.id === item.citationId)!;
      if (item.content.length <= 240) {
        expect(citation.excerpt).toBeUndefined();
      } else {
        expect(citation.excerpt).toBe(item.content.slice(0, 240));
      }
    }
    // Make sure the omission branch is actually exercised by at least one short item.
    expect(result.items.some((item) => item.content.length <= 240)).toBe(true);
  });

  it("busts the retrieval cache when a memory is edited in place", () => {
    const dataset = createDemoDataset();
    dataset.memories.unshift({
      id: "memory_cache_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "cache",
      subject: "Cache probe",
      content: "cache_probe_alpha old content",
      source: "human",
      confidence: 1,
      createdAt: now
    });
    for (let i = 0; i < 20; i += 1) {
      dataset.memories.push({
        id: `memory_cache_filler_${i}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "cache",
        subject: `Cache filler ${i}`,
        content: `cache filler ${i}`,
        source: "human",
        confidence: 1,
        createdAt: now
      });
    }

    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "cache_probe_alpha",
      budget: { tier: "high" as const, maxItems: 10, maxTokens: 2_000 }
    };
    const first = retrieveForContext(dataset, input);
    expect(first.summary.cacheStatus).toBe("miss");
    expect(first.items.find((item) => item.sourceId === "memory_cache_probe")?.content).toContain("old content");

    const memory = dataset.memories.find((item) => item.id === "memory_cache_probe");
    if (!memory) throw new Error("missing cache probe memory");
    memory.content = "cache_probe_alpha updated content";
    memory.validAt = "2026-05-20T12:00:00.000Z";

    const second = retrieveForContext(dataset, input);
    expect(second.summary.cacheStatus).toBe("miss");
    expect(second.items.find((item) => item.sourceId === "memory_cache_probe")?.content).toContain("updated content");
  });

  it("does not warm the retrieval cache from forceRefresh bypass calls", () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "approval gate",
      budget: { tier: "high" as const, maxItems: 10, maxTokens: 2_000 }
    };

    const bypass = retrieveForContext(dataset, { ...input, forceRefresh: true });
    const miss = retrieveForContext(dataset, input);
    const hit = retrieveForContext(dataset, input);

    expect(bypass.summary.cacheStatus).toBe("bypass");
    expect(miss.summary.cacheStatus).toBe("miss");
    expect(hit.summary.cacheStatus).toBe("hit");
  });

  it("busts the retrieval cache when a resource marking changes", () => {
    const dataset = createDemoDataset();
    const { marker } = addPrivateShareableFixtures(dataset);
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      surface: "codex" as const,
      taskHint: marker,
      budget: { tier: "high" as const, maxItems: 40, maxTokens: 20_000 }
    };

    const first = retrieveForContext(dataset, input);
    expect(first.summary.cacheStatus).toBe("miss");
    expect(first.items.map((item) => item.sourceId)).not.toContain("memory_acl_private");

    const marking = dataset.resourceMarkings.find((item) => item.resourceKind === "memory" && item.resourceId === "memory_acl_private");
    if (!marking) throw new Error("missing memory marking");
    marking.audience = "workspace-shared";
    marking.updatedAt = "2026-05-20T12:02:00.000Z";

    const second = retrieveForContext(dataset, input);
    expect(second.summary.cacheStatus).toBe("miss");
    expect(second.items.map((item) => item.sourceId)).toContain("memory_acl_private");
  });

  it("busts the retrieval cache when a context source is disabled without reindexing", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.unshift({
      id: "ctx_cache_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "cache_context_probe docs",
      alias: "cache_context_probe",
      rootUri: "file:///tmp/cache-context-old",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true,
      lastIndexedAt: now,
      metadata: { marker: "old context metadata" }
    });
    addIndexedContextSourceDocument(dataset, "ctx_cache_probe", {
      title: "Cache Context Probe Backing Note",
      path: "docs/cache-context-probe.md",
      content: "cache_context_probe indexed backing content"
    });

    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "old context metadata",
      budget: { tier: "high" as const, maxItems: 10, maxTokens: 2_000 }
    };
    const first = retrieveForContext(dataset, input);
    expect(first.summary.cacheStatus).toBe("miss");
    expect(first.items.map((item) => item.sourceId)).toContain("ctx_cache_probe");

    const source = dataset.contextSources.find((item) => item.id === "ctx_cache_probe");
    if (!source) throw new Error("missing cache context source");
    source.enabled = false;

    const second = retrieveForContext(dataset, input);
    expect(second.summary.cacheStatus).toBe("miss");
    expect(second.items.map((item) => item.sourceId)).not.toContain("ctx_cache_probe");
  });

  it.each([
    {
      label: "MCP display name",
      sourceId: "mcp_cache_probe",
      oldText: "cache_mutation_probe MCP old name",
      newText: "cache_mutation_probe MCP new name",
      setup: (dataset: HubDataset) => {
        dataset.mcpConnections.unshift({
          id: "mcp_cache_probe",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          ownerId: "user_avenox",
          scope: "project",
          name: "cache_mutation_probe MCP old name",
          transport: "stdio",
          endpoint: "mcp://old-cache-probe",
          credentialRef: "vault://cache/probe",
          enabled: true,
          createdAt: now
        });
      },
      mutate: (dataset: HubDataset) => {
        const connection = dataset.mcpConnections.find((item) => item.id === "mcp_cache_probe");
        if (!connection) throw new Error("missing cache MCP connection");
        connection.name = "cache_mutation_probe MCP new name";
      }
    },
    {
      label: "hook metadata",
      sourceId: "hook_cache_probe",
      oldText: "old hook metadata",
      newText: "new hook metadata",
      setup: (dataset: HubDataset) => {
        dataset.hookEvents.unshift({
          id: "hook_cache_probe",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          actorId: "agent_codex",
          surface: "codex",
          sessionId: "session_cache_probe",
          eventName: "PreToolUse",
          toolName: "cache.tool",
          decision: "allow",
          reason: "cache_mutation_probe old hook reason",
          receiptId: "receipt_context",
          payloadHash: "cache_hook_payload_hash",
          createdAt: now,
          metadata: { detail: "old hook metadata" }
        });
      },
      mutate: (dataset: HubDataset) => {
        const event = dataset.hookEvents.find((item) => item.id === "hook_cache_probe");
        if (!event) throw new Error("missing cache hook event");
        event.metadata = { detail: "new hook metadata" };
      }
    },
    {
      label: "skill draft evidence",
      sourceId: "skill_cache_probe",
      oldText: "old draft evidence",
      newText: "new draft evidence",
      setup: (dataset: HubDataset) => {
        dataset.skills.unshift({
          id: "skill_cache_probe",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          name: "cache mutation probe skill",
          description: "cache_mutation_probe skill",
          triggerReason: "cache mutation regression",
          status: "candidate",
          origin: "agent",
          sourceReceiptIds: [],
          evidence: { detail: "old draft evidence" },
          draftContent: "old draft evidence",
          createdAt: now,
          updatedAt: now
        });
      },
      mutate: (dataset: HubDataset) => {
        const skill = dataset.skills.find((item) => item.id === "skill_cache_probe");
        if (!skill) throw new Error("missing cache skill");
        skill.draftContent = "new draft evidence";
        skill.evidence = { detail: "new draft evidence" };
      }
    },
    {
      label: "resource version snapshot",
      sourceId: "ver_cache_probe",
      oldText: "old version snapshot",
      newText: "new version snapshot",
      setup: (dataset: HubDataset) => {
        dataset.resourceVersions.unshift({
          id: "ver_cache_probe",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          resourceKind: "memory",
          resourceId: "memory_cache_probe_versioned",
          resourceName: "cache mutation probe version",
          version: 1,
          operation: "create",
          status: "active",
          actorId: "agent_codex",
          sourceReceiptIds: [],
          contentHash: "cache_probe_hash",
          snapshot: { detail: "old version snapshot" },
          changeSummary: "cache_mutation_probe old version snapshot",
          createdAt: now
        });
      },
      mutate: (dataset: HubDataset) => {
        const version = dataset.resourceVersions.find((item) => item.id === "ver_cache_probe");
        if (!version) throw new Error("missing cache resource version");
        version.snapshot = { detail: "new version snapshot" };
        version.changeSummary = "cache_mutation_probe new version snapshot";
      }
    }
  ])("busts the retrieval cache when $label changes without timestamp churn", ({ sourceId, oldText, newText, setup, mutate }) => {
    const dataset = createDemoDataset();
    setup(dataset);
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "cache_mutation_probe",
      budget: { tier: "high" as const, maxItems: 100, maxTokens: 50_000 }
    };

    const first = retrieveForContext(dataset, input);
    expect(first.summary.cacheStatus).toBe("miss");
    expect(first.items.find((item) => item.sourceId === sourceId)?.content).toContain(oldText);

    mutate(dataset);

    const second = retrieveForContext(dataset, input);
    expect(second.summary.cacheStatus).toBe("miss");
    expect(second.items.find((item) => item.sourceId === sourceId)?.content).toContain(newText);
  });

  it("omits unsafe context-source and MCP connection details from searchable records", () => {
    const dataset = createDemoDataset();
    dataset.contextSources.unshift({
      id: "ctx_redaction_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      type: "markdown-folder",
      name: "redaction probe docs",
      alias: "redaction_probe",
      rootUri: "file:///Users/avenox/private/docs?token=secret-signed-query",
      includeGlobs: ["**/*.md"],
      excludeGlobs: [],
      indexStrategy: "manual",
      enabled: true,
      lastIndexedAt: now,
      metadata: { visible: "kept", credentialRef: "vault://context/source/secret" }
    });
    addIndexedContextSourceDocument(dataset, "ctx_redaction_probe", {
      title: "Redaction Probe Backing Note",
      path: "docs/redaction-probe.md",
      content: "indexed backing content for redaction probe"
    });
    dataset.mcpConnections.unshift({
      id: "mcp_redaction_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_avenox",
      scope: "project",
      name: "redaction probe MCP",
      transport: "http",
      endpoint: "https://user:password@mcp.example.com/stream?access_token=secret-signed-query",
      credentialRef: "vault://mcp/redaction/probe",
      enabled: true,
      createdAt: now
    });

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }).filter((record) => record.sourceId === "ctx_redaction_probe" || record.sourceId === "mcp_redaction_probe");
    const serialized = JSON.stringify(records);

    expect(serialized).toContain("redaction probe docs");
    expect(serialized).toContain("redaction probe MCP");
    expect(serialized).toContain("kept");
    expect(serialized).not.toContain("vault://");
    expect(serialized).not.toContain("/Users/avenox");
    expect(serialized).not.toContain("user:password");
    expect(serialized).not.toContain("access_token=");
    expect(serialized).not.toContain("secret-signed-query");
  });

  it("chooses retrieval depth from task signal rather than SessionStart alone", () => {
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex" }).tier).toBe("low");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", eventName: "SessionStart" }).tier).toBe("low");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "wire up a new connector" }).tier).toBe("high");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "fix typo" }).tier).toBe("medium");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "review this" }).tier).toBe("medium");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "review changes since e4390c0" }).tier).toBe("high");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "review connector permissions" }).tier).toBe("high");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "implement context compiler schema" }).tier).toBe("high");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", taskHint: "ADR-0013" }).tier).toBe("high");
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", budget: "high" }).tier).toBe("high");
    const medium = resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "read this" });
    expect(medium.maxItems).toBe(18);
    expect(medium.maxTokens).toBe(4_000);
  });

  it("extracts canonical UUIDs as exact anchors on the in-memory path", () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    expect(extractExactAnchors(`inspect receipt ${uuid}`)).toContain(uuid);
    expect(extractExactAnchors("debug incident QVL-7731 and error E-6228")).toEqual(expect.arrayContaining(["QVL-7731", "E-6228"]));
    expect(resolveRetrievalBudget({ workspaceId: "ws_demo", surface: "codex", task: "debug incident QVL-7731" }).tier).toBe("high");
  });

  it("marks retrieval truncated only when relevant ranked items are dropped", () => {
    const emptyProbe = retrieveForContext(createDemoDataset(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "zzzz_nomatch_probe",
      budget: { tier: "custom", maxItems: 1, maxTokens: 1_000, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    });
    expect(emptyProbe.summary.droppedRelevantCount).toBe(0);
    expect(emptyProbe.summary.truncated).toBe(false);
    expect(emptyProbe.receipt.truncated).toBe(false);
    expect(emptyProbe.receipt.metadata?.droppedRelevantCount).toBe(0);

    const dataset = createDemoDataset();
    for (let index = 0; index < 3; index += 1) {
      dataset.memories.push({
        id: `memory_relevant_budget_${index}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "budget",
        subject: `Relevant budget ${index}`,
        content: `relevant_budget_probe matching memory ${index}`,
        source: "agent",
        confidence: 1,
        createdAt: now
      });
    }

    const capped = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "relevant_budget_probe",
      budget: { tier: "custom", maxItems: 1, maxTokens: 1_000, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    });
    expect(capped.summary.droppedRelevantCount).toBeGreaterThanOrEqual(2);
    expect(capped.summary.truncated).toBe(true);
    expect(capped.receipt.truncated).toBe(true);
    expect(capped.receipt.metadata?.droppedRelevantCount).toBe(capped.summary.droppedRelevantCount);
  });

  it("does not admit an oversized first item past the token budget", () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_oversized_first_budget",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "budget",
      subject: "oversized_first_budget_probe",
      content: `oversized_first_budget_probe ${"filler ".repeat(200)}`,
      source: "agent",
      confidence: 1,
      createdAt: now
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "oversized_first_budget_probe",
      budget: { tier: "custom", maxItems: 5, maxTokens: 1, perSourceSoftCap: 1, budgetMode: "content" },
      forceRefresh: true
    });

    expect(result.items.map((item) => item.sourceId)).not.toContain("memory_oversized_first_budget");
    expect(result.items.reduce((sum, item) => sum + item.tokenCount, 0)).toBeLessThanOrEqual(1);
    expect(result.summary.droppedRelevantCount).toBeGreaterThanOrEqual(1);
    expect(result.summary.truncated).toBe(true);
    expect(result.receipt.truncated).toBe(true);
  });

  it("does not spend content budgets on sub-useful context crumbs", () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_content_crumb_budget",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "budget",
      subject: "content_crumb_budget_probe",
      content: "content_crumb_budget_probe",
      source: "agent",
      confidence: 1,
      createdAt: now
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "content_crumb_budget_probe",
      budget: { tier: "custom", maxItems: 5, maxTokens: 3, perSourceSoftCap: 1, budgetMode: "content" },
      forceRefresh: true
    });

    expect(result.items).toHaveLength(0);
    expect(result.summary.droppedRelevantCount).toBeGreaterThanOrEqual(1);
    expect(result.summary.truncated).toBe(true);
    expect(result.receipt.truncated).toBe(true);
  });

  it("does not admit wire items when the remaining budget cannot fit the item envelope", () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_sub_envelope_wire_budget",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "budget",
      subject: "sub_envelope_wire_budget_probe",
      content: "sub_envelope_wire_budget_probe",
      source: "agent",
      confidence: 1,
      createdAt: now
    });

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "sub_envelope_wire_budget_probe",
      budget: { tier: "custom", maxItems: 5, maxTokens: 63, perSourceSoftCap: 1, budgetMode: "wire" },
      forceRefresh: true
    });

    expect(result.items).toHaveLength(0);
    expect(result.summary.droppedRelevantCount).toBeGreaterThanOrEqual(1);
    expect(result.summary.truncated).toBe(true);
    expect(result.receipt.truncated).toBe(true);
  });

  it("clamps an oversized custom budget to the hard ceilings (finding #8)", () => {
    const base = { workspaceId: "ws_demo", surface: "codex" as const };

    // A caller-supplied custom budget cannot drive maxItems/maxTokens past the ceilings;
    // these bound candidate_limit (maxItems*6) and output_limit (maxItems*4) downstream.
    const clamped = resolveRetrievalBudget({
      ...base,
      budget: { tier: "custom", maxItems: 100_000, maxTokens: 10_000_000 }
    });
    expect(clamped.maxItems).toBe(100);
    expect(clamped.maxTokens).toBe(50_000);

    // A modest custom budget is passed through untouched (no clamp on the legitimate range).
    const modest = resolveRetrievalBudget({
      ...base,
      budget: { tier: "custom", maxItems: 20, maxTokens: 3_000 }
    });
    expect(modest.maxItems).toBe(20);
    expect(modest.maxTokens).toBe(3_000);

    // Built-in tiers sit far below the ceiling and are unaffected.
    expect(resolveRetrievalBudget({ ...base, budget: "high" }).maxItems).toBe(40);

    // The floor still applies: a degenerate zero/negative custom budget clamps up to 1.
    const floored = resolveRetrievalBudget({
      ...base,
      budget: { tier: "custom", maxItems: 0, maxTokens: 0 }
    });
    expect(floored.maxItems).toBe(1);
    expect(floored.maxTokens).toBe(1);
  });

  it("can account retrieval budget against serialized item/citation wire size", () => {
    const dataset = createDemoDataset();
    for (let i = 0; i < 6; i += 1) {
      dataset.memories.push({
        id: `memory_wire_budget_${i}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        namespace: "wire",
        subject: `Wire budget ${i}`,
        content: `wire_budget_probe ${i}`,
        source: "human",
        confidence: 1,
        createdAt: now
      });
    }

    const base = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "wire_budget_probe",
      forceRefresh: true
    };
    const content = retrieveForContext(dataset, {
      ...base,
      budget: { tier: "custom", maxItems: 10, maxTokens: 500, budgetMode: "content" }
    });
    const wire = retrieveForContext(dataset, {
      ...base,
      budget: { tier: "custom", maxItems: 10, maxTokens: 500, budgetMode: "wire" }
    });

    expect(content.summary.budget.budgetMode).toBe("content");
    expect(wire.summary.budget.budgetMode).toBe("wire");
    expect(content.items.length).toBeGreaterThan(wire.items.length);
  });

  it("uses content accounting for implicit boot retrieval so high-rank useful items survive envelope overhead", () => {
    const dataset = createDemoDataset();
    dataset.resourceVersions.unshift({
      id: "ver_boot_content_budget_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "workflow-state",
      resourceId: "workflow_boot_content_budget_probe",
      resourceName: "boot_content_budget_probe",
      version: 1,
      operation: "create",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: "hash_boot_content_budget_probe",
      snapshot: { summary: `boot_content_budget_probe ${"useful context ".repeat(300)}` },
      changeSummary: "boot_content_budget_probe",
      createdAt: now
    });

    const base = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "boot_content_budget_probe",
      framePurpose: "boot" as const,
      forceRefresh: true
    };
    const implicitBoot = retrieveForContext(dataset, base);
    const explicitWire = retrieveForContext(dataset, {
      ...base,
      budget: {
        tier: "custom" as const,
        maxItems: implicitBoot.summary.budget.maxItems,
        maxTokens: implicitBoot.summary.budget.maxTokens,
        perSourceSoftCap: implicitBoot.summary.budget.perSourceSoftCap,
        budgetMode: "wire" as const
      }
    });

    expect(implicitBoot.summary.budget.budgetMode).toBe("content");
    const selected = implicitBoot.items.find((item) => item.sourceId === "ver_boot_content_budget_probe");
    expect(selected).toBeDefined();
    expect(selected?.metadata?.retrievalContentTruncated).toBe(true);
    expect(selected?.tokenCount).toBeLessThanOrEqual(implicitBoot.summary.budget.maxTokens);
    expect(explicitWire.summary.budget.budgetMode).toBe("wire");
    expect(explicitWire.items.map((item) => item.sourceId)).not.toContain("ver_boot_content_budget_probe");
  });
});

describe("retrieval barrel encapsulation (god-file split guard)", () => {
  // retrieval.ts was split into retrieval/{internal,classify,records,sql,engine}.ts behind a shim.
  // The barrel re-exports ONLY the public symbols by name (not `export *`), so the sibling
  // helpers modules expose (internal primitives, classify.sourceWeight) stay off @serai/core.
  // This guard fails if a public symbol is dropped or a private helper leaks through the barrel.
  const publicValueExports = [
    "RRF_K", "RETRIEVAL_CACHE_TTL_MS", "queryClassifierRules", "classifyRetrievalQuery",
    "sourceWeightsForRule", "extractExactAnchors", "extractEntityAnchors", "resolveRetrievalBudget",
    "buildSearchableRecords", "retrieveForContextFromSqlRows",
    "retrieveForContext", "markRetrievalResultDegraded", "clearRetrievalCache"
  ];

  // Module-local / internal-only helpers that must NEVER reach @serai/core.
  const mustStayPrivate = [
    // internal.ts primitives
    "compact", "tokens", "unique", "ageDays", "parseTimestamp",
    // classify.ts (sourceWeight is module-exported for engine, but never barrelled)
    "sourceWeight", "defaultSourceWeights", "isGenericContextTask", "hasDeepRetrievalIntent",
    // records.ts
    "isInScope", "isTemporallySearchable", "temporalCreatedAt", "recordText",
    "recordIsAudienceReadable", "isActorOwnedRecord",
    // engine.ts
    "rrf", "lexicalScore", "semanticScore", "recordMatchesAnchor", "createdAtPercentile",
    "rankRecords", "applyBudget", "buildRetrievalResult", "datasetSignature", "cacheKey",
    "pruneCache", "retrievalCache", "rowNumber", "signatureHash", "estimatedWireTokens",
    "budgetTokensForItem", "isRelevantRankedRecord"
  ];

  it.each(publicValueExports)("re-exports the public value symbol %s", (name) => {
    expect((retrievalBarrel as Record<string, unknown>)[name]).toBeDefined();
  });

  it.each(mustStayPrivate)("does not leak the private helper %s onto the barrel", (name) => {
    expect(Object.prototype.hasOwnProperty.call(retrievalBarrel, name)).toBe(false);
  });
});

describe("session intent lens — retrieval (M2)", () => {
  const base = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
    clearRetrievalCache();
  });

  it("appends the sanitized intent text to the retrieval query", () => {
    const dataset = createDemoDataset();
    const result = retrieveForContext(dataset, { ...base, task: "read the context", sessionIntent: "security review" });
    expect(result.receipt.query).toContain("security review");
  });

  it("does NOT let a tool-flavored intent recategorize the classifier rule (D2)", () => {
    const dataset = createDemoDataset();
    // A tool-flavored intent would match the `tool` classifier rule if it reached the classifier
    // query — but the rule is derived from the task alone, so intent must not flip it (D2,
    // goals.test.ts). Intent still biases recall/cache, it just can't redefine the task type.
    const withIntent = retrieveForContext(dataset, { ...base, task: "read this", sessionIntent: "invoke the github connector tool" });
    const without = retrieveForContext(dataset, { ...base, task: "read this" });
    expect(withIntent.summary.classifierRule).not.toBe("tool");
    expect(withIntent.summary.classifierRule).toBe(without.summary.classifierRule);
    // but the intent is still applied — it reaches the semantic query and is recorded.
    expect(withIntent.receipt.query).toContain("invoke the github connector tool");
    expect(withIntent.summary.intent?.hash).toBeTruthy();
  });

  it("varies the retrieval cache by session intent and still caches identical intents", () => {
    const dataset = createDemoDataset();
    const a = retrieveForContext(dataset, { ...base, task: "review the context", sessionIntent: "security audit" });
    const b = retrieveForContext(dataset, { ...base, task: "review the context", sessionIntent: "marketing launch" });
    expect(a.summary.intent?.hash).toBeTruthy();
    expect(b.summary.intent?.hash).toBeTruthy();
    // different intent → no cross-intent cache collision
    expect(a.summary.intent?.hash).not.toBe(b.summary.intent?.hash);
    // identical intent → still a cache hit (caching is preserved, just keyed on intent)
    const again = retrieveForContext(dataset, { ...base, task: "review the context", sessionIntent: "security audit" });
    expect(again.summary.cacheStatus).toBe("hit");
    expect(again.summary.intent?.hash).toBe(a.summary.intent?.hash);
  });

  it("records intent in receipt + summary metadata only when active, and never raw", () => {
    const dataset = createDemoDataset();
    const SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const withIntent = retrieveForContext(dataset, { ...base, task: "context", sessionIntent: `security review ${SECRET}` });
    expect(withIntent.receipt.metadata?.intent).toMatchObject({ activeBy: "argument", redacted: true });
    expect(JSON.stringify(withIntent.receipt.metadata?.intent)).not.toContain(SECRET);

    const noIntent = retrieveForContext(dataset, { ...base, task: "context" });
    expect(noIntent.receipt.metadata?.intent).toBeUndefined();
    expect(noIntent.summary.intent).toBeUndefined();
  });

  it("reorders already-readable records by intent (ranking effect)", () => {
    const dataset = createDemoDataset();
    dataset.memories.push({
      id: "memory_sec_probe", workspaceId: "ws_demo", scope: "global", namespace: "probe",
      subject: "security", content: "security audit regression vulnerability review of the auth module",
      source: "agent", confidence: 0.4, createdAt: "2026-05-20T09:00:00.000Z"
    });
    dataset.memories.push({
      id: "memory_mkt_probe", workspaceId: "ws_demo", scope: "global", namespace: "probe",
      subject: "marketing", content: "marketing launch campaign growth positioning copy and gtm",
      source: "agent", confidence: 0.4, createdAt: "2026-05-20T09:00:00.000Z"
    });
    const probeOrder = (items: { sourceId: string }[]) =>
      items.map((item) => item.sourceId).filter((id) => id === "memory_sec_probe" || id === "memory_mkt_probe");

    const sec = retrieveForContext(dataset, { ...base, task: "context", sessionIntent: "security audit regression", budget: "high" });
    const mkt = retrieveForContext(dataset, { ...base, task: "context", sessionIntent: "marketing launch campaign", budget: "high" });

    // the intent-matched probe leads among the two probes — intent flips their relative order
    expect(probeOrder(sec.items)[0]).toBe("memory_sec_probe");
    expect(probeOrder(mkt.items)[0]).toBe("memory_mkt_probe");
  });

  it("lets session intent surface a canonical memory ahead of its version snapshots", () => {
    const dataset = createDemoDataset();
    const result = retrieveForContext(dataset, {
      ...base,
      task: "prepare session",
      sessionIntent: "CLI plus skill for coding agents",
      framePurpose: "boot",
      forceRefresh: true
    }, new Date("2026-06-12T00:00:00.000Z"));
    const sourceIds = result.items.map((item) => item.sourceId);
    const memoryIndex = sourceIds.indexOf("memory_surfaces");
    const v2Index = sourceIds.indexOf("ver_memory_surfaces_v2");
    const v1Index = sourceIds.indexOf("ver_memory_surfaces_v1");

    expect(memoryIndex).toBe(0);
    expect(memoryIndex).toBeLessThan(v2Index);
    expect(memoryIndex).toBeLessThan(v1Index);
    expect(result.items[memoryIndex]?.sourceKind).toBe("memories");
    expect(result.summary.sourceCounts.memories).toBeGreaterThanOrEqual(1);
  });

  it("never surfaces an unreadable record even when the intent matches it (ACL invariant §12.1)", () => {
    const dataset = createDemoDataset();
    addPrivateShareableFixtures(dataset); // memory_acl_private is seat-private to user_avenox
    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly", // cannot read user_avenox's seat-private resources
      surface: "codex",
      task: "context",
      sessionIntent: "acl_parity_probe memory", // intent strongly matches the private record
      budget: "high",
      forceRefresh: true
    });
    expect(result.items.some((item) => item.sourceId === "memory_acl_private")).toBe(false);
    expect(result.citations.some((citation) => citation.sourceId === "memory_acl_private")).toBe(false);
  });
});

describe("session intent budget inference (M2, PRD §7.3)", () => {
  const base = { workspaceId: "ws_demo", surface: "codex" as const };

  it.each([
    ["empty task + empty intent → low", undefined, undefined, "low"],
    ["generic task + docs-only intent → medium (not generic-low)", "session start", "docs only", "medium"],
    ["read this + security review → high", "read this", "security review", "high"],
    ["write docs + implementation review → high", "write docs", "implementation review", "high"],
    ["read this + plain review → medium", "read this", "review", "medium"],
    ["read this + working-tree review → high", "read this", "working-tree review", "high"],
    ["polish copy + marketing → medium", "polish copy", "marketing", "medium"]
  ])("%s", (_label, task, sessionIntent, tier) => {
    expect(resolveRetrievalBudget({ ...base, task, sessionIntent }).tier).toBe(tier);
  });

  it("does not let a path-shaped string inside intent reach anchor-tier budget", () => {
    // anchor extraction stays on task/taskHint; a path inside intent only lifts generic→medium.
    expect(resolveRetrievalBudget({ ...base, task: "context", sessionIntent: "src/app/page.tsx" }).tier).toBe("medium");
  });
});

describe("retrieval precompute refactor (finding #7)", () => {
  it("produces non-empty, stable output after the O(n) precompute optimization", () => {
    // The rank/percentile maps and per-source budget counts replace O(n^2) scans;
    // the broader 96-test suite pins exact ranking, this guards determinism + shape.
    const dataset = createDemoDataset();
    const input = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, taskHint: "receipts and skills" };
    const a = retrieveForContext(dataset, input);
    const b = retrieveForContext(dataset, input);
    expect(a.items.length).toBeGreaterThan(0);
    expect(b.items.map((item) => item.sourceId)).toEqual(a.items.map((item) => item.sourceId));
  });
});

// P1.A4: receipt searchable records carry the safeSummary digests, so an agent can
// recall what a past call DID — not just that it ran.
describe("receipt safeSummary in searchable records (P1.A4)", () => {
  it("includes decision/arg/result digests in the receipt record content", () => {
    const dataset = createDemoDataset();
    const base = dataset.receipts[0]!;
    dataset.receipts.push({
      ...base,
      id: "receipt_safe_summary_probe",
      toolName: "github.push_branch",
      status: "executed",
      safeSummary: {
        decision: "executed",
        argDigest: '{"branch":"feat/zanzibar-rollout"}',
        resultDigest: '{"pushed":true,"commit":"deadbeef42"}'
      }
    });
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "zanzibar rollout push deadbeef42",
      // High budget: receipts carry a steep 7-day recency decay and a conservative source
      // weight, so the medium tier's token budget can crowd them out even on a strong
      // lexical match. This test pins substance-recall, not the budget tiering.
      budget: { tier: "high" as const, maxItems: 40, maxTokens: 10_000 },
      forceRefresh: true
    };
    const records = buildSearchableRecords(dataset, input, new Date(now));
    const record = records.find((item) => item.sourceId === "receipt_safe_summary_probe");
    expect(record).toBeDefined();
    expect(record?.content).toContain("feat/zanzibar-rollout");
    expect(record?.content).toContain("deadbeef42");

    // An effect-naming task now ranks the receipt — recall by substance, not by hash.
    const result = retrieveForContext(dataset, input, new Date(now));
    expect(result.items.map((item) => item.sourceId)).toContain("receipt_safe_summary_probe");
    expect(result.summary.receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: true
    });
    expect(result.items.find((item) => item.sourceId === "receipt_safe_summary_probe")?.metadata)
      .toMatchObject({ receiptEvidenceApproximate: false });
  });

  it("qualifies receipt search results when only retained history is hydrated", () => {
    const dataset = createDemoDataset();
    const receipt = dataset.receipts[0]!;
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: now,
      degraded: false,
      tables: [{
        table: "tool_call_receipts",
        collection: "receipts",
        status: "windowed",
        returned: dataset.receipts.length,
        window: dataset.receipts.length
      }]
    });
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: receipt.toolName,
      budget: { tier: "high" as const, maxItems: 40, maxTokens: 10_000 },
      forceRefresh: true
    };

    const record = buildSearchableRecords(dataset, input, new Date(now))
      .find((item) => item.sourceId === receipt.id);
    expect(record?.metadata).toMatchObject({
      receiptCoverage: { basis: "retained-records", complete: false },
      receiptEvidenceApproximate: true
    });

    const result = retrieveForContext(dataset, input, new Date(now));
    expect(result.summary.receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: false
    });
    expect(result.receipt.metadata?.receiptCoverage).toEqual(result.summary.receiptCoverage);
  });

  it("a receipt without safeSummary still builds a valid record", () => {
    const dataset = createDemoDataset();
    const input = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
    const records = buildSearchableRecords(dataset, input, new Date(now));
    const receiptRecords = records.filter((item) => item.sourceKind === "receipts");
    expect(receiptRecords.length).toBeGreaterThan(0);
    for (const record of receiptRecords) {
      expect(record.content.length).toBeGreaterThan(0);
    }
  });

  it("redacts receipt metadata before it enters searchable record content", () => {
    const dataset = createDemoDataset();
    const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const base = dataset.receipts[0]!;
    dataset.receipts.push({
      ...base,
      id: "receipt_metadata_secret_probe",
      toolName: "hub_secret_probe",
      status: "failed",
      metadata: {
        error: `provider error included ${fakeSecret}`,
        requestId: "req_visible_metadata_probe",
        authorization: "Bearer FAKE_TEST_BEARER_xxxxxxxxxxxxxxxx",
        nested: { password: "hunter2", label: "kept-nested-metadata" }
      }
    });

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, new Date(now));
    const record = records.find((item) => item.sourceId === "receipt_metadata_secret_probe");

    expect(record?.content).toContain("req_visible_metadata_probe");
    expect(record?.content).toContain("kept-nested-metadata");
    expect(record?.content).toContain("[redacted]");
    expect(record?.content).not.toContain(fakeSecret);
    expect(record?.content).not.toContain("FAKE_TEST_BEARER");
    expect(record?.content).not.toContain("hunter2");
  });

  it("redacts integration metadata, hook metadata, and skill evidence before searchable record egress", () => {
    const dataset = createDemoDataset();
    const opaqueRefreshToken = "1//0gFAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxx";
    const opaqueClientSecret = "opaque-client-secret-without-provider-prefix";
    const opaqueSigningSecret = "opaque-signing-secret-without-provider-prefix";
    dataset.integrations.push({
      id: "int_metadata_secret_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      provider: "composio",
      appSlug: "metadata-secret-probe",
      displayName: "Metadata Secret Probe",
      providerConnectionId: "cmp_metadata_secret_probe",
      status: "connected",
      metadata: { refreshToken: opaqueRefreshToken, note: "visible-integration-note" }
    });
    dataset.hookEvents.push({
      id: "hook_metadata_secret_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_metadata_secret_probe",
      eventName: "PreToolUse",
      toolName: "metadata.secret.probe",
      decision: "allow",
      reason: "visible hook reason",
      payloadHash: "hash_metadata_secret_probe",
      createdAt: now,
      metadata: { clientSecret: opaqueClientSecret, detail: "visible-hook-detail" }
    });
    dataset.skills.push({
      id: "skill_metadata_secret_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      name: "metadata secret probe",
      description: "visible skill description",
      triggerReason: "visible skill trigger",
      status: "candidate",
      origin: "agent",
      sourceReceiptIds: [],
      evidence: { signingSecret: opaqueSigningSecret, detail: "visible-skill-detail" },
      createdAt: now,
      updatedAt: now
    });

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, new Date(now));
    const content = records
      .filter((record) => [
        "int_metadata_secret_probe",
        "hook_metadata_secret_probe",
        "skill_metadata_secret_probe"
      ].includes(record.sourceId))
      .map((record) => record.content)
      .join("\n");

    expect(content).toContain("visible-integration-note");
    expect(content).toContain("visible-hook-detail");
    expect(content).toContain("visible-skill-detail");
    expect(content).toContain("[redacted]");
    expect(content).not.toContain(opaqueRefreshToken);
    expect(content).not.toContain(opaqueClientSecret);
    expect(content).not.toContain(opaqueSigningSecret);
  });

  it("excludes deprecated and archived skills from searchable records and retrieval", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      {
        id: "skill_live_retrieval_probe",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "live retrieval probe",
        description: "live-skill-marker active guidance for retrieval",
        triggerReason: "live retrieval probe",
        status: "active",
        origin: "agent",
        sourceReceiptIds: [],
        evidence: {},
        createdAt: now,
        updatedAt: now
      },
      {
        id: "skill_archived_retrieval_probe",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "archived retrieval probe",
        description: "archived-skill-marker should not be retrievable",
        triggerReason: "archived retrieval probe",
        status: "archived",
        origin: "agent",
        sourceReceiptIds: [],
        evidence: {},
        createdAt: now,
        updatedAt: now
      },
      {
        id: "skill_deprecated_retrieval_probe",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        name: "deprecated retrieval probe",
        description: "deprecated-skill-marker should not be retrievable",
        triggerReason: "deprecated retrieval probe",
        status: "deprecated",
        origin: "agent",
        sourceReceiptIds: [],
        evidence: {},
        createdAt: now,
        updatedAt: now
      }
    ];

    const records = buildSearchableRecords(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }, new Date(now));
    expect(records.map((record) => record.sourceId)).toContain("skill_live_retrieval_probe");
    expect(records.map((record) => record.sourceId)).not.toContain("skill_archived_retrieval_probe");
    expect(records.map((record) => record.sourceId)).not.toContain("skill_deprecated_retrieval_probe");

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "Use live-skill-marker and ignore archived-skill-marker plus deprecated-skill-marker.",
      forceRefresh: true
    }, new Date(now));
    const sourceIds = result.items.map((item) => item.sourceId);
    expect(sourceIds).toContain("skill_live_retrieval_probe");
    expect(sourceIds).not.toContain("skill_archived_retrieval_probe");
    expect(sourceIds).not.toContain("skill_deprecated_retrieval_probe");
  });
});

// P2.A6: per-workspace recency half-life overrides reach the live ranking path.
describe("workspace recency half-life overrides (P2.A6)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    clearRetrievalCache();
  });

  function memoryAt(id: string, createdAt: string) {
    return {
      id,
      workspaceId: "ws_demo",
      scope: "global" as const,
      namespace: "recency-twin",
      subject: "incident postmortem playbook",
      content: "Incident postmortem playbook: triage, timeline, blameless writeup, action items.",
      source: "agent" as const,
      confidence: 0.9,
      createdAt
    };
  }

  it("a slower memory half-life lifts an old memory's score (and the settings change busts the cache)", () => {
    const dataset = createDemoDataset();
    // Identical content, 180 days apart: under the default 90d memory half-life the old
    // twin decays well below the fresh one.
    dataset.memories.push(
      memoryAt("memory_recency_fresh", "2026-05-19T12:00:00.000Z"),
      memoryAt("memory_recency_old", "2025-11-20T12:00:00.000Z")
    );
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      taskHint: "incident postmortem playbook"
    };
    const scoreOf = (result: ReturnType<typeof retrieveForContext>, id: string) =>
      result.items.find((item) => item.sourceId === id)?.score ?? 0;

    const base = retrieveForContext(dataset, input, new Date(now));
    const baseOld = scoreOf(base, "memory_recency_old");
    const baseFresh = scoreOf(base, "memory_recency_fresh");
    expect(baseFresh).toBeGreaterThan(baseOld);

    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
    if (!workspace) throw new Error("missing ws_demo fixture");
    workspace.settings = { retrieval: { recencyHalfLifeDays: { memories: 3650 } } };

    // No forceRefresh: the settings change alone must invalidate the cached ranking.
    const tuned = retrieveForContext(dataset, input, new Date(now));
    expect(tuned.receipt.cacheStatus).toBe("miss");
    const tunedOld = scoreOf(tuned, "memory_recency_old");
    expect(tunedOld).toBeGreaterThan(baseOld);
    // With a ~10-year half-life the 180-day gap barely matters: the twins converge.
    expect(tunedOld).toBeGreaterThan(scoreOf(tuned, "memory_recency_fresh") * 0.9);
  });
});
