import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assessDocumentLifecycle,
  documentStalenessSignals,
  extractDocumentInterlinks,
  planDocumentGardener,
  scoreDocumentInjectionCandidate
} from "../src/documents/index.js";
import {
  attachDocumentInjectionMetadata,
  clearDocumentInjectionMetadataCache,
  documentInjectionMetadata,
  getDocumentInjectionMetadataCacheStats
} from "../src/documents/lifecycle.js";
import { documentWriteDenialReceipt, withDocumentWriteDenialReceipt } from "../src/documents/write.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { buildSearchableRecords } from "../src/retrieval.js";
import { InMemoryHubStore } from "../src/store.js";
import type { ToolCallReceipt } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

describe("document lifecycle gardener", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T00:00:00.000Z"));
    clearDocumentInjectionMetadataCache();
  });
  afterEach(() => vi.useRealTimers());
  it("plans non-destructive maintenance and compiled-document preference from existing document health signals", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const raw = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "notes/raw-agent-note.md",
      title: "Raw Agent Note",
      content: "# Raw Agent Note\n\nThis older note links to [[Missing Target]] and should be distilled.",
      now: "2026-04-01T00:00:00.000Z"
    });
    const compiled = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "compiled/prd.md",
      title: "Compiled PRD Knowledge",
      content: "# Compiled PRD Knowledge\n\nDistilled current knowledge from the raw note.",
      metadata: {
        documentRole: "compiled-knowledge",
        compiledFromSource: {
          sourceId: "ctx_prd",
          sourceRevisionIds: [raw.revision.id],
          sourceChunkIds: raw.chunks.map((chunk) => chunk.id)
        }
      },
      now: "2026-06-01T00:00:00.000Z"
    });
    const rawRecord = store.snapshot().documents.find((document) => document.id === raw.document.id)!;
    rawRecord.lastIndexedAt = "2026-03-31T00:00:00.000Z";
    const revisionCountBefore = store.snapshot().documentRevisions.length;

    const plan = store.planDocumentGardener({
      ...scope,
      contextSourceId: "ctx_prd",
      staleAfterDays: 30,
      now: "2026-06-16T00:00:00.000Z"
    });

    const rawAssessment = plan.assessments.find((assessment) => assessment.documentId === raw.document.id);
    expect(rawAssessment).toMatchObject({
      state: "needs-reindex",
      isStale: true,
      needsReindex: true,
      isCompiled: false,
      coveredByCompiledDocumentId: compiled.document.id,
      unresolvedLinkCount: 1
    });
    expect(rawAssessment?.injectionScoreMultiplier).toBeLessThan(1);

    const compiledAssessment = plan.assessments.find((assessment) => assessment.documentId === compiled.document.id);
    expect(compiledAssessment).toMatchObject({
      state: "compiled",
      isCompiled: true,
      needsReindex: false
    });
    expect(compiledAssessment?.injectionScoreMultiplier).toBeGreaterThan(1);

    const rawActions = plan.recommendations
      .filter((item) => item.documentId === raw.document.id)
      .map((item) => item.action)
      .sort();
    expect(rawActions).toEqual(["prefer-compiled", "refresh-stale", "reindex", "repair-links"]);
    expect(plan.summary).toMatchObject({
      total: 2,
      stale: 1,
      needsReindex: 1,
      unresolvedLinks: 1,
      coveredByCompiled: 1
    });
    expect(plan.retrievalReceipt.metadata).toMatchObject({ mode: "document-gardener", recommendationCount: 4 });
    const expectedRecommendation = (action: string, severity: string, reason: string, metadata: Record<string, unknown>, relatedDocumentId?: string) => ({
      id: `doc_gardener_${sha256({ workspaceId: scope.workspaceId, action, severity, documentId: raw.document.id, reason, metadata, relatedDocumentId }).slice(0, 24)}`,
      action, severity, documentId: raw.document.id,
      ...(relatedDocumentId ? { relatedDocumentId } : {}), reason, metadata
    });
    expect(plan.recommendations).toEqual([
      expectedRecommendation("reindex", "high", "Document was edited after its last index pass or has never been indexed.", { path: raw.document.path }),
      expectedRecommendation("refresh-stale", "low", "Document is stale and should be reviewed before it is promoted into context.", { path: raw.document.path, ageDays: 76 }),
      expectedRecommendation("repair-links", "low", "Document has unresolved outbound links that weaken graph recall.", { path: raw.document.path, unresolvedLinkCount: 1 }),
      expectedRecommendation("prefer-compiled", "info", "Raw source document is covered by an active compiled knowledge artifact; prompt injection should prefer the compiled artifact.", { path: raw.document.path, compiledPath: compiled.document.path }, compiled.document.id)
    ]);
    expect(plan.summary).toEqual({
      total: 2,
      byState: { active: 0, stale: 0, "needs-reindex": 1, canonical: 0, compiled: 1, archived: 0 },
      stale: 1, needsReindex: 1, unresolvedLinks: 1, coveredByCompiled: 1
    });
    expect(getDocumentInjectionMetadataCacheStats()).toEqual({ corpusBuilds: 0, scopeBuilds: 0, documentBuilds: 0 });

    const rawAfter = store.snapshot().documents.find((document) => document.id === raw.document.id)!;
    expect(rawAfter.status).toBe("active");
    expect(rawAfter.currentRevisionId).toBe(raw.revision.id);
    expect(store.snapshot().documentRevisions).toHaveLength(revisionCountBefore);
  });

  it("suggests related documents and missing links without mutating document content", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const launchPlan = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "runbooks/sample-launch-plan.md",
      title: "Sample Launch Plan",
      content: "# Sample Launch Plan\n\nLaunch sequence and role ownership.",
      metadata: {
        tags: ["launch", "sample", "operations"]
      },
      now: "2026-06-15T00:00:00.000Z"
    });
    const runbook = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "runbooks/sample-launch-runbook.md",
      title: "Sample Launch Runbook",
      content: "# Sample Launch Runbook\n\nExecution checks for the launch lane.",
      metadata: {
        tags: ["launch", "sample", "checklist"]
      },
      now: "2026-06-15T00:00:00.000Z"
    });
    const revisionCountBefore = store.snapshot().documentRevisions.length;

    const plan = store.planDocumentGardener({
      ...scope,
      contextSourceId: "ctx_prd",
      staleAfterDays: 30,
      now: "2026-06-16T00:00:00.000Z"
    });

    const relationActions = plan.recommendations
      .filter((item) =>
        item.documentId === launchPlan.document.id &&
        item.relatedDocumentId === runbook.document.id
      )
      .map((item) => item.action)
      .sort();
    expect(relationActions).toEqual(["suggest-link", "suggest-related"]);
    const related = plan.recommendations.find((item) => item.action === "suggest-related");
    expect(related?.metadata).toMatchObject({
      path: "runbooks/sample-launch-plan.md",
      relatedPath: "runbooks/sample-launch-runbook.md",
      signals: expect.arrayContaining(["same-context-source", "shared-tags"])
    });

    const launchAfter = store.getDocumentContent({
      ...scope,
      documentId: launchPlan.document.id
    });
    expect(launchAfter.content).toContain("Launch sequence and role ownership.");
    expect(store.snapshot().documentRevisions).toHaveLength(revisionCountBefore);
  });

  it("does not suggest a missing link when related documents are already directly linked", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const launchPlan = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "runbooks/sample-launch-plan.md",
      title: "Sample Launch Plan",
      content: "# Sample Launch Plan\n\nSee [[sample-launch-runbook]] for execution checks.",
      metadata: {
        tags: ["launch", "sample", "operations"]
      },
      now: "2026-06-15T00:00:00.000Z"
    });
    const runbook = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "runbooks/sample-launch-runbook.md",
      title: "Sample Launch Runbook",
      content: "# Sample Launch Runbook\n\nExecution checks for the launch lane.",
      metadata: {
        tags: ["launch", "sample", "checklist"]
      },
      now: "2026-06-15T00:00:00.000Z"
    });

    const plan = store.planDocumentGardener({
      ...scope,
      contextSourceId: "ctx_prd",
      staleAfterDays: 30,
      now: "2026-06-16T00:00:00.000Z"
    });

    expect(plan.recommendations).not.toContainEqual(expect.objectContaining({
      documentId: launchPlan.document.id,
      relatedDocumentId: runbook.document.id,
      action: "suggest-link"
    }));
    expect(plan.recommendations).not.toContainEqual(expect.objectContaining({
      documentId: launchPlan.document.id,
      relatedDocumentId: runbook.document.id,
      action: "suggest-related"
    }));
  });

  it("applies document injection feedback only to prompt injection score", () => {
    const baseline = scoreDocumentInjectionCandidate({ retrievalScore: 0.5 });
    const unused = scoreDocumentInjectionCandidate({
      retrievalScore: 0.5,
      metadata: {
        documentInjectionCount: 4,
        documentUnusedInjectionCount: 3
      }
    });
    const useful = scoreDocumentInjectionCandidate({
      retrievalScore: 0.5,
      metadata: {
        documentInjectionCount: 4,
        documentUsedAfterInjectionCount: 3,
        documentUsedWithoutInjectionCount: 2
      }
    });

    expect(unused.retrievalScore).toBe(0.5);
    expect(unused.injectionScore).toBeLessThan(baseline.injectionScore);
    expect(unused.factors.injectedButUnused).toBeLessThan(1);
    expect(useful.injectionScore).toBeGreaterThan(baseline.injectionScore);
    expect(useful.factors.usedAfterInjection).toBeGreaterThan(1);
    expect(useful.factors.usedWithoutInjection).toBeGreaterThan(1);
  });

  it("does not mark a document covered by compiled artifacts from another workspace or project", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const raw = store.upsertDocument({
      ...scope,
      contextSourceId: "ctx_prd",
      path: "notes/raw-scope.md",
      title: "Raw Scope",
      content: "# Raw Scope\n\nScoped source material.",
      now: "2026-06-15T00:00:00.000Z"
    });
    const dataset = store.snapshot();
    dataset.documents.push(
      {
        ...raw.document,
        id: "doc_foreign_workspace_compiled",
        workspaceId: "ws_foreign",
        projectId: "proj_foreign",
        scope: "project",
        path: "compiled/foreign-workspace.md",
        title: "Foreign Workspace Compiled",
        metadata: {
          documentRole: "compiled-knowledge",
          compiledFromSource: { sourceRevisionIds: [raw.revision.id] }
        }
      },
      {
        ...raw.document,
        id: "doc_sibling_project_compiled",
        projectId: "proj_other",
        scope: "project",
        path: "compiled/sibling-project.md",
        title: "Sibling Project Compiled",
        metadata: {
          documentRole: "compiled-knowledge",
          compiledFromSource: { sourceRevisionIds: [raw.revision.id] }
        }
      }
    );

    const metadata = attachDocumentInjectionMetadata(dataset, raw.document);

    expect(metadata.coveredByCompiledDocumentId).toBeUndefined();
  });

  it("reuses document injection metadata work across chunks for the same document", () => {
    clearDocumentInjectionMetadataCache();
    const dataset = createDemoDataset();
    dataset.documents = [];
    dataset.documentRevisions = [];
    dataset.documentChunks = [];
    dataset.documentIndexJobs = [];
    const store = new InMemoryHubStore(dataset);
    const longBody = `# Large Note\n\n${Array.from({ length: 2500 }, (_, index) => `word${index}`).join(" ")}`;
    const created = store.upsertDocument({
      ...scope,
      path: "notes/large-note.md",
      title: "Large Note",
      content: longBody
    });
    expect(created.chunks.length).toBeGreaterThan(1);

    const records = buildSearchableRecords(store.snapshot(), {
      ...scope,
      surface: "codex",
      task: "metadata cache regression"
    });
    const chunkIds = new Set(created.chunks.map((chunk) => chunk.id));
    const documentRecords = records.filter((record) =>
      record.resourceKind === "document" &&
      record.resourceId === created.document.id &&
      chunkIds.has(String(record.metadata?.chunkId))
    );
    const stats = getDocumentInjectionMetadataCacheStats();

    expect(documentRecords).toHaveLength(created.chunks.length);
    expect(stats).toMatchObject({
      corpusBuilds: 1,
      scopeBuilds: 1,
      documentBuilds: 1
    });
  });
});


describe("assessDocumentLifecycle edge cases", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T00:00:00.000Z"));
    clearDocumentInjectionMetadataCache();
  });
  afterEach(() => vi.useRealTimers());

  function fixture(content = "# Edge note") {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({ ...scope, contextSourceId: "ctx_prd", path: "notes/edge.md", content });
    const dataset = store.snapshot();
    const document = dataset.documents.find((item) => item.id === created.document.id)!;
    return { dataset, document };
  }

  it("retains lifecycle's Math.round boundary separately from provenance's toFixed", () => {
    const { dataset, document } = fixture();
    document.updatedAt = new Date(Date.now() - 5702529600).toISOString();
    const [assessment] = assessDocumentLifecycle({ ...scope, dataset, contextSourceId: "ctx_prd" });
    expect(assessment?.ageDays).toBe(66.002);
    expect(documentStalenessSignals(document, { nowMs: Date.now(), staleAfterDays: 30 }).ageDays).toBe(66.001);
  });

  it.each([
    ["never indexed", "2026-06-15T00:00:00.000Z", undefined, 1, true],
    ["invalid updatedAt", "not-a-date", "2026-06-15T00:00:00.000Z", 0, false],
    ["invalid updatedAt and never indexed", "not-a-date", undefined, 0, true],
    ["invalid index timestamp", "2026-06-15T00:00:00.000Z", "not-a-date", 1, false],
    ["future update", "2026-06-17T00:00:00.000Z", "2026-06-17T00:00:00.000Z", 0, false]
  ] as const)("preserves assessment and injection signals for %s", (_, updatedAt, lastIndexedAt, ageDays, needsReindex) => {
    const { dataset, document } = fixture();
    document.updatedAt = updatedAt;
    document.lastIndexedAt = lastIndexedAt;
    expect(assessDocumentLifecycle({ ...scope, dataset, contextSourceId: "ctx_prd" })[0]).toMatchObject({ ageDays, isStale: false, needsReindex });
    expect(attachDocumentInjectionMetadata(dataset, document)).toMatchObject({ documentIsStale: false, documentNeedsReindex: needsReindex });
  });

  it("counts parsed empty targets while inventory drops them, and resolves anchor-only links locally", () => {
    const { dataset, document } = fixture("# Edge note\n\n[[|empty]] [[#Heading]] [[#^block]]");
    const [assessment] = assessDocumentLifecycle({ ...scope, dataset, contextSourceId: "ctx_prd" });
    expect(assessment).toMatchObject({ outgoingLinkCount: 3, unresolvedLinkCount: 1, backlinkCount: 2 });
    const links = extractDocumentInterlinks([document], new Map(dataset.documentRevisions.map((revision) => [revision.id, revision])));
    expect(links).toHaveLength(2);
    expect(links.map((link) => link.toDocumentId)).toEqual([document.id, document.id]);
    expect(attachDocumentInjectionMetadata(dataset, document).unresolvedLinkCount).toBe(1);
  });

  it("includes archived documents for all status without recommending maintenance on them", () => {
    const { dataset, document } = fixture("# Archived\n\n[[Missing]]");
    document.status = "archived";
    document.updatedAt = "2026-01-01T00:00:00.000Z";
    document.lastIndexedAt = undefined;
    const input = { ...scope, dataset, contextSourceId: "ctx_prd" };
    expect(assessDocumentLifecycle(input)).toEqual([]);
    const plan = planDocumentGardener({ ...input, status: "all" });
    expect(plan.assessments).toHaveLength(1);
    expect(plan.assessments[0]).toMatchObject({ state: "archived", isStale: true, needsReindex: true, unresolvedLinkCount: 1 });
    expect(plan.recommendations).toEqual([]);
    expect(plan.summary.byState.archived).toBe(1);
  });

  it("reuses per-document work and rebuilds corpus/scope after adding a document", () => {
    const { dataset, document } = fixture();
    for (let index = 0; index < 8; index += 1) attachDocumentInjectionMetadata(dataset, document);
    expect(getDocumentInjectionMetadataCacheStats()).toEqual({ corpusBuilds: 1, scopeBuilds: 1, documentBuilds: 1 });
    const global = { ...document, id: "doc_global_cache_pin", scope: "global" as const, projectId: undefined };
    dataset.documents.push(global);
    attachDocumentInjectionMetadata(dataset, document);
    attachDocumentInjectionMetadata(dataset, global);
    expect(getDocumentInjectionMetadataCacheStats()).toEqual({ corpusBuilds: 2, scopeBuilds: 3, documentBuilds: 3 });
    attachDocumentInjectionMetadata(dataset, global);
    expect(getDocumentInjectionMetadataCacheStats()).toEqual({ corpusBuilds: 2, scopeBuilds: 3, documentBuilds: 3 });
  });
});

// RDM1001-18. upsertDocument builds a blocked receipt for a write it denies and throws it attached to
// the error; nothing appended it, so a refused document write left no audit row. Archive, move,
// line-patch and restore all route through upsertDocument and shared the gap.
describe("denied document writes append their blocked receipt", () => {
  const WRITE_DENIED = /Document writes require editor-capable write access\./;
  const viewer = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_readonly", surface: "cli" as const };
  const demotedActorId = "agent_demoted_seat";
  const demoted = { ...viewer, actorId: demotedActorId };

  /**
   * A seat that wrote a private document as an editor and was later demoted to viewer: it still owns
   * the document (so the per-document mutation gate passes) but its seat no longer has write access,
   * which is exactly the denial upsertDocument enforces for archive/move/patch/restore.
   */
  function demotedSeatFixture() {
    const dataset = createDemoDataset();
    const editorMember = dataset.members.find((member) =>
      member.workspaceId === "ws_demo" && member.role === "editor" && member.status === "active" && member.userId);
    expect(editorMember, "the demo dataset needs an active editor seat").toBeDefined();
    const template = dataset.actors.find((actor) => actor.id === "agent_codex")!;
    dataset.actors.push({ ...template, id: demotedActorId, ownerId: editorMember!.userId!, label: "Demoted seat", displayName: "Demoted seat" });
    const store = new InMemoryHubStore(dataset, { clone: false });
    const written = store.upsertDocument({
      ...demoted,
      path: "notes/demoted-seat.md",
      title: "Demoted seat note",
      content: "# Demoted seat note\n\nfirst line\nsecond line"
    });
    const firstRevisionId = written.revision.id;
    store.upsertDocument({ ...demoted, documentId: written.document.id, content: "# Demoted seat note\n\nfirst line\nedited line" });
    editorMember!.role = "viewer";
    return { store, documentId: written.document.id, firstRevisionId };
  }

  function blockedDocumentReceipts(store: InMemoryHubStore, actorId: string): ToolCallReceipt[] {
    return store.snapshot().receipts.filter((receipt) =>
      receipt.actorId === actorId && receipt.status === "blocked" && receipt.toolName === "hub_upsert_document");
  }

  it("records a viewer's denied upsert as exactly one blocked hub_upsert_document receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;
    let thrown: unknown;
    try {
      store.upsertDocument({ ...viewer, path: "notes/viewer.md", title: "Viewer", content: "# Viewer\n\nnot allowed" });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toMatch(WRITE_DENIED);
    const receipts = store.snapshot().receipts;
    expect(receipts).toHaveLength(before + 1);
    const [blocked] = blockedDocumentReceipts(store, viewer.actorId);
    expect(blocked).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai", status: "blocked", riskLevel: "write" });
    // The error carries the receipt as the ledger stored it, so a caller can cite the audit row.
    expect((thrown as { receipt?: ToolCallReceipt }).receipt).toBe(receipts.at(-1));
    expect(store.snapshot().documents.some((document) => document.path === "notes/viewer.md")).toBe(false);
  });

  it.each([
    ["archiveDocument", (store: InMemoryHubStore, documentId: string) => store.archiveDocument({ ...demoted, documentId })],
    ["moveDocument", (store: InMemoryHubStore, documentId: string) => store.moveDocument({ ...demoted, documentId, path: "notes/moved.md" })],
    ["patchDocumentLines", (store: InMemoryHubStore, documentId: string) =>
      store.patchDocumentLines({ ...demoted, documentId, startLine: 3, endLine: 3, replacementContent: "patched line" })],
    ["restoreDocumentRevision", (store: InMemoryHubStore, documentId: string, revisionId: string) =>
      store.restoreDocumentRevision({ ...demoted, documentId, targetRevisionId: revisionId })]
  ] as const)("%s by a demoted seat appends one blocked receipt and changes nothing", (_name, write) => {
    const { store, documentId, firstRevisionId } = demotedSeatFixture();
    const snapshot = store.snapshot();
    const before = { receipts: snapshot.receipts.length, revisions: snapshot.documentRevisions.length, current: snapshot.documents.find((document) => document.id === documentId)!.currentRevisionId };

    expect(() => write(store, documentId, firstRevisionId)).toThrow(WRITE_DENIED);

    expect(store.snapshot().receipts).toHaveLength(before.receipts + 1);
    expect(blockedDocumentReceipts(store, demotedActorId)).toHaveLength(1);
    expect(blockedDocumentReceipts(store, demotedActorId)[0]!.idempotencyKey).toBeUndefined();
    expect(store.snapshot().documentRevisions).toHaveLength(before.revisions);
    expect(store.snapshot().documents.find((document) => document.id === documentId)!.currentRevisionId).toBe(before.current);
  });

  it("a receipt-append failure does not mask the denial error", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;
    const ledgerDown = new Error("fixture receipt ledger unavailable");
    store.appendReceipt = () => { throw ledgerDown; };
    let thrown: unknown;
    try {
      store.upsertDocument({ ...viewer, path: "notes/viewer.md", title: "Viewer", content: "# Viewer" });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toMatch(WRITE_DENIED);
    expect((thrown as { receiptPersistError?: unknown }).receiptPersistError).toBe(ledgerDown);
    // The original blocked receipt is still attached for the caller, unpersisted.
    expect(documentWriteDenialReceipt(thrown)).toMatchObject({ status: "blocked", toolName: "hub_upsert_document" });
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  it("allowed writes append no extra receipt and idempotent replay stays receipt-free", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().receipts.length;
    const blockedBefore = store.snapshot().receipts.filter((receipt) => receipt.status === "blocked").length;
    const input = { ...scope, path: "notes/editor.md", title: "Editor", content: "# Editor\n\nallowed", idempotencyKey: "rdm1001-18-replay" };
    const first = store.upsertDocument(input);
    expect(store.snapshot().receipts).toHaveLength(before + 1);
    expect(first.receipt.status).toBe("executed");
    const replay = store.upsertDocument(input);
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(store.snapshot().receipts).toHaveLength(before + 1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.status === "blocked")).toHaveLength(blockedBefore);
  });

  describe("documentWriteDenialReceipt", () => {
    const blocked = () => createReceipt({
      workspaceId: "ws_demo", actorId: "agent_readonly", toolName: "hub_upsert_document", riskLevel: "write", status: "blocked", input: {}
    });

    it.each([
      ["a plain error", new Error("boom")],
      ["a non-error throw carrying a receipt", { receipt: blocked() }],
      ["an executed receipt", Object.assign(new Error("x"), { receipt: { ...blocked(), status: "executed" } })],
      ["another tool's blocked receipt", Object.assign(new Error("x"), { receipt: { ...blocked(), toolName: "hub_upsert_memory" } })],
      ["a malformed receipt field", Object.assign(new Error("x"), { receipt: "receipt-id" })],
      ["undefined", undefined]
    ])("ignores %s", (_label, value) => {
      expect(documentWriteDenialReceipt(value)).toBeUndefined();
    });

    it("returns the attached blocked hub_upsert_document receipt", () => {
      const receipt = blocked();
      expect(documentWriteDenialReceipt(Object.assign(new Error("denied"), { receipt }))).toBe(receipt);
    });

    it("rethrows non-denial failures without touching the ledger", () => {
      const append = vi.fn((receipt: ToolCallReceipt) => receipt);
      const failure = new Error("Document path notes/x.md is already used");
      expect(() => withDocumentWriteDenialReceipt(() => { throw failure; }, append)).toThrow(failure);
      expect(append).not.toHaveBeenCalled();
      expect(withDocumentWriteDenialReceipt(() => 42, append)).toBe(42);
      expect(append).not.toHaveBeenCalled();
    });
  });
});

describe("document supplied clock and binary gardener boundaries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T00:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("refuses an explicitly invalid clock instead of emitting fresh-looking provenance", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "clock/old.md", content: "Old clock evidence", now: "2026-04-01T00:00:00Z" });
    const before = structuredClone(store.snapshot());
    expect(() => documentInjectionMetadata({ document: written.document, now: new Date(NaN) })).toThrow(/clock|date|instant|time/i);
    expect(() => scoreDocumentInjectionCandidate({
      retrievalScore: 1, metadata: { documentUpdatedAt: written.document.updatedAt }, now: new Date(NaN)
    })).toThrow(/clock|date|instant|time/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("retains the omitted-clock default and actual stale evidence at a frozen valid clock", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "clock/default.md", content: "Default clock control", now: "2026-04-01T00:00:00Z" });
    const implicit = documentInjectionMetadata({ document: written.document, staleAfterDays: 30 });
    const explicit = documentInjectionMetadata({ document: written.document, staleAfterDays: 30, now: new Date() });
    expect(implicit).toEqual(explicit);
    expect(explicit.documentIsStale).toBe(true);
    const score = scoreDocumentInjectionCandidate({ retrievalScore: 1, metadata: implicit, staleAfterDays: 30, now: new Date() });
    expect(score.factors.stale).toBe(0.82);
    expect(score.injectionScore).toBeLessThan(1);
  });

  it("selects real readable documents by binary paths independent of dataset permutation", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = ["gardener/a.md", "gardener/A.md"].map((path) => store.upsertDocument({
      ...scope, path, title: path, content: `# ${path}\n\nUnique gardener boundary.`, now: "2026-04-01T00:00:00Z"
    }));
    const ids = new Set(written.map((v) => v.document.id));
    const original = store.snapshot();
    for (const documents of [original.documents, [...original.documents].reverse()]) {
      const result = planDocumentGardener({ dataset: { ...original, documents }, ...scope, now: "2026-06-16T00:00:00Z", staleAfterDays: 30 });
      expect(result.assessments.filter((v) => ids.has(v.documentId)).map((v) => v.path)).toEqual(["gardener/A.md", "gardener/a.md"]);
      expect(result.recommendations.filter((v) => ids.has(v.documentId) && v.action === "refresh-stale")).toHaveLength(2);
    }
  });
});
