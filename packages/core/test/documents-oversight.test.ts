import { describe, expect, it } from "vitest";

import {
  applyDocumentSearchFacets,
  documentSearchHasFacets,
  getDocumentBacklinks,
  getDocumentProvenance,
  parseFacetQuery,
  searchDocumentsFromSemanticHits
} from "../src/documents.js";
import { obsidianFrontmatterMetadata, splitObsidianFrontmatter } from "../src/frontmatter.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, ToolCallReceipt } from "../src/types.js";

// ws_demo membership: user_avenox = owner (privileged), user_ayse = editor, user_reader = viewer.
// Documents written by an agent default to seat-private, owned by the agent's human owner.
const WS = "ws_demo";
const PROJ = "proj_serai";

function addAyseAgent(dataset: HubDataset): void {
  dataset.actors.push({
    id: "agent_ayse",
    workspaceId: WS,
    projectId: PROJ,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Ayse Agent",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Ayse Agent"
  });
}

function chunkIdsFor(store: InMemoryHubStore, documentId: string): string[] {
  return store
    .snapshot()
    .documentChunks.filter((chunk) => chunk.documentId === documentId)
    .map((chunk) => chunk.id);
}

describe("parseFacetQuery", () => {
  it("returns the raw query unchanged and empty facets when there are no field: tokens", () => {
    const parsed = parseFacetQuery("deploy rollback incident");
    expect(parsed.query).toBe("deploy rollback incident");
    expect(parsed.facets).toEqual({});
    expect(parsed.unknownFacetTokens).toEqual([]);
    expect(documentSearchHasFacets(parsed.facets)).toBe(false);
  });

  it.each([
    ["kind:markdown deploys", { kind: "markdown" }, "deploys"],
    ["author:agent_codex since:7d incident", { author: "agent_codex", since: "7d" }, "incident"],
    ["surface:codex run:sess_42", { surface: "codex", run: "sess_42" }, ""],
    ["path:notes/runbooks alert", { path: "notes/runbooks" }, "alert"]
  ])("parses %s into typed facets and strips them from the free text", (raw, expectedFacets, expectedQuery) => {
    const parsed = parseFacetQuery(raw);
    expect(parsed.facets).toMatchObject(expectedFacets);
    expect(parsed.query).toBe(expectedQuery);
    expect(documentSearchHasFacets(parsed.facets)).toBe(true);
  });

  it("supports quoted facet values containing spaces", () => {
    const parsed = parseFacetQuery('author:"Jane Doe" launch metrics');
    expect(parsed.facets.author).toBe("Jane Doe");
    expect(parsed.query).toBe("launch metrics");
  });

  it("leaves an unrecognized field:value token in the free text and reports it (no silent swallow)", () => {
    const parsed = parseFacetQuery("https://example.com/runbook deploy");
    expect(parsed.facets).toEqual({});
    expect(parsed.unknownFacetTokens).toContain("https://example.com/runbook");
    expect(parsed.query).toBe("https://example.com/runbook deploy");
  });

  it("ignores a facet key with an empty value", () => {
    const parsed = parseFacetQuery("kind: deploy");
    expect(parsed.facets.kind).toBeUndefined();
    // The bare `kind:` is not a valid field:value (no value), so it stays as free text.
    expect(parsed.query).toContain("deploy");
  });

  it("trims trailing sentence punctuation from a bare value but preserves internal colons (ISO since)", () => {
    expect(parseFacetQuery("kind:markdown.").facets.kind).toBe("markdown");
    expect(parseFacetQuery("path:notes/runbooks, deploy").facets.path).toBe("notes/runbooks");
    // Only trailing .,; are trimmed — an ISO datetime's internal colons survive intact.
    expect(parseFacetQuery("since:2026-01-01T00:00:00Z").facets.since).toBe("2026-01-01T00:00:00Z");
  });

  it("recognizes a tag: facet and strips it from the free text", () => {
    const parsed = parseFacetQuery("tag:runbook deploy");
    expect(parsed.facets.tag).toBe("runbook");
    expect(parsed.query).toBe("deploy");
    expect(parsed.unknownFacetTokens).toEqual([]);
  });

  it("supports a quoted tag value with spaces", () => {
    expect(parseFacetQuery('tag:"on call"').facets.tag).toBe("on call");
  });
});

describe("applyDocumentSearchFacets", () => {
  // Privileged viewer (user_avenox) sees BOTH a codex-authored doc and an ayse-authored doc, so the
  // base item set spans two authors/surfaces — letting us prove each facet narrows correctly.
  function seedTwoAuthors() {
    const dataset = createDemoDataset();
    addAyseAgent(dataset);
    const store = new InMemoryHubStore(dataset);
    const md = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/alpha.md", title: "Alpha", content: "# Alpha\n\nalpha shared note about deploys" });
    const code = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "src/beta.py", title: "Beta", content: "# Beta\n\nbeta shared note about deploys" });
    const ayse = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_ayse", path: "notes/gamma.md", title: "Gamma", content: "# Gamma\n\ngamma shared note about deploys" });
    const base = store.searchDocuments({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web", query: "note", maxItems: 50 });
    return { store, base, md: md.document, code: code.document, ayse: ayse.document };
  }

  it("returns the input array unchanged when no facets are set", () => {
    const { base } = seedTwoAuthors();
    const out = applyDocumentSearchFacets({ dataset: createDemoDataset(), items: base.items, facets: {} });
    expect(out).toBe(base.items);
  });

  it("LEAK INVARIANT: facets can only drop items, never add or reorder", () => {
    const { store, base } = seedTwoAuthors();
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { kind: "markdown" } });
    expect(out.length).toBeLessThanOrEqual(base.items.length);
    expect(out.length).toBeGreaterThan(0); // guard: a regression that drops everything must not vacuously pass
    const baseIds = new Set(base.items.map((item) => item.chunk.id));
    expect(out.every((item) => baseIds.has(item.chunk.id))).toBe(true);
  });

  it("narrows by kind (markdown excludes the .py/code doc)", () => {
    const { store, base, md, code } = seedTwoAuthors();
    expect(md.kind).toBe("markdown");
    expect(code.kind).toBe("code");
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { kind: "markdown" } });
    expect(out.every((item) => item.document.kind === "markdown")).toBe(true);
    expect(out.some((item) => item.document.id === code.id)).toBe(false);
  });

  it("narrows by path substring", () => {
    const { store, base, code } = seedTwoAuthors();
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { path: "notes/" } });
    expect(out.every((item) => item.document.path.includes("notes/"))).toBe(true);
    expect(out.some((item) => item.document.id === code.id)).toBe(false);
  });

  it("narrows by frontmatter tag — exact match, NOT a body substring", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/tagged.md", title: "Tagged", content: "---\ntags: [runbook, ops]\n---\n# Tagged\n\nshared note about deploys" });
    // An untagged doc that merely MENTIONS "runbook" in prose must NOT match the tag facet.
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/mentions.md", title: "Mentions", content: "# Mentions\n\nthis note about deploys references a runbook in prose" });
    const base = store.searchDocuments({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web", query: "note", maxItems: 50 });
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { tag: "runbook" } });
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((item) => item.document.path === "notes/tagged.md")).toBe(true);
    expect(out.some((item) => item.document.path === "notes/mentions.md")).toBe(false);
  });

  it("narrows by vault-synced frontmatter tags stored in metadata", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.upsertDocument({
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_codex",
      path: "notes/vault-tagged.md",
      title: "Vault Tagged",
      content: "# Vault Tagged\n\nshared note body",
      metadata: obsidianFrontmatterMetadata(splitObsidianFrontmatter("---\ntags: [runbook, ops]\n---\n# Vault Tagged\n\nshared note body"))
    });
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/vault-untagged.md", title: "Vault Untagged", content: "# Vault Untagged\n\nshared note body" });
    const base = store.searchDocuments({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web", query: "note", maxItems: 50 });
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { tag: "runbook" } });
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((item) => item.document.path === "notes/vault-tagged.md")).toBe(true);
  });

  it("matches a tag case-insensitively", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/ci.md", title: "CI", content: "---\ntags: [Runbook]\n---\n# CI\n\nshared note body" });
    const base = store.searchDocuments({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web", query: "note", maxItems: 50 });
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { tag: "runbook" } });
    expect(out.some((item) => item.document.path === "notes/ci.md")).toBe(true);
  });

  it("narrows by authoring actor id and by a displayName substring", () => {
    const { store, base, ayse } = seedTwoAuthors();
    const byId = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { author: "agent_ayse" } });
    expect(byId.every((item) => item.document.id === ayse.id)).toBe(true);
    expect(byId.length).toBeGreaterThan(0);

    const byName = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { author: "ayse" } });
    expect(byName.length).toBeGreaterThan(0);
    expect(byName.every((item) => item.document.id === ayse.id)).toBe(true);
  });

  it("narrows by authoring surface", () => {
    const { store, base, ayse } = seedTwoAuthors();
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { surface: "cli" } });
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((item) => item.document.id === ayse.id)).toBe(true);
  });

  it("narrows by since: an inclusive lower bound on updatedAt (boundary included, strictly-after excluded)", () => {
    const { store, base, md } = seedTwoAuthors();
    const updatedAt = md.updatedAt;
    const included = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { since: updatedAt } });
    expect(included.some((item) => item.document.id === md.id)).toBe(true);

    const justAfter = new Date(Date.parse(updatedAt) + 1000).toISOString();
    const excluded = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { since: justAfter } });
    expect(excluded.some((item) => item.document.id === md.id)).toBe(false);
  });

  it("no-ops the since filter on an unparseable value rather than dropping everything", () => {
    const { store, base } = seedTwoAuthors();
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { since: "not-a-date" } });
    expect(out.length).toBe(base.items.length);
  });

  it("narrows by run: the sessionId of the current revision's source receipt", () => {
    const { store, base, md, code } = seedTwoAuthors();
    const dataset = store.snapshot();
    const revision = dataset.documentRevisions.find((rev) => rev.id === md.currentRevisionId)!;
    revision.sourceReceiptId = "rcpt_run_probe";
    dataset.receipts.push({
      id: "rcpt_run_probe",
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_codex",
      sessionId: "sess_run_9",
      toolName: "hub_create_document",
      riskLevel: "write",
      inputHash: "hash",
      status: "executed",
      startedAt: "2026-05-29T00:00:00.000Z"
    } as ToolCallReceipt);
    const out = applyDocumentSearchFacets({ dataset, items: base.items, facets: { run: "sess_run_9" } });
    expect(out.some((item) => item.document.id === md.id)).toBe(true);
    expect(out.some((item) => item.document.id === code.id)).toBe(false);
  });

  it("degrades closed: author/run facets drop items whose actor/receipt cannot be resolved", () => {
    const { store, base } = seedTwoAuthors();
    const out = applyDocumentSearchFacets({ dataset: store.snapshot(), items: base.items, facets: { run: "sess_does_not_exist" } });
    expect(out).toHaveLength(0);
  });
});

describe("faceted searchDocuments end-to-end (audience gate first, facets second)", () => {
  function seed() {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/alpha.md", title: "Alpha", content: "# Alpha\n\nalpha shared note about deploys" });
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "src/beta.md", title: "Beta", content: "# Beta\n\nbeta shared note about deploys" });
    return store;
  }

  it("applies a path: facet to a keyword search and records it on the receipt", () => {
    const store = seed();
    const result = store.searchDocuments({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", query: "path:notes note", maxItems: 50 });
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((item) => item.document.path.includes("notes"))).toBe(true);
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-search", appliedFacets: { path: "notes" }, textQuery: "note" });
  });

  it("still honors the audience gate: a non-privileged viewer matching a facet gets nothing", async () => {
    const store = seed();
    const asReader = await store.searchDocumentsSemantic({ workspaceId: WS, projectId: PROJ, ownerId: "user_reader", surface: "web", query: "path:notes note", maxItems: 50 });
    expect(asReader.items).toHaveLength(0);
  });

  it("faceting works on the semantic-hits path with hit order preserved before the cap", () => {
    const store = seed();
    const dataset = store.snapshot();
    const alpha = dataset.documents.find((doc) => doc.path === "notes/alpha.md")!;
    const beta = dataset.documents.find((doc) => doc.path === "src/beta.md")!;
    const hits = [
      ...chunkIdsFor(store, beta.id).map((chunkId) => ({ chunkId, score: 0.9 })),
      ...chunkIdsFor(store, alpha.id).map((chunkId) => ({ chunkId, score: 0.4 }))
    ];
    const result = searchDocumentsFromSemanticHits({ dataset, workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", query: "path:notes note", hits, maxItems: 50 });
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((item) => item.document.path.includes("notes"))).toBe(true);
    expect(result.items.some((item) => item.document.id === beta.id)).toBe(false);
  });

  it("LEAK GUARD: the semantic receipt never exposes the pre-gate RPC hit count or truncation to a denied viewer", () => {
    const dataset = createDemoDataset();
    addAyseAgent(dataset);
    const store = new InMemoryHubStore(dataset);
    const secret = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_ayse", path: "notes/secret.md", title: "Secret", content: "# Secret\n\nsecret kappa metrics" });
    const chunkId = chunkIdsFor(store, secret.document.id)[0]!;
    // The hybrid RPC (service_role, workspace-scoped) would surface this chunk; the gate drops it
    // for user_reader. The receipt must NOT betray that a forbidden hit existed.
    const asReader = searchDocumentsFromSemanticHits({ dataset: store.snapshot(), workspaceId: WS, projectId: PROJ, ownerId: "user_reader", surface: "web", query: "kappa", hits: [{ chunkId, score: 0.99 }] });
    expect(asReader.items).toHaveLength(0);
    expect(asReader.retrievalReceipt.truncated).toBe(false);
    expect((asReader.retrievalReceipt.metadata as { candidateHitCount?: number }).candidateHitCount).toBe(0);
  });

  it("surfaces unrecognized field:value tokens on the retrieval receipt (no silent swallow)", () => {
    const store = seed();
    const result = store.searchDocuments({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", query: "typo:value note", maxItems: 50 });
    expect((result.retrievalReceipt.metadata as { unknownFacetTokens?: string[] }).unknownFacetTokens).toContain("typo:value");
  });

  it("does not return documents from another project in the same workspace", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const here = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/here.md", title: "Here", content: "# Here\n\nshared zeta note" });
    store.upsertDocument({ workspaceId: WS, projectId: "proj_avenoxos", actorId: "agent_codex", path: "notes/there.md", title: "There", content: "# There\n\nshared zeta note" });
    const result = store.searchDocuments({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", query: "zeta", maxItems: 50 });
    expect(result.items.some((item) => item.document.id === here.document.id)).toBe(true);
    expect(result.items.every((item) => item.document.projectId === PROJ)).toBe(true);
  });

  it("returns no keyword results when none of the query tokens match readable chunks", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/noise.md", title: "Noise", content: "# Noise\n\nordinary searchable content" });

    const result = store.searchDocuments({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", query: "zzvaultdocsnomatch999", maxItems: 50 });

    expect(result.items).toEqual([]);
    expect(result.retrievalReceipt.truncated).toBe(false);
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-search" });
  });
});

describe("getDocumentBacklinks", () => {
  function seedLinked() {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const target = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/target.md", title: "Target", content: "# Target\n\nThe target note." });
    const source = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/source.md", title: "Source", content: "# Source\n\nSee [[target]] for the details." });
    return { store, targetId: target.document.id, sourceId: source.document.id };
  }

  it("returns inbound links to a visible document, enriched with the source path/title", () => {
    const { store, targetId, sourceId } = seedLinked();
    const result = store.getDocumentBacklinks({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", documentId: targetId });
    expect(result.document?.id).toBe(targetId);
    expect(result.backlinks.map((link) => link.fromDocumentId)).toContain(sourceId);
    const link = result.backlinks.find((item) => item.fromDocumentId === sourceId);
    expect(link).toMatchObject({ fromPath: "notes/source.md", fromTitle: "Source" });
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-backlinks", documentId: targetId, targetVisible: true });
  });

  it("returns empty with document undefined when the target is not visible to the viewer (no existence leak)", () => {
    const { store, targetId } = seedLinked();
    const result = store.getDocumentBacklinks({ workspaceId: WS, projectId: PROJ, ownerId: "user_reader", surface: "web", documentId: targetId });
    expect(result.document).toBeUndefined();
    expect(result.backlinks).toHaveLength(0);
    expect(result.retrievalReceipt.metadata).toMatchObject({ targetVisible: false });
  });

  it("LEAK GUARD: a backlink from a source the viewer cannot read is dropped, even when the target is shared to them", () => {
    const { store, targetId, sourceId } = seedLinked();
    // Grant the reader read access to the TARGET only — the source stays seat-private to user_avenox.
    store.grantResourceShare({
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_codex",
      resourceKind: "document",
      resourceId: targetId,
      granteeWorkspaceId: WS,
      granteeOwnerId: "user_reader",
      permission: "read"
    });
    const asReader = store.getDocumentBacklinks({ workspaceId: WS, projectId: PROJ, ownerId: "user_reader", surface: "web", documentId: targetId });
    expect(asReader.document?.id).toBe(targetId); // target now visible
    expect(asReader.backlinks).toHaveLength(0); // but the private source must not surface

    const asOwner = store.getDocumentBacklinks({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web", documentId: targetId });
    expect(asOwner.backlinks.map((link) => link.fromDocumentId)).toContain(sourceId);
  });

  it("excludes dangling (unresolved) links — they are outgoing references, not backlinks", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const ghostLinker = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/only.md", title: "Only", content: "# Only\n\nLinks to [[does-not-exist]]." });
    const result = store.getDocumentBacklinks({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", documentId: ghostLinker.document.id });
    expect(result.backlinks).toHaveLength(0);
  });
});

describe("getDocumentProvenance", () => {
  function seedTwo() {
    const dataset = createDemoDataset();
    addAyseAgent(dataset);
    const store = new InMemoryHubStore(dataset);
    const a = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/a.md", title: "A", content: "# A\n\nNote A." });
    const b = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_ayse", path: "notes/b.md", title: "B", content: "# B\n\nNote B." });
    return { store, aId: a.document.id, bId: b.document.id };
  }

  it("returns provenance for every visible document with the authoring actor resolved", () => {
    const { store, aId, bId } = seedTwo();
    const result = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web" });
    const byId = new Map(result.items.map((item) => [item.documentId, item]));
    expect(byId.get(aId)?.authoringActorId).toBe("agent_codex");
    expect(byId.get(bId)?.authoringActorId).toBe("agent_ayse");
    expect(byId.get(bId)?.authoringSurface).toBe("cli");
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-provenance" });
  });

  it("scopes to a single document when documentId is provided", () => {
    const { store, aId } = seedTwo();
    const result = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", documentId: aId });
    expect(result.items.map((item) => item.documentId)).toEqual([aId]);
  });

  it("excludes documents the viewer cannot read", () => {
    const { store, aId, bId } = seedTwo();
    // user_reader is a non-privileged viewer: it sees neither seat-private doc.
    const asReader = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, ownerId: "user_reader", surface: "web" });
    const ids = asReader.items.map((item) => item.documentId);
    expect(ids).not.toContain(aId);
    expect(ids).not.toContain(bId);
  });

  it("flags staleness against an explicit now and aggregates the count on the receipt", () => {
    const { store } = seedTwo();
    const result = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web", now: "2999-01-01T00:00:00.000Z", staleAfterDays: 30 });
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.every((item) => item.isStale)).toBe(true);
    expect(result.retrievalReceipt.metadata).toMatchObject({ staleCount: result.items.length });
  });

  it("persists the retrieval receipt on the store", () => {
    const { store } = seedTwo();
    const result = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, ownerId: "user_avenox", surface: "web" });
    const persisted = store.snapshot().retrievalReceipts.find((receipt) => receipt.id === result.retrievalReceipt.id);
    expect(persisted).toBeTruthy();
  });
});

describe("upsertDocument update preserves path/title when the caller omits them", () => {
  it("does not rename a document to untitled.md when an edit sends only content", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/keep.md", title: "Keep Me", content: "# Keep Me\n\nv1" });
    const updated = store.upsertDocument({
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_codex",
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      content: "# Keep Me\n\nv2"
    });
    expect(updated.created).toBe(false);
    expect(updated.document.path).toBe("notes/keep.md");
    expect(updated.document.title).toBe("Keep Me");
    expect(updated.revision.content).toContain("v2");
  });

  it("still applies an explicit path/title change on update", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/rename.md", title: "Old", content: "# Old\n\nx" });
    const renamed = store.upsertDocument({
      workspaceId: WS,
      projectId: PROJ,
      actorId: "agent_codex",
      documentId: created.document.id,
      parentRevisionId: created.revision.id,
      path: "notes/renamed.md",
      title: "New",
      content: "# New\n\nx"
    });
    expect(renamed.document.path).toBe("notes/renamed.md");
    expect(renamed.document.title).toBe("New");
  });

  it("excludes archived documents by default but includes them under status 'all'", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const doc = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", path: "notes/old.md", title: "Old", content: "# Old\n\nretired note" });
    store.archiveDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", documentId: doc.document.id });

    const active = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp" });
    expect(active.items.map((item) => item.documentId)).not.toContain(doc.document.id);

    const all = store.getDocumentProvenance({ workspaceId: WS, projectId: PROJ, actorId: "agent_codex", surface: "mcp", status: "all" });
    expect(all.items.map((item) => item.documentId)).toContain(doc.document.id);
  });
});
