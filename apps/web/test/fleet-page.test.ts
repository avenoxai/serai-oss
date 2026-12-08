import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WebAuthError } from "../lib/actor-auth";

// The Fleet page renders one dashboard payload through three views (?view=active|
// history|hygiene) and must degrade to a notice — not a 500 — when the Supabase
// auth wall throws WebAuthError. The DAO and the view components are app modules
// (not @serai/core internals / a real DB), so mocking them is within the contract.
const { queryMock, scopeMock, searchParamsMock, cookieScopeMock, detailMock, boardStub, historyStub, hygieneStub } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  scopeMock: vi.fn(),
  searchParamsMock: { current: new URLSearchParams() },
  cookieScopeMock: vi.fn(),
  detailMock: vi.fn(),
  boardStub: vi.fn(() => null),
  historyStub: vi.fn(() => null),
  hygieneStub: vi.fn(() => null)
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParamsMock.current
}));
vi.mock("../components/app-shell/hub-scope-context", () => ({
  useHubScope: () => scopeMock()
}));
vi.mock("../lib/query/hooks", () => ({
  useDashboardQuery: (...args: unknown[]) => queryMock(...args)
}));
vi.mock("../lib/request-scope", () => ({
  scopeFromServerCookies: () => cookieScopeMock()
}));
vi.mock("../lib/dao/fleet", () => ({
  getFleetDetail: (...args: unknown[]) => detailMock(...args)
}));
vi.mock("../app/app/fleet/fleet-board", () => ({ FleetBoard: boardStub }));
vi.mock("../app/app/fleet/fleet-history", () => ({ FleetHistory: historyStub }));
vi.mock("../app/app/fleet/fleet-hygiene", () => ({ FleetHygiene: hygieneStub }));

import FleetPage from "../app/app/fleet/page";
import { FleetPageClient } from "../app/app/fleet/page-client";
import FleetDetailPage from "../app/app/fleet/[key]/page";
import { DataStatePanel } from "../components/ui-bits/data-state-panel";
import { EmptyState } from "../components/ui-bits/empty-state";
import { PageHeader } from "../components/ui-bits/page-header";

function flatten(node: ReactNode): ReactElement[] {
  if (!isValidElement(node)) return [];
  const kids = (node.props as { children?: ReactNode }).children;
  const childList = Array.isArray(kids) ? kids : [kids];
  return [node, ...childList.flatMap(flatten)];
}

const dashboard = {
  source: "demo" as const,
  staleHours: 24,
  overview: { generatedAt: "2026-06-12T12:00:00.000Z", quietAfterMinutes: 10, stats: {}, active: [], settled: [] },
  hygiene: { generatedAt: "2026-06-12T12:00:00.000Z", staleHours: 24, totals: {}, candidates: [], heaviestRuns: [] },
  reapPreview: { scanned: 0, reapable: 0, ids: [] }
};

function clientPage(params: Record<string, string> = {}) {
  searchParamsMock.current = new URLSearchParams(params);
  return FleetPageClient() as ReactElement;
}

describe("FleetPage views", () => {
  beforeEach(() => {
    queryMock.mockReset();
    scopeMock.mockReset();
    detailMock.mockReset();
    boardStub.mockClear();
    historyStub.mockClear();
    hygieneStub.mockClear();
    scopeMock.mockReturnValue({ workspaceId: "ws_selected", projectId: "proj_selected" });
    queryMock.mockReturnValue({ isPending: false, isError: false, data: { data: dashboard } });
  });

  it("server wrapper renders the scoped client page", () => {
    const el = FleetPage({ searchParams: Promise.resolve({}) }) as ReactElement;
    expect(el.type).toBe(FleetPageClient);
  });

  it("defaults to the active board and queries the selected scope", () => {
    const el = clientPage();

    expect(queryMock).toHaveBeenCalledWith(
      "fleet",
      { workspaceId: "ws_selected", projectId: "proj_selected" },
      { staleHours: undefined }
    );
    const board = flatten(el).find((c) => c.type === boardStub);
    expect(board).toBeDefined();
    expect(board!.props).toMatchObject({
      overview: dashboard.overview,
      scope: { workspaceId: "ws_selected", projectId: "proj_selected" }
    });
    expect(flatten(el).some((c) => c.type === historyStub)).toBe(false);
    expect(flatten(el).some((c) => c.type === hygieneStub)).toBe(false);
  });

  it("renders history for ?view=history", () => {
    const el = clientPage({ view: "history" });
    const history = flatten(el).find((c) => c.type === historyStub);
    expect(history).toBeDefined();
    expect(history!.props).toMatchObject({
      overview: dashboard.overview,
      scope: { workspaceId: "ws_selected", projectId: "proj_selected" }
    });
    expect(flatten(el).some((c) => c.type === boardStub)).toBe(false);
  });

  it("renders hygiene for ?view=hygiene with the reap preview, threshold, and selected scope", () => {
    const el = clientPage({ view: "hygiene", staleHours: "48" });
    const hygiene = flatten(el).find((c) => c.type === hygieneStub);
    expect(hygiene).toBeDefined();
    expect(hygiene!.props).toMatchObject({
      hygiene: dashboard.hygiene,
      reapPreview: dashboard.reapPreview,
      staleHours: 24,
      scope: { workspaceId: "ws_selected", projectId: "proj_selected" }
    });
    expect(queryMock).toHaveBeenCalledWith(
      "fleet",
      { workspaceId: "ws_selected", projectId: "proj_selected" },
      { staleHours: 48 }
    );
  });

  it("renders the workspace-scope notice when the shell has no active workspace", () => {
    scopeMock.mockReturnValue({ workspaceId: null, projectId: null });
    const el = clientPage();
    const panel = flatten(el).find((c) => c.type === DataStatePanel);
    expect(panel).toBeDefined();
    expect((panel!.props as { state: { kind: string } }).state.kind).toBe("error");
    expect(flatten(el).some((c) => c.type === boardStub)).toBe(false);
  });

  it.each([
    ["Authentication required.", "unauthorized"],
    ["Access denied.", "forbidden"]
  ] as const)("renders the %s notice instead of crashing", (message, kind) => {
    queryMock.mockReturnValue({ isPending: false, isError: true, error: new Error(message) });
    const el = clientPage();
    const panel = flatten(el).find((c) => c.type === DataStatePanel);
    expect(panel).toBeDefined();
    expect((panel!.props as { state: { kind: string } }).state.kind).toBe(kind);
    expect(flatten(el).some((c) => c.type === boardStub)).toBe(false);
  });

  it("renders the loading skeleton while the fleet query is pending", () => {
    queryMock.mockReturnValue({ isPending: true, isError: false });
    const el = clientPage();
    expect(flatten(el).some((c) => c.type === boardStub)).toBe(false);
  });

  it("treats an unknown view as active, not a crash", () => {
    const el = clientPage({ view: "definitely-not-a-view" });
    expect(flatten(el).some((c) => c.type === boardStub)).toBe(true);
  });
});

describe("Fleet links", () => {
  it("preserves selected scope in generated detail URLs", async () => {
    const { fleetHref } = await import("../app/app/fleet/fleet-format");
    expect(fleetHref("fanout:abc", { workspaceId: "ws_selected", projectId: "proj_selected" })).toBe(
      "/fleet/fanout%3Aabc?workspaceId=ws_selected&projectId=proj_selected"
    );
    expect(fleetHref("task:abc")).toBe("/fleet/task%3Aabc");
  });
});

describe("FleetReapButton", () => {
  it("posts the hygiene staleness threshold, widening it only when the abandon lane is toggled", () => {
    const source = readFileSync(join(process.cwd(), "app/app/fleet/fleet-reap-button.tsx"), "utf8");

    expect(source).toContain("olderThanHours: number");
    expect(source).toContain("olderThanHours");
    // Plain reap uses the dashboard staleHours; the abandon toggle swaps in the 72h floor.
    expect(source).toContain("const effectiveHours = abandonStalled ? ABANDON_STALE_HOURS : staleHours;");
    expect(source).toContain("postReap(true, effectiveHours, abandonStalled, scope)");
    expect(source).toContain("postReap(false, effectiveHours, abandonStalled, scope)");
  });
});

describe("FleetDetailPage", () => {
  beforeEach(() => {
    detailMock.mockReset();
    cookieScopeMock.mockReset();
    cookieScopeMock.mockResolvedValue({});
  });

  function detailPage(rawKey: string, query: Record<string, string> = {}) {
    return FleetDetailPage({ params: Promise.resolve({ key: rawKey }), searchParams: Promise.resolve(query) });
  }

  it("decodes the route param and passes query scope before resolving the fleet", async () => {
    detailMock.mockResolvedValue({ source: "demo", fleet: undefined, dialogue: [] });
    await detailPage("fanout%3Aabc-123", { workspaceId: "ws_query", projectId: "proj_query" });
    expect(detailMock).toHaveBeenCalledWith({
      key: "fanout:abc-123",
      workspaceId: "ws_query",
      projectId: "proj_query"
    });
  });

  it("falls back to cookie scope for direct detail URLs", async () => {
    cookieScopeMock.mockResolvedValue({ workspaceId: "ws_cookie", projectId: "proj_cookie" });
    detailMock.mockResolvedValue({ source: "demo", fleet: undefined, dialogue: [] });
    await detailPage("fanout%3Aabc-123");
    expect(detailMock).toHaveBeenCalledWith({
      key: "fanout:abc-123",
      workspaceId: "ws_cookie",
      projectId: "proj_cookie"
    });
  });

  it("renders a not-found empty state for an unknown key", async () => {
    detailMock.mockResolvedValue({ source: "demo", fleet: undefined, dialogue: [] });
    const el = (await detailPage("task%3Amissing")) as ReactElement;
    const empty = flatten(el).find((c) => c.type === EmptyState);
    expect(empty).toBeDefined();
    expect((empty!.props as { title: string }).title).toBe("Fleet not found");
  });

  it("renders the fleet title and dialogue when the fleet resolves", async () => {
    detailMock.mockResolvedValue({
      source: "demo",
      fleet: {
        key: "fanout:abc",
        kind: "fan-out",
        title: "Bench fleet B3",
        status: "settled",
        outcome: "succeeded",
        lanes: [],
        laneCount: 2,
        statusCounts: { succeeded: 2 },
        pendingQuestions: 0,
        answeredQuestions: 1,
        expiredQuestions: 0,
        guidanceCount: 0,
        quietLanes: 0,
        surfaces: ["codex"],
        adapters: ["codex/gpt-5.5/high"],
        startedAt: "2026-06-12T08:00:00.000Z",
        lastActivityAt: "2026-06-12T10:00:00.000Z",
        completedAt: "2026-06-12T10:00:00.000Z",
        durationMs: 7_200_000,
        successRate: 1
      },
      dialogue: []
    });
    const el = (await detailPage("fanout%3Aabc")) as ReactElement;
    const header = flatten(el).find((c) => c.type === PageHeader);
    expect(header).toBeDefined();
    expect((header!.props as { title: string }).title).toBe("Bench fleet B3");
    expect(flatten(el).some((c) => c.type === EmptyState)).toBe(false);
    const html = renderToStaticMarkup(el);
    expect(html).toContain("No lanes recorded for this fleet.");
    expect(html).toContain('colSpan="6"');
  });

  it("renders verifier gate posture on direct fleet detail pages", async () => {
    detailMock.mockResolvedValue({
      source: "demo",
      fleet: {
        key: "fanout:abc",
        kind: "fan-out",
        title: "Bench fleet B3",
        status: "live",
        lanes: [
          {
            taskId: "task_executor_detail_123456",
            title: "Implement fleet detail gate",
            status: "succeeded",
            terminal: true,
            laneRole: "executor",
            fleetCategory: "standard",
            readOnly: false,
            externalVerifierRequired: true,
            laneClaims: ["apps/web/app/app/fleet/[key]/page.tsx"],
            pendingQuestions: 0,
            answeredQuestions: 0,
            expiredQuestions: 0,
            guidanceCount: 0,
            createdAt: "2026-06-12T08:00:00.000Z",
            startedAt: "2026-06-12T08:00:00.000Z",
            completedAt: "2026-06-12T08:30:00.000Z",
            lastActivityAt: "2026-06-12T08:30:00.000Z",
            durationMs: 1_800_000
          }
        ],
        laneCount: 1,
        statusCounts: { succeeded: 1 },
        pendingQuestions: 0,
        answeredQuestions: 0,
        expiredQuestions: 0,
        guidanceCount: 0,
        quietLanes: 0,
        surfaces: ["codex"],
        adapters: ["codex/gpt-5.5/high"],
        fleetVerification: {
          schemaVersion: "fleet-join-verification.v1",
          required: true,
          ready: false,
          requiredExecutorTaskIds: ["task_executor_detail_123456"],
          approvedVerifierTaskIds: [],
          rejectedVerifierTaskIds: [],
          unanchoredVerifierTaskIds: [],
          unverifiedExecutorTaskIds: ["task_executor_detail_123456"],
          verificationNotPassedTaskIds: [],
          reasonCodes: ["executor_unverified"],
          notes: ["1 successful writable fleet executor lane requires external verifier approval."]
        },
        startedAt: "2026-06-12T08:00:00.000Z",
        lastActivityAt: "2026-06-12T08:30:00.000Z"
      },
      dialogue: []
    });

    const html = renderToStaticMarkup((await detailPage("fanout%3Aabc")) as ReactElement);

    expect(html).toContain("External verifier gate");
    expect(html).toContain("verifier pending");
    expect(html).toContain("needs verifier");
    expect(html).toContain("executor");
  });

  it("renders the auth notice on WebAuthError instead of crashing", async () => {
    detailMock.mockRejectedValue(new WebAuthError(401, "Authentication required."));
    const el = (await detailPage("fanout%3Aabc")) as ReactElement;
    const panel = flatten(el).find((c) => c.type === DataStatePanel);
    expect(panel).toBeDefined();
    expect((panel!.props as { state: { kind: string } }).state.kind).toBe("unauthorized");
  });

  it("does not render raw storage errors from the server-side auth wall", async () => {
    detailMock.mockRejectedValue(new WebAuthError(403, 'relation "workspace_members" does not exist'));
    const el = (await detailPage("fanout%3Aabc")) as ReactElement;
    const panel = flatten(el).find((c) => c.type === DataStatePanel);
    expect(panel).toBeDefined();
    expect((panel!.props as { state: { kind: string; message: string } }).state).toMatchObject({
      kind: "forbidden",
      message: "Access denied."
    });
  });

  it("rethrows non-auth errors", async () => {
    detailMock.mockRejectedValue(new Error("boom"));
    await expect(detailPage("fanout%3Aabc")).rejects.toThrow("boom");
  });
});
