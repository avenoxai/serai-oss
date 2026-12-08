import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context";
import { fetchDashboard, type DashboardParams } from "../../lib/query/api-client";
import { hubKeys, type DashboardDomain, type HubScopeKey } from "../../lib/query/keys";
import type { DashboardEnvelope } from "../../lib/query/types";
import type { DocumentsDashboard, DocumentGraphView } from "../../lib/dao/documents";
import type { ContextDashboard } from "../../lib/dao/control-plane-overview";
import type { MemoryDashboard } from "../../lib/dao/memory-page";
import type { GraphSnapshot } from "../../lib/dao/graph";

const { navigationState, documentsBrowserMock, documentsGraphMock, graphClientMock } = vi.hoisted(() => ({
  navigationState: {
    search: "",
    push: vi.fn()
  },
  documentsBrowserMock: vi.fn(() => createElement("div", { "data-testid": "documents-browser" }, "documents browser")),
  documentsGraphMock: vi.fn(() => createElement("div", { "data-testid": "documents-graph" }, "documents graph")),
  graphClientMock: vi.fn(() => createElement("div", { "data-testid": "logic-graph" }, "logic graph"))
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigationState.search),
  useRouter: () => ({ push: navigationState.push })
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: unknown; alt?: string }) =>
    createElement("img", { src: String(src), alt: alt ?? "" })
}));
vi.mock("../../app/app/documents/documents-browser", () => ({ DocumentsBrowser: documentsBrowserMock }));
vi.mock("../../app/app/documents/graph/documents-graph-client", () => ({ DocumentsGraphClient: documentsGraphMock }));
vi.mock("../../app/app/graph/graph-client", () => ({ GraphClient: graphClientMock }));

import { DocumentsPageClient } from "../../app/app/documents/page-client";
import { DocumentsGraphPageClient } from "../../app/app/documents/graph/page-client";
import { DocumentTagsPageClient } from "../../app/app/documents/tags/page-client";
import { KnowledgePageClient } from "../../app/app/knowledge/page-client";
import { MemoryPageClient } from "../../app/app/memory/page-client";
import { GraphPageClient } from "../../app/app/graph/page-client";

const scope = { workspaceId: "ws-1", projectId: "proj-1" };

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 15_000, gcTime: 300_000, refetchOnMount: false },
      mutations: { retry: false }
    }
  });
}

function envelope<T>(data: T): DashboardEnvelope<T> {
  return {
    data,
    meta: { generatedAt: "2026-06-12T12:00:00.000Z", workspaceId: scope.workspaceId, projectId: scope.projectId }
  };
}

function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

async function seedDashboard<T>(
  client: QueryClient,
  domain: DashboardDomain,
  data: T,
  params?: DashboardParams,
  requestScope: HubScopeKey = scope
) {
  const fetchMock = mockFetch(envelope(data));
  await client.fetchQuery({
    queryKey: params ? hubKeys.dashboardWith(requestScope, domain, params as Record<string, string | number | null>) : hubKeys.dashboard(requestScope, domain),
    queryFn: () => fetchDashboard<T>(domain, requestScope, params)
  });
  return fetchMock;
}

async function dashboardError(domain: DashboardDomain, body: unknown, status: number, requestScope: HubScopeKey = scope) {
  const fetchMock = mockFetch(body, status);
  const error = await fetchDashboard(domain, requestScope).catch((caught: unknown) => caught);
  return { fetchMock, error };
}

function renderWithScope(ui: ReactElement, client: QueryClient, requestScope: HubScopeKey = scope): string {
  return renderToString(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        HubScopeProvider,
        {
          defaultWorkspaceId: requestScope.workspaceId || null,
          defaultProjectId: requestScope.projectId ?? null,
          workspaceIds: requestScope.workspaceId ? [requestScope.workspaceId] : [],
          children: ui
        }
      )
    )
  );
}

const documentsDashboard = {
  source: "supabase",
  workspaceId: scope.workspaceId,
  projectId: scope.projectId,
  viewerCanWrite: true,
  documents: [
    {
      id: "doc-alpha",
      path: "notes/alpha.md",
      title: "Alpha",
      kind: "markdown",
      updatedAt: "2026-06-12T10:00:00.000Z"
    }
  ],
  tree: [],
  provenance: {},
  gardener: {
    summary: {
      total: 1,
      byState: { active: 1, stale: 0, "needs-reindex": 0, canonical: 0, compiled: 0, archived: 0 },
      stale: 0,
      needsReindex: 0,
      unresolvedLinks: 0,
      coveredByCompiled: 0
    },
    recommendations: []
  }
} as unknown as DocumentsDashboard;

describe("knowledge-side dashboard pages", () => {
  beforeEach(() => {
    navigationState.search = "";
    navigationState.push.mockReset();
    documentsBrowserMock.mockClear();
    documentsGraphMock.mockClear();
    graphClientMock.mockClear();
    vi.unstubAllGlobals();
  });

  it("renders Documents from /api/dashboards/documents and keeps URL filters as state", async () => {
    const client = queryClient();
    navigationState.search = "path=notes%2Falpha.md&tag=runbook&status=active";
    const fetchMock = await seedDashboard(client, "documents", documentsDashboard, { status: "active" });

    const html = renderWithScope(createElement(DocumentsPageClient), client);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls.at(0)?.[0])).toContain("/api/dashboards/documents?workspaceId=ws-1&projectId=proj-1&status=active");
    expect(html).toContain("Graph view");
    expect(html).toContain("/documents/graph?focusDocumentId=doc-alpha");
    expect(documentsBrowserMock).toHaveBeenCalledWith(
      expect.objectContaining({
        dashboard: documentsDashboard,
        initialSelectedId: "doc-alpha",
        initialPath: "notes/alpha.md",
        initialTag: "runbook"
      }),
      undefined
    );
  });

  it("does not fetch dashboards when scope is empty", () => {
    const client = queryClient();
    const fetchMock = mockFetch(envelope(documentsDashboard));

    const html = renderWithScope(createElement(DocumentsPageClient), client, { workspaceId: "", projectId: null });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(html).toContain("Revision-tracked docs");
    expect(documentsBrowserMock).not.toHaveBeenCalled();
  });

  it("preserves auth failures from the document graph dashboard route", async () => {
    const { fetchMock, error } = await dashboardError("documents-graph", { error: "Forbidden workspace." }, 403);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ name: "HubApiError", status: 403, message: "Forbidden workspace." });
  });

  it("renders document graph data with focusDocumentId forwarded to the dashboard route", async () => {
    const client = queryClient();
    navigationState.search = "focusDocumentId=doc-alpha";
    const graph = {
      focusId: "doc-alpha",
      truncated: false,
      nodes: [{ id: "doc-alpha", path: "notes/alpha.md", title: "Alpha", kind: "markdown", degree: 0, x: 0, y: 0 }],
      edges: []
    } as unknown as DocumentGraphView;
    const fetchMock = await seedDashboard(client, "documents-graph", graph, { focusDocumentId: "doc-alpha" });

    const html = renderWithScope(createElement(DocumentsGraphPageClient), client);

    expect(String(fetchMock.mock.calls.at(0)?.[0])).toContain("focusDocumentId=doc-alpha");
    expect(html).toContain("Document Graph");
    expect(html).toContain("h-[60vh]");
    expect(documentsGraphMock).not.toHaveBeenCalled();
  });

  it("renders document tags from the dashboard cache, including the empty edge case", async () => {
    const client = queryClient();
    await seedDashboard(client, "documents-tags", { tags: [] });

    const html = renderWithScope(createElement(DocumentTagsPageClient), client);

    expect(html).toContain("No tags yet");
  });

  it("renders the knowledge compiled bundle and preserves the facet grid", async () => {
    const client = queryClient();
    await seedDashboard<ContextDashboard>(client, "knowledge", {
      source: "supabase",
      workspaceId: scope.workspaceId,
      workspaceName: "Avenox",
      projectId: scope.projectId,
      projectName: "Serai",
      contextBundle: {
        scope: "ws-1 · proj-1",
        tiles: [{ id: "memory", label: "Memory", value: "12", updatedMinAgo: 4 }]
      }
    });

    const html = renderWithScope(createElement(KnowledgePageClient), client);

    expect(html).toContain("Compiled context bundle");
    expect(html).toContain("Updated 4m ago");
    expect(html).toContain('href="/documents"');
    expect(html).toContain('href="/memory"');
  });

  it("rejects malformed knowledge dashboard responses before rendering fake data", async () => {
    const { fetchMock, error } = await dashboardError("knowledge", { nope: true }, 200);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ name: "HubApiError", status: 200, message: "Malformed dashboard response" });
  });

  it("renders memory provider data from the dashboard envelope", async () => {
    const client = queryClient();
    await seedDashboard<MemoryDashboard>(client, "memory", {
      source: "supabase",
      workspaceId: scope.workspaceId,
      connection: null,
      candidates: [
        {
          id: "mem-1",
          namespace: "serai",
          subject: "Seed Alpha",
          content: "Receipt-backed memory candidate",
          status: "candidate",
          confidence: 0.82,
          originPath: "reports/alpha.md"
        }
      ],
      stats: [{ label: "Memories", value: "1", detail: "seeded" }],
      totalMemories: 1,
      offloadPolicy: ["Vault custody stays in Serai."]
    });

    const html = renderWithScope(createElement(MemoryPageClient), client);

    expect(html).toContain("Seed Alpha");
    expect(html).toMatch(/82(?:<!-- -->)?%/);
    expect(html).toContain("Vault custody stays in Serai.");
  });

  it("renders the logic graph from one dashboard fetch per cache seed", async () => {
    const client = queryClient();
    const snapshot = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      head: { latestWarRoomSequence: 7, resourceVersionHeads: {} },
      nodes: [],
      edges: [],
      live: { projectId: scope.projectId, events: [], workflow: [], latestSequence: 7 },
      layout: { positions: {}, staleNodeIds: [] }
    } as unknown as GraphSnapshot;
    const fetchMock = await seedDashboard(client, "graph", { snapshot, actorId: "agent-1" });

    const firstHtml = renderWithScope(createElement(GraphPageClient), client);
    const secondHtml = renderWithScope(createElement(GraphPageClient), client);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(firstHtml).toContain("Logic Graph");
    expect(secondHtml).toContain("h-[60vh]");
    expect(graphClientMock).not.toHaveBeenCalled();
  });
});
