import { createElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityPageClient } from "../app/app/activity/page-client";
import { renderWithHubProviders, seedDashboard, createTestQueryClient, testHubScope } from "./helpers/render-with-hub-providers";

const navigation = vi.hoisted(() => ({
  search: ""
}));

const { liveStub, historyStub } = vi.hoisted(() => ({
  liveStub: vi.fn(() => null),
  historyStub: vi.fn(() => null)
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search)
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

vi.mock("../app/app/activity/war-room-live", () => ({ WarRoomLive: liveStub }));
vi.mock("../app/app/activity/run-history", () => ({ RunHistory: historyStub }));

const pageClientSource = () => readFileSync(new URL("../app/app/activity/page-client.tsx", import.meta.url), "utf8");

describe("ActivityPage views", () => {
  beforeEach(() => {
    navigation.search = "";
    liveStub.mockClear();
    historyStub.mockClear();
    vi.unstubAllGlobals();
  });

  it("defaults to the live view and starts from a snapshot loading state", () => {
    const html = renderWithHubProviders(createElement(ActivityPageClient));

    expect(html).toContain("Activity");
    expect(html).toContain("Activity views");
    expect(html).toContain('href="/activity"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("data-serai-route-loading");
    expect(historyStub).not.toHaveBeenCalled();
  });

  it("renders the run timeline for ?view=history from the activity dashboard cache", () => {
    navigation.search = "view=history";
    const timeline = { items: [], cursors: { latestSequence: 7 } };
    const client = createTestQueryClient();
    seedDashboard(client, "activity", { source: "supabase", timeline }, {
      params: { limit: 100, sinceSequence: null },
      scope: testHubScope
    });

    renderWithHubProviders(createElement(ActivityPageClient), { client });

    expect(historyStub).toHaveBeenCalledWith(expect.objectContaining({ timeline }), undefined);
    expect(liveStub).not.toHaveBeenCalled();
  });

  it("treats an unknown view value as live, not a crash", () => {
    navigation.search = "view=definitely-not-a-view";

    const html = renderWithHubProviders(createElement(ActivityPageClient));

    expect(html).toContain('href="/activity"');
    expect(historyStub).not.toHaveBeenCalled();
  });

  it("fetches live snapshots through the scoped war-room route instead of hardcoded aliases", () => {
    const text = pageClientSource();

    expect(text).toContain("workspaceId: scope.workspaceId");
    expect(text).toContain('maxEvents: "250"');
    expect(text).toContain("if (scope.projectId) params.set(\"projectId\", scope.projectId)");
    expect(text).toContain("fetch(`/api/war-room/snapshot?${params.toString()}`");
    expect(text).not.toContain("proj_serai");
    expect(text).not.toContain("agent_codex");
  });

  it("renders the auth-required notice for 401/403 live snapshot failures", () => {
    const text = pageClientSource();

    expect(text).toContain("if (error.status === 401 || error.status === 403)");
    expect(text).toContain("<WarRoomAuthNotice status={error.status} />");
  });

  it("keeps non-auth live snapshot failures visible instead of swallowing them", () => {
    const text = pageClientSource();

    expect(text).toContain('title="Live activity data could not be loaded"');
    expect(text).toContain("dataStateFromErrorMessage(error.message)");
  });

  it("guards the history view with an explicit workspace-scope error", () => {
    navigation.search = "view=history";

    const html = renderWithHubProviders(createElement(ActivityPageClient), {
      scope: { workspaceId: "", projectId: null },
      workspaceIds: []
    });

    expect(html).toContain("Workspace scope is required.");
    expect(historyStub).not.toHaveBeenCalled();
  });
});
