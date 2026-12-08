import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GraphPageClient } from "../app/app/graph/page-client";
import { createTestQueryClient, renderWithHubProviders, seedDashboard, testHubScope } from "./helpers/render-with-hub-providers";

const { graphStub } = vi.hoisted(() => ({
  graphStub: vi.fn(() => null)
}));

vi.mock("../app/app/graph/graph-client", () => ({ GraphClient: graphStub }));

describe("GraphPage live scope", () => {
  beforeEach(() => {
    graphStub.mockClear();
  });

  it("defers the graph client after resolving the project id and session actor envelope", () => {
    const snapshot = {
      projectId: "live-project-uuid",
      nodes: [],
      edges: [],
      head: { latestWarRoomSequence: 0 },
      live: { events: [], executionLogs: [], liveItems: [], latestSequence: 0 }
    };
    const client = createTestQueryClient();
    seedDashboard(client, "graph", { actorId: "live-actor-uuid", snapshot });

    const html = renderWithHubProviders(createElement(GraphPageClient), { client });

    expect(html).toContain("Logic Graph");
    expect(html).toContain("h-[60vh]");
    expect(graphStub).not.toHaveBeenCalled();
  });

  it("does not hardcode the demo project or actor aliases", () => {
    const html = renderWithHubProviders(createElement(GraphPageClient), {
      client: createTestQueryClient(),
      scope: testHubScope
    });

    expect(html).toContain("Logic Graph");
    expect(html).not.toContain("proj_serai");
    expect(html).not.toContain("agent_codex");
  });
});
