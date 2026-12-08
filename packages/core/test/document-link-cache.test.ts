import { describe, expect, it } from "vitest";

import { extractDocumentInterlinks } from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { OBSIDIAN_LINK_PARSER_VERSION, parseObsidianLinks } from "../src/obsidian-links.js";
import { InMemoryHubStore } from "../src/store.js";
import type { DocumentRecord, DocumentRevision, UUID } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

// Persisted-storage contract: old revisions carry this literal key in JSONB forever, so the test
// pins the string itself rather than importing the (deliberately non-exported) internal constant.
const LINK_CACHE_KEY = "obsidianLinkCache";

interface FixtureNote {
  id: UUID;
  revisionId: UUID;
  path: string;
  content: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

// Pure-function fixtures for extractDocumentInterlinks. Each fixture uses unique revision
// ids/content hashes so the module-level parse memo (keyed `${revisionId}:${contentHash}`) can
// never bleed state across tests.
function makeNote(note: FixtureNote): { document: DocumentRecord; revision: DocumentRevision } {
  const now = "2026-06-10T12:00:00.000Z";
  const contentHash = `hash_${note.revisionId}`;
  const document: DocumentRecord = {
    id: note.id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    sourceUri: `serai://documents/test/${note.path}`,
    path: note.path,
    title: note.title ?? note.path,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: note.revisionId,
    currentVersion: 1,
    contentHash,
    createdBy: scope.actorId,
    updatedBy: scope.actorId,
    createdAt: now,
    updatedAt: now
  };
  const revision: DocumentRevision = {
    id: note.revisionId,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    documentId: note.id,
    version: 1,
    operation: "create",
    actorId: scope.actorId,
    sourceUri: document.sourceUri,
    path: note.path,
    title: document.title,
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content: note.content,
    contentHash,
    byteLength: Buffer.byteLength(note.content, "utf8"),
    metadata: note.metadata,
    createdAt: now
  };
  return { document, revision };
}

function interlinksOf(notes: Array<{ document: DocumentRecord; revision: DocumentRevision }>) {
  return extractDocumentInterlinks(
    notes.map((note) => note.document),
    new Map(notes.map((note) => [note.revision.id, note.revision]))
  );
}

describe("upsertDocument link cache", () => {
  it("persists a parser-versioned wikilink cache on every revision", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const content = "# Hub\n\nSee [[Vault Notes|the vault]] and ![[diagram#section]] plus [spec](specs/spec.md).";
    const result = store.upsertDocument({
      ...scope,
      path: "cache/hub.md",
      title: "Hub",
      content
    });
    const cache = result.revision.metadata?.[LINK_CACHE_KEY] as { parserVersion: string; links: unknown };
    expect(cache.parserVersion).toBe(OBSIDIAN_LINK_PARSER_VERSION);
    expect(cache.links).toEqual(parseObsidianLinks(result.revision.content));
  });

  it("re-caches on line patches so the new link is parsed exactly once at write time", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "cache/patched.md",
      title: "Patched",
      content: "First line\nSecond line"
    });
    const patched = store.patchDocumentLines({
      ...scope,
      documentId: created.document.id,
      startLine: 2,
      endLine: 2,
      replacementContent: "Second line links [[cache/hub]]"
    });
    const cache = patched.revision.metadata?.[LINK_CACHE_KEY] as { links: Array<{ target: string }> };
    expect(cache.links.map((link) => link.target)).toEqual(["cache/hub"]);
  });

  it("overwrites a caller-supplied cache key with the real parse (no spoofing)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const fabricated = {
      parserVersion: OBSIDIAN_LINK_PARSER_VERSION,
      links: [
        {
          kind: "wiki",
          raw: "[[Forged]]",
          target: "Forged",
          documentTarget: "Forged",
          embedded: false,
          position: 0
        }
      ]
    };
    const result = store.upsertDocument({
      ...scope,
      path: "cache/honest.md",
      title: "Honest",
      content: "Links only to [[Real Note]].",
      metadata: { [LINK_CACHE_KEY]: fabricated }
    });
    const cache = result.revision.metadata?.[LINK_CACHE_KEY] as { links: Array<{ target: string }> };
    expect(cache.links.map((link) => link.target)).toEqual(["Real Note"]);
  });
});

describe("extractDocumentInterlinks cache consumption", () => {
  it("reads links from a valid cache instead of re-parsing content", () => {
    // The cache deliberately disagrees with the content: if the extractor consulted the content,
    // it would emit a link to "From Content" — seeing "From Cache" proves the cache is the source.
    const target = makeNote({
      id: "doc_lc_target",
      revisionId: "rev_lc_target",
      path: "from-cache.md",
      title: "From Cache",
      content: "No links here."
    });
    const source = makeNote({
      id: "doc_lc_source",
      revisionId: "rev_lc_source",
      path: "source.md",
      content: "Points at [[From Content]].",
      metadata: {
        [LINK_CACHE_KEY]: {
          parserVersion: OBSIDIAN_LINK_PARSER_VERSION,
          links: [
            {
              kind: "wiki",
              raw: "[[From Cache]]",
              target: "From Cache",
              documentTarget: "From Cache",
              embedded: false,
              position: 0
            }
          ]
        }
      }
    });
    const links = interlinksOf([target, source]);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      fromDocumentId: "doc_lc_source",
      toDocumentId: "doc_lc_target",
      resolved: true
    });
  });

  it("falls back to parsing content when the cache parser version is stale", () => {
    const target = makeNote({
      id: "doc_lc_ver_target",
      revisionId: "rev_lc_ver_target",
      path: "real-target.md",
      title: "Real Target",
      content: "No links."
    });
    const source = makeNote({
      id: "doc_lc_ver_source",
      revisionId: "rev_lc_ver_source",
      path: "stale-version.md",
      content: "Points at [[Real Target]].",
      metadata: {
        [LINK_CACHE_KEY]: {
          parserVersion: "obsidian-links-v0",
          links: [
            {
              kind: "wiki",
              raw: "[[Wrong]]",
              target: "Wrong",
              documentTarget: "Wrong",
              embedded: false,
              position: 0
            }
          ]
        }
      }
    });
    const links = interlinksOf([target, source]);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ toDocumentId: "doc_lc_ver_target", resolved: true });
  });

  it.each([
    ["non-array links", { parserVersion: OBSIDIAN_LINK_PARSER_VERSION, links: "corrupt" }],
    ["malformed entry", { parserVersion: OBSIDIAN_LINK_PARSER_VERSION, links: [{ kind: "wiki" }] }],
    ["non-object cache", "corrupt"]
  ])("falls back to parsing content on a malformed cache (%s)", (label, cache) => {
    const target = makeNote({
      id: `doc_lc_mal_target_${label.replaceAll(" ", "_")}`,
      revisionId: `rev_lc_mal_target_${label.replaceAll(" ", "_")}`,
      path: `malformed-target-${label.replaceAll(" ", "-")}.md`,
      title: `Malformed Target ${label}`,
      content: "No links."
    });
    const source = makeNote({
      id: `doc_lc_mal_source_${label.replaceAll(" ", "_")}`,
      revisionId: `rev_lc_mal_source_${label.replaceAll(" ", "_")}`,
      path: `malformed-source-${label.replaceAll(" ", "-")}.md`,
      content: `Points at [[Malformed Target ${label}]].`,
      metadata: { [LINK_CACHE_KEY]: cache }
    });
    const links = interlinksOf([target, source]);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ toDocumentId: target.document.id, resolved: true });
  });

  it("matches a legacy (cache-free) corpus link-for-link", () => {
    const corpus = [
      makeNote({
        id: "doc_lc_par_a",
        revisionId: "rev_lc_par_a",
        path: "notes/alpha.md",
        title: "Alpha",
        content: "Wiki [[Beta]] embed ![[gamma#top]] markdown [g](notes/gamma.md) alias [[B-side|label]]."
      }),
      makeNote({
        id: "doc_lc_par_b",
        revisionId: "rev_lc_par_b",
        path: "notes/beta.md",
        title: "Beta",
        metadata: { aliases: ["B-side"] },
        content: "Back to [[Alpha]] and a dangling [[Nowhere]]."
      }),
      makeNote({
        id: "doc_lc_par_c",
        revisionId: "rev_lc_par_c",
        path: "notes/gamma.md",
        title: "Gamma",
        content: "No outbound links."
      })
    ];
    const cached = corpus.map((note) => ({
      document: note.document,
      revision: {
        ...note.revision,
        // Distinct revision identity so the memo cannot serve the legacy twin's parse.
        id: `${note.revision.id}_cached`,
        metadata: {
          ...(note.revision.metadata ?? {}),
          [LINK_CACHE_KEY]: {
            parserVersion: OBSIDIAN_LINK_PARSER_VERSION,
            links: parseObsidianLinks(note.revision.content)
          }
        }
      } as DocumentRevision
    })).map((note) => ({
      document: { ...note.document, currentRevisionId: note.revision.id },
      revision: note.revision
    }));
    expect(interlinksOf(cached)).toEqual(interlinksOf(corpus));
  });
});

describe("link resolution liveness with caching", () => {
  it("resolves a previously dangling link when its target is created later", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const source = store.upsertDocument({
      ...scope,
      path: "live/source.md",
      title: "Live Source",
      content: "Waiting for [[Late Arrival]]."
    });

    const before = store.listDocuments({ ...scope, surface: "cli" });
    const danglingLink = before.interlinks.find((link) => link.fromDocumentId === source.document.id);
    expect(danglingLink).toMatchObject({ resolved: false, toDocumentId: undefined });

    const target = store.upsertDocument({
      ...scope,
      path: "live/late-arrival.md",
      title: "Late Arrival",
      content: "Here now."
    });

    // The source revision is untouched (memo hit), yet resolution reflects the new corpus —
    // proof the cache stores the raw parse, never a frozen resolution.
    const after = store.listDocuments({ ...scope, surface: "cli" });
    const resolvedLink = after.interlinks.find((link) => link.fromDocumentId === source.document.id);
    expect(resolvedLink).toMatchObject({ resolved: true, toDocumentId: target.document.id });

    const backlinks = store.getDocumentBacklinks({ ...scope, surface: "cli", documentId: target.document.id });
    expect(backlinks.backlinks.map((link) => link.fromDocumentId)).toEqual([source.document.id]);
  });

  it("keeps the document graph identical across repeated builds (memo path)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const a = store.upsertDocument({ ...scope, path: "graph/a.md", title: "Graph A", content: "Edge to [[Graph B]]." });
    const b = store.upsertDocument({ ...scope, path: "graph/b.md", title: "Graph B", content: "Edge back to [[Graph A]]." });

    const first = store.buildDocumentGraph({ ...scope, surface: "cli" });
    const second = store.buildDocumentGraph({ ...scope, surface: "cli" });
    const edgeKey = (edge: { source: string; target: string }) => `${edge.source}->${edge.target}`;
    expect(second.edges.map(edgeKey).sort()).toEqual(first.edges.map(edgeKey).sort());
    expect(first.edges.map(edgeKey).sort()).toEqual(
      [
        `${a.document.id}->${b.document.id}`,
        `${b.document.id}->${a.document.id}`
      ].sort()
    );
  });
});
