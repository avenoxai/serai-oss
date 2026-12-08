import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/dao/documents", () => ({
  getDocumentDetail: vi.fn(),
  getDocumentGraph: vi.fn(),
  getDocumentLocalGraph: vi.fn(),
  getDocumentPreview: vi.fn(),
  searchDocumentsForViewer: vi.fn()
}));

import {
  getDocumentDetail,
  getDocumentGraph,
  getDocumentLocalGraph,
  getDocumentPreview,
  searchDocumentsForViewer,
  type DocumentDetail,
  type DocumentGraphView,
  type DocumentLocalGraphView,
  type DocumentPreview
} from "../lib/dao/documents";
import { GET as getContent } from "../app/api/documents/content/route";
import { GET as getGraph } from "../app/api/documents/graph/route";
import { GET as getPreview } from "../app/api/documents/preview/route";
import { GET as getSearch } from "../app/api/documents/search/route";

const cookieScope = "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie";
const now = "2026-06-20T00:00:00.000Z";

const documentDetail = {
  source: "demo",
  document: {
    workspaceId: "ws_cookie",
    scope: "project",
    projectId: "proj_cookie",
    id: "doc_1",
    sourceUri: "serai://documents/doc_1",
    path: "notes/doc.md",
    title: "Doc",
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: "rev_1",
    currentVersion: 1,
    contentHash: "hash",
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: now,
    updatedAt: now
  },
  revision: {
    workspaceId: "ws_cookie",
    scope: "project",
    projectId: "proj_cookie",
    id: "rev_1",
    documentId: "doc_1",
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: "serai://documents/doc_1",
    path: "notes/doc.md",
    title: "Doc",
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content: "# Doc",
    contentHash: "hash",
    byteLength: 5,
    createdAt: now
  },
  content: "# Doc",
  backlinks: [],
  outgoingLinks: [],
  unresolvedLinks: [],
  meta: {
    properties: {},
    tags: [],
    aliases: [],
    cssclasses: []
  }
} satisfies DocumentDetail;

const graph = {
  source: "demo",
  nodes: [],
  edges: [],
  truncated: false
} satisfies DocumentGraphView;

const localGraph = {
  source: "demo",
  nodes: [],
  edges: [],
  truncated: false,
  depth: 1
} satisfies DocumentLocalGraphView;

const preview = {
  source: "demo",
  title: "Doc",
  path: "notes/doc.md",
  excerpt: "body"
} satisfies DocumentPreview;

const searchResults = {
  source: "demo",
  hits: []
} satisfies Awaited<ReturnType<typeof searchDocumentsForViewer>>;

function getReq(path: string, qs: string, cookie = cookieScope): NextRequest {
  return new Request(`http://localhost/api/documents/${path}?${qs}`, {
    headers: { cookie }
  }) as NextRequest;
}

describe("/api/documents read route scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDocumentDetail).mockResolvedValue(documentDetail);
    vi.mocked(getDocumentGraph).mockResolvedValue(graph);
    vi.mocked(getDocumentLocalGraph).mockResolvedValue(localGraph);
    vi.mocked(getDocumentPreview).mockResolvedValue(preview);
    vi.mocked(searchDocumentsForViewer).mockResolvedValue(searchResults);
  });

  it("passes cookie workspace/project scope to content reads when query scope is omitted", async () => {
    await getContent(getReq("content", "documentId=doc_1"));

    expect(getDocumentDetail).toHaveBeenCalledWith({
      documentId: "doc_1",
      workspaceId: "ws_cookie",
      projectId: "proj_cookie",
      revisionId: undefined
    });
  });

  it("passes cookie workspace/project scope to preview reads when query scope is omitted", async () => {
    await getPreview(getReq("preview", "path=notes%2Fdoc.md"));

    expect(getDocumentPreview).toHaveBeenCalledWith({
      path: "notes/doc.md",
      documentId: undefined,
      workspaceId: "ws_cookie",
      projectId: "proj_cookie"
    });
  });

  it("passes cookie workspace/project scope to search reads when query scope is omitted", async () => {
    await getSearch(getReq("search", "q=alpha"));

    expect(searchDocumentsForViewer).toHaveBeenCalledWith({
      query: "alpha",
      workspaceId: "ws_cookie",
      projectId: "proj_cookie",
      maxItems: 20
    });
  });

  it("passes cookie workspace/project scope to full graph reads when query scope is omitted", async () => {
    await getGraph(getReq("graph", "focusDocumentId=doc_1"));

    expect(getDocumentGraph).toHaveBeenCalledWith({
      workspaceId: "ws_cookie",
      projectId: "proj_cookie",
      focusDocumentId: "doc_1"
    });
  });

  it("passes cookie workspace/project scope to local graph reads when query scope is omitted", async () => {
    await getGraph(getReq("graph", "local=1&focusDocumentId=doc_1&depth=2"));

    expect(getDocumentLocalGraph).toHaveBeenCalledWith({
      workspaceId: "ws_cookie",
      projectId: "proj_cookie",
      focusDocumentId: "doc_1",
      depth: 2
    });
  });
});
