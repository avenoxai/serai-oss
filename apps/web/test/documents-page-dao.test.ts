// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryHubStore, createDemoDataset, createRuntimeStore, extractDocumentInterlinks, obsidianFrontmatterMetadata, splitObsidianFrontmatter } from "@serai/core";
import type { ContextSource, DocumentRecord, DocumentRevision, UUID } from "@serai/core";
import {
  buildDocumentExcerpt,
  documentMetaFromContent,
  getDocumentDetail,
  getDocumentGraph,
  getDocumentTags,
  getDocumentsDashboard,
  projectOutgoingLinks,
  saveDocument,
  saveDocumentFrontmatter,
  SourceManagedDocumentError,
  searchDocumentsForViewer
} from "../lib/dao/documents";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SERAI_FORCE_DEMO", "SERAI_STORE_PATH"];

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

describe("apps/web documents page DAO", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("falls back to demo with an empty tree when Supabase env is missing", async () => {
    const result = await getDocumentsDashboard();
    expect(result.source).toBe("demo");
    expect(result.tree).toEqual([]);
    expect(result.documents).toEqual([]);
    expect(result.provenance).toEqual({});
    expect(result.gardener).toMatchObject({
      summary: { total: 0, stale: 0, needsReindex: 0, unresolvedLinks: 0, coveredByCompiled: 0 },
      recommendations: []
    });
    expect(result.workspaceId).toBe("ws_demo");
    expect(result.projectId).toBe("proj_serai");
  });

  it("resolves a write-capable demo seat so authoring affordances are offered", async () => {
    const result = await getDocumentsDashboard();
    // The demo viewer maps to agent_codex — a real seat — so the editor is offered (the write API
    // still enforces per-actor permission server-side).
    expect(result.viewerCanWrite).toBe(true);
  });

  it("document saves are write-gated at the web wall and affordances reflect role (T1-17)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const daoSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../lib/dao/documents.ts"),
      "utf8"
    );
    // Both authoring mutations pass requireWrite to the auth wall (defense in depth over
    // the store-side actor checks), and the write affordance is role-based, never mere
    // seat presence.
    expect(daoSource.match(/requireWrite: true/g)?.length).toBeGreaterThanOrEqual(2);
    expect(daoSource).toContain("isWriteCapableRole(viewer.role)");
    expect(daoSource).not.toContain("viewerCanWrite: ownedSeatId != null,");
  });

  it("respects SERAI_FORCE_DEMO", async () => {
    process.env.SERAI_FORCE_DEMO = "1";
    const result = await getDocumentsDashboard();
    expect(result.source).toBe("demo");
  });

  it("short-circuits an empty search query to no hits", async () => {
    const result = await searchDocumentsForViewer({ query: "   " });
    expect(result.source).toBe("demo");
    expect(result.hits).toEqual([]);
  });

  it("returns no hits for a query against the empty demo corpus without throwing", async () => {
    const result = await searchDocumentsForViewer({ query: "deploy runbook" });
    expect(result.hits).toEqual([]);
  });

  it("throws when fetching a document that is not visible / does not exist (no existence leak)", async () => {
    await expect(getDocumentDetail({ documentId: "doc_does_not_exist" })).rejects.toThrow();
  });

  it("returns an empty graph over the empty demo corpus without throwing", async () => {
    const result = await getDocumentGraph();
    expect(result.source).toBe("demo");
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("never echoes focusId for an unknown / not-visible document (no existence leak)", async () => {
    const result = await getDocumentGraph({ focusDocumentId: "doc_does_not_exist" });
    expect(result.focusId).toBeUndefined();
  });

  it("returns no tags over the empty demo corpus without throwing", async () => {
    const result = await getDocumentTags();
    expect(result.source).toBe("demo");
    expect(result.tags).toEqual([]);
  });

  it("saveDocument authors a new document attributed to the demo seat", async () => {
    const result = await saveDocument({ path: "notes/web-authored.md", title: "Web Authored", content: "# Web Authored\n\nfrom the browser" });
    expect(result.created).toBe(true);
    expect(result.document.path).toBe("notes/web-authored.md");
    expect(result.document.title).toBe("Web Authored");
    expect(result.revision.content).toContain("from the browser");
  });

  it("does not expose source-managed status for a hidden document id on either save path", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-doc-dao-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
    try {
      const store = createRuntimeStore(createDemoDataset());
      const source: ContextSource = {
        id: "ctx_obsidian_hidden_dao_test",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        type: "obsidian-vault",
        name: "Hidden DAO Test Vault",
        rootUri: "obsidian://ctx_obsidian_hidden_dao_test",
        alias: "hidden-dao-test-vault",
        includeGlobs: ["**/*.md"],
        excludeGlobs: ["**/.git/**", "**/.obsidian*/**", "**/node_modules/**"],
        indexStrategy: "manual",
        enabled: true,
        metadata: { vaultSync: { schemaVersion: 1, manifestHash: "seed", manifest: {} } }
      };
      store.appendContextSource(source);
      const created = store.upsertDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        contextSourceId: source.id,
        sourceUri: `${source.rootUri}/Hidden.md`,
        path: "Hidden.md",
        title: "Hidden",
        content: "# Hidden\n\nsynced"
      });
      store.archiveDocument({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        documentId: created.document.id
      });
      const flush = (store as { flush?: () => Promise<void> }).flush;
      if (flush) await flush.call(store);

      await expect(saveDocument({ documentId: created.document.id, content: "# Hidden\n\nbrowser edit" }))
        .rejects
        .toThrow(/not found in scope|not readable/i);
      await expect(saveDocument({ documentId: created.document.id, content: "# Hidden\n\nbrowser edit" }))
        .rejects
        .not
        .toBeInstanceOf(SourceManagedDocumentError);
      await expect(saveDocumentFrontmatter({ documentId: created.document.id, edit: { set: { tags: ["hidden"] } } }))
        .rejects
        .toThrow(/not found in scope|not readable/i);
      await expect(saveDocumentFrontmatter({ documentId: created.document.id, edit: { set: { tags: ["hidden"] } } }))
        .rejects
        .not
        .toBeInstanceOf(SourceManagedDocumentError);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

const WS = "ws_demo";
const PROJ = "proj_serai";
const ACTOR = "agent_codex"; // demo seat owned by user_avenox

// Build interlinks the same way getDocumentDetail does (over the gated inventory), then project them.
// Uses the REAL core extractDocumentInterlinks — no mocking of @serai/core internals.
function interlinksFor(content: string): {
  fromId: string;
  interlinks: ReturnType<typeof extractDocumentInterlinks>;
  documentsById: Map<string, DocumentRecord>;
} {
  const store = new InMemoryHubStore(createDemoDataset());
  store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, path: "notes/b.md", title: "Beta", content: "# Beta" });
  const a = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: ACTOR, path: "notes/a.md", title: "Alpha", content });
  const snapshot = store.snapshot();
  const documents = snapshot.documents.filter(
    (doc) => doc.workspaceId === WS && doc.projectId === PROJ && doc.status === "active"
  );
  const revisionsById = new Map<UUID, DocumentRevision>(snapshot.documentRevisions.map((rev) => [rev.id, rev]));
  return {
    fromId: a.document.id,
    interlinks: extractDocumentInterlinks(documents, revisionsById),
    documentsById: new Map(documents.map((doc) => [doc.id, doc] as const))
  };
}

describe("projectOutgoingLinks (getDocumentDetail projection)", () => {
  it("splits resolved (navigable) from unresolved (dangling) outbound links", () => {
    const { fromId, interlinks, documentsById } = interlinksFor("See [[b]] for detail, and [[ghost]] which is missing.");
    const { outgoingLinks, unresolvedLinks } = projectOutgoingLinks(interlinks, fromId, documentsById);

    expect(outgoingLinks).toHaveLength(1);
    expect(outgoingLinks[0]?.toPath).toBe("notes/b.md");
    expect(outgoingLinks[0]?.title).toBe("Beta");
    // LEAK GUARD: a resolved toDocumentId is always a document in the gated inventory.
    expect(documentsById.has(outgoingLinks[0]!.toDocumentId)).toBe(true);

    expect(unresolvedLinks).toHaveLength(1);
    expect(unresolvedLinks[0]?.toPath.toLowerCase()).toContain("ghost");
    // UnresolvedLinkView never carries a documentId (non-navigable, by-path text only).
    expect((unresolvedLinks[0] as Record<string, unknown>).toDocumentId).toBeUndefined();
  });

  it("de-duplicates repeated links to the same target", () => {
    const { fromId, interlinks, documentsById } = interlinksFor("[[b]] then [[b]] again and [[b|Beta alias]].");
    const { outgoingLinks } = projectOutgoingLinks(interlinks, fromId, documentsById);
    expect(outgoingLinks).toHaveLength(1);
    expect(outgoingLinks[0]?.toDocumentId).toBeDefined();
  });

  it("returns empty arrays for a document with no outbound links", () => {
    const { fromId, interlinks, documentsById } = interlinksFor("Plain prose, no links at all.");
    const { outgoingLinks, unresolvedLinks } = projectOutgoingLinks(interlinks, fromId, documentsById);
    expect(outgoingLinks).toEqual([]);
    expect(unresolvedLinks).toEqual([]);
  });

  it("never emits an outgoing toDocumentId outside the gated inventory (no existence leak)", () => {
    const { fromId, interlinks, documentsById } = interlinksFor("[[b]] and [[ghost]] and [[also-missing]].");
    const { outgoingLinks } = projectOutgoingLinks(interlinks, fromId, documentsById);
    for (const link of outgoingLinks) {
      expect(documentsById.has(link.toDocumentId)).toBe(true);
    }
  });
});

describe("documentMetaFromContent (Properties card projection)", () => {
  it("parses frontmatter into normalized tags/aliases/cssclasses and remaining properties", () => {
    const meta = documentMetaFromContent("---\ntags: [alpha, beta]\naliases: [Al]\ncssclasses: [wide]\nstatus: draft\nowner: avenox\n---\n# Body\n\ntext");
    expect(meta.tags).toEqual(["alpha", "beta"]);
    expect(meta.aliases).toEqual(["Al"]);
    expect(meta.cssclasses).toEqual(["wide"]);
    // Reserved chip keys are excluded from the generic property list; real properties remain.
    expect(meta.properties).toMatchObject({ status: "draft", owner: "avenox" });
    expect(meta.properties).not.toHaveProperty("tags");
    expect(meta.properties).not.toHaveProperty("aliases");
    expect(meta.properties).not.toHaveProperty("cssclasses");
    expect(meta.parseError).toBeUndefined();
  });

  it("returns empty metadata for a document with no frontmatter", () => {
    const meta = documentMetaFromContent("# Just a heading\n\nno frontmatter");
    expect(meta.tags).toEqual([]);
    expect(meta.aliases).toEqual([]);
    expect(meta.cssclasses).toEqual([]);
    expect(meta.properties).toEqual({});
    expect(meta.parseError).toBeUndefined();
  });

  it("uses vault-synced frontmatter metadata when the body has been stripped", () => {
    const meta = documentMetaFromContent(
      "# Just a heading\n\nno frontmatter",
      obsidianFrontmatterMetadata(splitObsidianFrontmatter("---\ntags: [runbook, ops]\naliases: [Ops Note]\nstatus: active\n---\n# Body"))
    );
    expect(meta.tags).toEqual(["runbook", "ops"]);
    expect(meta.aliases).toEqual(["Ops Note"]);
    expect(meta.properties).toMatchObject({ status: "active" });
    expect(meta.properties).not.toHaveProperty("tags");
  });

  it("degrades malformed YAML to a parseError without throwing", () => {
    const meta = documentMetaFromContent("---\nfoo: [1, 2\n---\n# Body");
    expect(meta.tags).toEqual([]);
    expect(meta.properties).toEqual({});
    expect(typeof meta.parseError).toBe("string");
  });
});

describe("buildDocumentExcerpt (link hover-preview)", () => {
  it("strips frontmatter and heading markers, keeping running prose", () => {
    const excerpt = buildDocumentExcerpt("---\ntags: [x]\n---\n# Heading\n\nThe body sentence.");
    expect(excerpt).toContain("The body sentence.");
    expect(excerpt).not.toContain("tags:");
    expect(excerpt).not.toContain("#");
  });

  it("collapses markdown syntax to plain text", () => {
    const excerpt = buildDocumentExcerpt("**bold** and a [link](http://x.test) and a [[Note|label]].");
    expect(excerpt).toContain("bold");
    expect(excerpt).toContain("link");
    expect(excerpt).toContain("label");
    expect(excerpt).not.toContain("**");
    expect(excerpt).not.toContain("http://x.test");
    expect(excerpt).not.toContain("[[");
  });

  it("excludes fenced code from the excerpt", () => {
    const excerpt = buildDocumentExcerpt("Intro line.\n\n```ts\nconst secret = 1;\n```\n\nOutro line.");
    expect(excerpt).toContain("Intro line.");
    expect(excerpt).toContain("Outro line.");
    expect(excerpt).not.toContain("secret");
  });

  it("word-trims to maxChars with an ellipsis", () => {
    const long = `${"word ".repeat(200)}END`;
    const excerpt = buildDocumentExcerpt(long, 50);
    expect(excerpt.length).toBeLessThanOrEqual(51); // 50 + ellipsis
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).not.toContain("wor…"); // word-boundary trim, not mid-word
  });

  it("returns an empty string for an empty / frontmatter-only document", () => {
    expect(buildDocumentExcerpt("")).toBe("");
    expect(buildDocumentExcerpt("---\ntitle: A\n---\n")).toBe("");
  });
});
