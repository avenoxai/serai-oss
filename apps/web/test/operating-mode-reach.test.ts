import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import type { SeraiModeReach } from "@serai/core";
import { describe, expect, it } from "vitest";
import { ToolsPageClient } from "../app/app/tools/page-client";
import { HubScopeProvider } from "../components/app-shell/hub-scope-context";
import { createHubQueryClient } from "../lib/query/client";
import { hubKeys } from "../lib/query/keys";

const scope = { workspaceId: "ws-mode-reach", projectId: "proj-mode-reach" };

function renderSafeMode(reach?: SeraiModeReach): string {
  const queryClient = createHubQueryClient();
  const modeState = {
    scope: "workspace",
    mode: "safe",
    implicit: false,
    enforcement: "binding",
    expiredOut: false,
    soonestExpiresAt: null,
    surfaceCoverage: { allSurfaces: true, surfaces: [] },
    seatTargeted: [],
    presets: [],
    ...(reach ? { reach } : {})
  };
  queryClient.setQueryData(hubKeys.dashboard(scope, "tools"), {
    data: {
      extensions: {
        source: "demo",
        actorId: "agent-mode-reach",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        stats: {
          catalogEntries: 0,
          installed: 0,
          boundTools: 0,
          activeTools: 0,
          needsCredentials: 0,
          disabled: 0
        },
        rows: [],
        tools: [],
        readiness: [],
        executorBackends: {}
      },
      trustPresets: [],
      operatingMode: { workspace: modeState, project: null }
    },
    meta: {
      generatedAt: "2026-08-23T12:00:00.000Z",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }
  });

  const html = renderToString(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(HubScopeProvider, {
        defaultWorkspaceId: scope.workspaceId,
        defaultProjectId: scope.projectId,
        workspaceIds: [scope.workspaceId],
        children: createElement(ToolsPageClient)
      })
    )
  );
  queryClient.clear();
  return html;
}

describe("operating mode reach copy", () => {
  it("renders the DAO's structured governed, native, and guard reach fields", () => {
    const html = renderSafeMode({
      governedTools: "DAO governed reach marker.",
      localAllowTools: "DAO native boundary marker.",
      guardExceptions: "DAO independent guards marker."
    });

    expect(html).toContain("Governed reach:");
    expect(html).toContain("DAO governed reach marker.");
    expect(html).toContain("Outside mode presets:");
    expect(html).toContain("DAO native boundary marker.");
    expect(html).toContain("Independent guards:");
    expect(html).toContain("DAO independent guards marker.");
    expect(html).not.toMatch(/every tool|every mutation|nothing blocks/i);
  });

  it("qualifies the reach when structured data is absent or empty", () => {
    const absentHtml = renderSafeMode();
    const emptyHtml = renderSafeMode({ governedTools: "", localAllowTools: "   ", guardExceptions: "" });

    for (const html of [absentHtml, emptyHtml]) {
      expect(html).toContain("Applies to hub-routed calls.");
      expect(html).toContain("Agent-native and otherwise unrouted calls are outside these mode presets.");
      expect(html).toContain("Independent local guards may still apply before agent-native calls run.");
      expect(html).not.toMatch(/every tool|every mutation|nothing blocks/i);
    }
  });
});
