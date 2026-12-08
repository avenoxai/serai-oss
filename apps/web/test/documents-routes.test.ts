import { expectedPublicFailure } from "./helpers/public-failure";
// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntimeStore, demoDataset, type ContextSource } from "@serai/core";
import { POST } from "../app/api/documents/route";
import { GET as getContent } from "../app/api/documents/content/route";
import { GET as getSearch } from "../app/api/documents/search/route";
import { GET as getGraph } from "../app/api/documents/graph/route";
import { GET as getPreview } from "../app/api/documents/preview/route";
import * as documentsDao from "../lib/dao/documents";
import { getDocumentTags, getDocumentsDashboard } from "../lib/dao/documents";
import { WebAuthError } from "../lib/actor-auth";
import * as dbModule from "../lib/db";
import { resetDbClientForTesting, type DbClient } from "../lib/db";

// Demo + a persistent JSONL store: getDbClient stays in demo mode (no NEXT_PUBLIC_SUPABASE_URL), so
// authorizeWebViewer attributes to the public demo seat (agent_codex, write-capable). SERAI_STORE_PATH
// makes createRuntimeStore pick JsonlHubStore, so writes persist across route calls in-process.
const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function postReq(body: unknown): NextRequest {
  return new Request("http://localhost/api/documents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function postReqWithHeaders(body: unknown, headers: HeadersInit): NextRequest {
  return new Request("http://localhost/api/documents", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function rawPostReq(body: string, headers: HeadersInit = {}): NextRequest {
  return new Request("http://localhost/api/documents", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body
  }) as NextRequest;
}

function getReq(path: string, qs: string): NextRequest {
  return new Request(`http://localhost/api/documents/${path}?${qs}`) as NextRequest;
}

async function seedObsidianManagedDocument(): Promise<{ documentId: string; revisionId: string; sourceId: string }> {
  const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
  const source: ContextSource = {
    id: "ctx_obsidian_route_test",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    type: "obsidian-vault",
    name: "Route Test Vault",
    rootUri: "obsidian://ctx_obsidian_route_test",
    alias: "route-test-vault",
    includeGlobs: ["**/*.md"],
    excludeGlobs: ["**/.git/**", "**/.obsidian*/**", "**/node_modules/**", "**/private/**"],
    indexStrategy: "manual",
    enabled: true,
    metadata: {
      vaultSync: {
        schemaVersion: 1,
        manifestHash: "seed",
        manifest: {}
      }
    }
  };
  store.appendContextSource(source);
  const created = store.upsertDocument({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    contextSourceId: source.id,
    sourceUri: `${source.rootUri}/Vault/Managed.md`,
    path: "Vault/Managed.md",
    title: "Managed",
    content: "# Managed\n\nsynced body"
  });
  const flush = (store as { flush?: () => Promise<void> }).flush;
  if (flush) await flush.call(store);
  return { documentId: created.document.id, revisionId: created.revision.id, sourceId: source.id };
}

describe("/api/documents routes", () => {
  const original: Record<string, string | undefined> = {};
  let tempDir = "";

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "serai-doc-routes-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    resetDbClientForTesting();
  });

  it("creates, reads, updates (preserving path), conflicts on a stale parent, and 404s without leaking", async () => {
    const created = await POST(postReq({ path: "notes/route-doc.md", title: "Route Doc", content: "# Route Doc\n\nalpha body" }));
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { created: boolean; document: { id: string }; revision: { id: string } };
    expect(createdBody.created).toBe(true);
    const id = createdBody.document.id;
    const firstRevision = createdBody.revision.id;

    const read = await getContent(getReq("content", `documentId=${id}`));
    expect(read.status).toBe(200);
    expect(read.headers.get("Server-Timing")).toContain("documents_content;dur=");
    const readBody = (await read.json()) as { content: string; document: { path: string } };
    expect(readBody.content).toContain("alpha body");
    expect(readBody.document.path).toBe("notes/route-doc.md");

    // Update sending ONLY content (no path/title) must preserve the canonical path + title.
    const updated = await POST(postReq({ documentId: id, parentRevisionId: firstRevision, content: "# Route Doc\n\nbeta body" }));
    expect(updated.status).toBe(200);
    const updatedBody = (await updated.json()) as { created: boolean; document: { path: string; title: string } };
    expect(updatedBody.created).toBe(false);
    expect(updatedBody.document.path).toBe("notes/route-doc.md");
    expect(updatedBody.document.title).toBe("Route Doc");

    // Re-using the now-stale firstRevision as parent → optimistic-concurrency conflict.
    const conflict = await POST(postReq({ documentId: id, parentRevisionId: firstRevision, content: "# Route Doc\n\nstale" }));
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).conflict).toBe(true);

    // A document the viewer can't see / that doesn't exist returns a STATIC 404 (no existence leak).
    const missing = await getContent(getReq("content", "documentId=doc_missing"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Server-Timing")).toContain("documents_content;dur=");
    expect((await missing.json()).error).toBe("Document not found.");
  });

  it("creates documents in the active request-scope project when the body omits scope", async () => {
    const created = await POST(
      postReqWithHeaders(
        { path: "notes/scoped-route-doc.md", title: "Scoped Route Doc", content: "# Scoped\n\nbody" },
        { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos" }
      )
    );

    expect(created.status).toBe(201);
    const body = (await created.json()) as { document: { workspaceId: string; projectId?: string } };
    expect(body.document.workspaceId).toBe("ws_demo");
    expect(body.document.projectId).toBe("proj_avenoxos");
  });

  it("rejects malformed save bodies with 400", async () => {
    expect((await POST(postReq({ path: "x.md" }))).status).toBe(400); // missing content
    expect((await POST(postReq({ content: "hi" }))).status).toBe(400); // missing path AND documentId
    const malformed = await POST(rawPostReq("{"));
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toEqual({ error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") });
  });

  it("answers a null save body with the content validation 400, like an empty object", async () => {
    const empty = await POST(postReq({}));
    expect(empty.status).toBe(400);
    await expect(empty.json()).resolves.toEqual({ error: "content is required." });
    for (const raw of ["null", "[]", '"x"', "7"]) {
      const response = await POST(rawPostReq(raw));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "content is required." });
    }
  });

  it("rejects oversized save bodies before parsing JSON", async () => {
    const body = JSON.stringify({ path: "notes/huge.md", content: "x".repeat(1024 * 1024 + 1) });
    const response = await POST(rawPostReq(body, { "content-length": String(body.length) }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("rejects normal web edits to Obsidian vault-managed documents", async () => {
    const seeded = await seedObsidianManagedDocument();

    const dashboard = await getDocumentsDashboard();
    const summary = dashboard.documents.find((document) => document.id === seeded.documentId);
    expect(summary?.sourceManaged).toEqual({ type: "obsidian-vault", contextSourceId: seeded.sourceId });

    const blocked = await POST(postReq({
      documentId: seeded.documentId,
      parentRevisionId: seeded.revisionId,
      content: "# Managed\n\nbrowser rewrite"
    }));
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toMatch(/Obsidian vault sync/);

    const read = await getContent(getReq("content", `documentId=${seeded.documentId}`));
    expect(read.status).toBe(200);
    expect(((await read.json()) as { content: string }).content).toContain("synced body");
  });

  it("search returns 200 with an array of hits", async () => {
    const res = await getSearch(getReq("search", "q=alpha"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Server-Timing")).toContain("documents_search;dur=");
    expect(Array.isArray((await res.json()).hits)).toBe(true);
  });

  it("search route clamps caller-provided maxItems", async () => {
    const source = readFileSync(new URL("../app/api/documents/search/route.ts", import.meta.url), "utf8");
    expect(source).toContain("boundedIntegerParam");
    expect(source).toContain("defaultValue: 20");
    expect(source).toContain("max: 50");
  });

  it("graph returns 200 with gated nodes/edges (positions finite) and echoes focusId only for a visible doc", async () => {
    const target = await POST(postReq({ path: "notes/g-target.md", title: "G Target", content: "# G Target\n\nbody" }));
    const targetId = ((await target.json()) as { document: { id: string } }).document.id;
    await POST(postReq({ path: "notes/g-ref.md", title: "G Ref", content: "# G Ref\n\nSee [[g-target]]." }));

    const res = await getGraph(getReq("graph", `focusDocumentId=${targetId}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Server-Timing")).toContain("documents_graph;dur=");
    const body = (await res.json()) as {
      nodes: Array<{ id: string; x: number; y: number }>;
      edges: Array<{ source: string; target: string }>;
      truncated: boolean;
      focusId?: string;
    };
    expect(body.nodes.some((node) => node.id === targetId)).toBe(true);
    expect(body.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
    expect(body.edges.some((edge) => edge.target === targetId)).toBe(true);
    expect(body.focusId).toBe(targetId);

    // A bogus focus id is never echoed back — existence is not confirmed.
    const bogus = await getGraph(getReq("graph", "focusDocumentId=doc_nope"));
    expect(((await bogus.json()) as { focusId?: string }).focusId).toBeUndefined();
  });

  it("local graph returns the focus neighborhood (depth-bounded) and echoes focusId only for a visible doc", async () => {
    const hub = await POST(postReq({ path: "notes/lg-hub.md", title: "LG Hub", content: "# LG Hub\n\nSee [[lg-leaf]]." }));
    const hubId = ((await hub.json()) as { document: { id: string } }).document.id;
    await POST(postReq({ path: "notes/lg-leaf.md", title: "LG Leaf", content: "# LG Leaf\n\nThe leaf." }));
    // An unconnected island must NOT appear in the hub's depth-1 neighborhood.
    await POST(postReq({ path: "notes/lg-island.md", title: "LG Island", content: "# LG Island\n\nAlone." }));

    const res = await getGraph(getReq("graph", `local=1&focusDocumentId=${hubId}&depth=1`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Server-Timing")).toContain("documents_graph;dur=");
    const body = (await res.json()) as {
      nodes: Array<{ id: string; title: string; x: number; y: number }>;
      edges: Array<{ source: string; target: string }>;
      focusId?: string;
      depth: number;
    };
    expect(body.depth).toBe(1);
    expect(body.focusId).toBe(hubId);
    expect(body.nodes.some((node) => node.id === hubId)).toBe(true);
    expect(body.nodes.some((node) => node.title === "LG Leaf")).toBe(true);
    // The disconnected island is outside the neighborhood.
    expect(body.nodes.some((node) => node.title === "LG Island")).toBe(false);
    expect(body.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);

    // A bogus focus → empty graph, focusId withheld (no existence leak).
    const bogus = await getGraph(getReq("graph", "local=1&focusDocumentId=doc_nope&depth=2"));
    const bogusBody = (await bogus.json()) as { nodes: unknown[]; edges: unknown[]; focusId?: string };
    expect(bogusBody.nodes).toEqual([]);
    expect(bogusBody.edges).toEqual([]);
    expect(bogusBody.focusId).toBeUndefined();
  });

  it("preview returns a gated excerpt for a readable doc and a STATIC 404 for missing/forbidden (no leak)", async () => {
    await POST(postReq({ path: "notes/pv-doc.md", title: "PV Doc", content: "---\ntags: [x]\n---\n# PV Doc\n\nThe **preview** body with a [[pv-other]] link." }));

    const ok = await getPreview(getReq("preview", "path=notes/pv-doc.md"));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { title: string; path: string; excerpt: string };
    expect(body.title).toBe("PV Doc");
    expect(body.path).toBe("notes/pv-doc.md");
    // Plain-text excerpt: frontmatter stripped, markdown collapsed (no ** or [[ ]] syntax).
    expect(body.excerpt).toContain("preview body");
    expect(body.excerpt).not.toContain("tags:");
    expect(body.excerpt).not.toContain("**");
    expect(body.excerpt).not.toContain("[[");

    // A missing path → the SAME static 404 the content route uses (indistinguishable from forbidden).
    const missing = await getPreview(getReq("preview", "path=notes/does-not-exist.md"));
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe("Document not found.");

    // No path/documentId → 400.
    const bad = await getPreview(getReq("preview", ""));
    expect(bad.status).toBe(400);
  });

  it("applies a structured frontmatterEdit server-side, preserving the body + other keys", async () => {
    const created = await POST(postReq({ path: "notes/fm.md", title: "FM", content: "---\ntags: [a]\nstatus: draft\n---\n# FM\n\nthe body" }));
    const createdBody = (await created.json()) as { document: { id: string }; revision: { id: string } };
    const id = createdBody.document.id;

    // Add a tag + a new property via the structured edit (no wholesale content replacement).
    const edited = await POST(postReq({ documentId: id, parentRevisionId: createdBody.revision.id, frontmatterEdit: { set: { tags: ["a", "b"], owner: "avenox" }, remove: ["status"] } }));
    expect(edited.status).toBe(200);

    const read = await getContent(getReq("content", `documentId=${id}`));
    const detail = (await read.json()) as { content: string; meta: { tags: string[]; properties: Record<string, unknown> } };
    expect(detail.meta.tags.sort()).toEqual(["a", "b"]);
    expect(detail.meta.properties).toMatchObject({ owner: "avenox" });
    expect(detail.meta.properties).not.toHaveProperty("status");
    // The body is untouched by a frontmatter-only edit.
    expect(detail.content).toContain("the body");
  });

  it("rejects a frontmatterEdit with no documentId", async () => {
    const res = await POST(postReq({ frontmatterEdit: { set: { tags: ["x"] } } }));
    expect(res.status).toBe(400);
  });

  it("getContent surfaces backlinks end-to-end at the web layer (the DAO's untested echo)", async () => {
    // B is the target; A links to it via a [[basename]] wikilink that core resolves by name.
    const target = await POST(postReq({ path: "notes/bl-target.md", title: "BL Target", content: "# BL Target\n\nthe target note" }));
    const targetId = ((await target.json()) as { document: { id: string } }).document.id;
    const ref = await POST(postReq({ path: "notes/bl-ref.md", title: "BL Ref", content: "# BL Ref\n\nSee [[bl-target]] for context." }));
    const refId = ((await ref.json()) as { document: { id: string } }).document.id;

    const read = await getContent(getReq("content", `documentId=${targetId}`));
    expect(read.status).toBe(200);
    const body = (await read.json()) as { backlinks: Array<{ fromDocumentId: string; fromPath: string; fromTitle: string }> };
    // The reader pane's Backlinks card is fed exactly this projection — assert it resolves A as inbound.
    expect(body.backlinks.some((backlink) => backlink.fromDocumentId === refId)).toBe(true);
    const inbound = body.backlinks.find((backlink) => backlink.fromDocumentId === refId);
    expect(inbound?.fromPath).toBe("notes/bl-ref.md");
    expect(inbound?.fromTitle).toBe("BL Ref");
  });

  it("the tag: facet narrows search to exactly-tagged notes (not a body mention)", async () => {
    await POST(postReq({ path: "notes/tag-a.md", title: "Tag A", content: "---\ntags: [runbook]\n---\n# Tag A\n\nincident response steps" }));
    await POST(postReq({ path: "notes/tag-b.md", title: "Tag B", content: "# Tag B\n\nthis mentions a runbook only in prose" }));

    const res = await getSearch(getReq("search", `q=${encodeURIComponent('tag:"runbook"')}`));
    expect(res.status).toBe(200);
    const hits = ((await res.json()) as { hits: Array<{ path: string }> }).hits;
    expect(hits.some((hit) => hit.path === "notes/tag-a.md")).toBe(true);
    expect(hits.some((hit) => hit.path === "notes/tag-b.md")).toBe(false);
  });

  it("getDocumentTags aggregates frontmatter tags across visible docs with counts", async () => {
    await POST(postReq({ path: "notes/t1.md", title: "T1", content: "---\ntags: [runbook, ops]\n---\n# T1\n\nbody" }));
    await POST(postReq({ path: "notes/t2.md", title: "T2", content: "---\ntags: [runbook]\n---\n# T2\n\nbody" }));

    const { tags } = await getDocumentTags();
    const byTag = Object.fromEntries(tags.map((entry) => [entry.tag, entry.count]));
    expect(byTag.runbook).toBe(2);
    expect(byTag.ops).toBe(1);
    // Sorted by count desc, then tag — the most-used tag leads.
    expect(tags[0]?.tag).toBe("runbook");
  });

  it("the DAO surfaces a freshly authored document (non-vacuous read over a real corpus)", async () => {
    const created = await POST(postReq({ path: "notes/dao-visible.md", title: "DAO Visible", content: "# DAO Visible\n\ngamma" }));
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { document: { id: string } }).document.id;

    const dashboard = await getDocumentsDashboard();
    expect(dashboard.documents.some((document) => document.id === id)).toBe(true);
    expect(dashboard.provenance[id]).toBeTruthy();
    expect(dashboard.provenance[id]?.authoringActorId).toBe("agent_codex");
  });
});

// Authorization comes before body-shape validation. A caller who is not signed in, is outside the
// private beta, or holds no write seat in the named scope learns nothing about which body shapes
// the save accepts: the wall answers first, and the shape 400s are reserved for callers it admits.
describe("POST /api/documents authorizes before it validates the body", () => {
  const AUTH_ENV_KEYS = [...ENV_KEYS, "SERAI_ACCESS_MODE", "SERAI_ACCESS_ALLOWLIST"];
  const original: Record<string, string | undefined> = {};
  let tempDir = "";

  beforeEach(() => {
    for (const key of AUTH_ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = mkdtempSync(join(tmpdir(), "serai-doc-routes-authz-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of AUTH_ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    resetDbClientForTesting();
  });

  function liveSession(user: { id: string; email: string } | null) {
    const from = vi.fn(() => {
      throw new Error("no table may be read before the session wall admits the caller");
    });
    const rpc = vi.fn(() => {
      throw new Error("no rpc may run before the session wall admits the caller");
    });
    const getDbClient = vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: user ? { ...user, user_metadata: {} } : null }, error: null }) },
        from,
        rpc
      }
    } as unknown as DbClient);
    return { from, rpc, getDbClient };
  }

  const oversized = JSON.stringify({ path: "notes/huge.md", content: "x".repeat(1024 * 1024 + 1) });
  const malformedBodies: Array<[string, string]> = [
    ["an empty object (no content)", "{}"],
    ["a null body", "null"],
    ["an array body", "[]"],
    ["invalid JSON", "{"],
    ["a body with no content", JSON.stringify({ path: "x.md" })],
    ["a new document with no path", JSON.stringify({ content: "hi" })],
    ["a non-string workspace scope", JSON.stringify({ workspaceId: 7, path: "x.md", content: "hi" })],
    ["a non-string project scope", JSON.stringify({ projectId: ["proj_serai"], path: "x.md", content: "hi" })],
    ["a frontmatter edit with no documentId", JSON.stringify({ frontmatterEdit: { set: { tags: ["a"] } } })],
    ["an oversized body", oversized]
  ];

  it.each(malformedBodies)("answers an anonymous request carrying %s with 401, not a body-shape error", async (_label, raw) => {
    const { from, rpc } = liveSession(null);

    const response = await POST(rawPostReq(raw, raw === oversized ? { "content-length": String(raw.length) } : {}));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 401,
      body: { error: "Authentication required." }
    });
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(malformedBodies)("answers a signed-in caller outside the private beta carrying %s with 403", async (_label, raw) => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    const { from, rpc } = liveSession({ id: "user_stranger", email: "stranger@example.invalid" });

    const response = await POST(rawPostReq(raw, raw === oversized ? { "content-length": String(raw.length) } : {}));

    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/private beta/i);
    expect(body.error).not.toMatch(/content is required|requires a path|documentId|scope must be/i);
    expect(from).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  // The scope wall (membership + a write-capable role) also precedes the body-shape checks. It
  // needs the scope the body names, so a wrong-typed or disagreeing scope is the one thing an
  // admitted session can still be told first.
  it.each([
    ["an empty object (no content)", {}],
    ["a body with no content", { path: "x.md" }],
    ["a new document with no path", { content: "hi" }],
    ["a frontmatter edit with no documentId", { frontmatterEdit: { set: { tags: ["a"] } } }]
  ])("answers a caller with no write seat in scope carrying %s with 403, not the shape 400", async (_label, body) => {
    const wall = vi
      .spyOn(documentsDao, "authorizeDocumentWrite")
      .mockRejectedValue(new WebAuthError(403, "You do not have access to this workspace."));

    const response = await POST(postReqWithHeaders(body, { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai" }));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 403,
      body: { error: "You do not have access to this workspace." }
    });
    expect(wall).toHaveBeenCalledTimes(1);
    expect(wall).toHaveBeenCalledWith({ workspaceId: "ws_demo", projectId: "proj_serai" });
  });

  it.each([
    [{ workspaceId: 7, path: "x.md", content: "hi" }, 400, "Workspace scope must be a string."],
    [{ projectId: { id: 1 }, path: "x.md", content: "hi" }, 400, "Project scope must be a string."],
    [{ workspaceId: "ws_other", path: "x.md", content: "hi" }, 409, "Workspace scope mismatch."]
  ] as const)("refuses the unusable scope %j before the scope wall, which has no scope to check", async (body, status, error) => {
    const wall = vi.spyOn(documentsDao, "authorizeDocumentWrite");

    const response = await POST(postReqWithHeaders(body, { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai" }));

    expect({ status: response.status, body: await response.json() }).toEqual({ status, body: { error } });
    expect(wall).not.toHaveBeenCalled();
  });

  it("runs the scope wall once, with the resolved scope, on a well-formed save and still saves", async () => {
    const wall = vi.spyOn(documentsDao, "authorizeDocumentWrite");

    const response = await POST(
      postReqWithHeaders(
        { path: "notes/authz-first.md", content: "# Authz first" },
        { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos" }
      )
    );

    expect(response.status).toBe(201);
    expect(wall).toHaveBeenCalledTimes(1);
    expect(wall).toHaveBeenCalledWith({ workspaceId: "ws_demo", projectId: "proj_avenoxos" });
  });

  it("the scope wall admits the demo seat and resolves nothing", async () => {
    await expect(documentsDao.authorizeDocumentWrite({ workspaceId: "ws_demo", projectId: "proj_serai" })).resolves.toBeUndefined();
  });

  it("orders the walls ahead of the body in the route source", () => {
    const src = readFileSync(new URL("../app/api/documents/route.ts", import.meta.url), "utf8");
    const session = src.indexOf("authorizeWebSession(");
    const bodyRead = src.indexOf("readBoundedJsonBody(request");
    const scopeWall = src.indexOf("authorizeDocumentWrite(");
    const contentCheck = src.indexOf('"content is required."');
    const frontmatterCheck = src.indexOf('"A frontmatter edit requires a documentId."');
    expect(session).toBeGreaterThan(-1);
    expect(session).toBeLessThan(bodyRead);
    expect(bodyRead).toBeLessThan(scopeWall);
    expect(scopeWall).toBeLessThan(frontmatterCheck);
    expect(scopeWall).toBeLessThan(contentCheck);
  });
});
