import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context";
import { createHubQueryClient } from "../../lib/query/client";
import { hubKeys, type DashboardDomain, type HubScopeKey } from "../../lib/query/keys";
import type { DashboardEnvelope } from "../../lib/query/types";

export const testHubScope: HubScopeKey = {
  workspaceId: "ws-test",
  projectId: "proj-test"
};

export function dashboardEnvelope<T>(
  data: T,
  scope: HubScopeKey = testHubScope
): DashboardEnvelope<T> {
  return {
    data,
    meta: {
      generatedAt: "2026-06-12T12:00:00.000Z",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null
    }
  };
}

export function createTestQueryClient(): QueryClient {
  return createHubQueryClient();
}

export function seedDashboard<T>(
  client: QueryClient,
  domain: DashboardDomain,
  data: T,
  options: {
    scope?: HubScopeKey;
    params?: Record<string, string | number | null>;
  } = {}
) {
  const scope = options.scope ?? testHubScope;
  const key = options.params
    ? hubKeys.dashboardWith(scope, domain, options.params)
    : hubKeys.dashboard(scope, domain);
  client.setQueryData(key, dashboardEnvelope(data, scope));
}

export function renderWithHubProviders(
  element: ReactElement,
  options: {
    client?: QueryClient;
    scope?: HubScopeKey;
    workspaceIds?: string[];
  } = {}
): string {
  const client = options.client ?? createTestQueryClient();
  const scope = options.scope ?? testHubScope;
  return renderToString(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        HubScopeProvider,
        {
          defaultWorkspaceId: scope.workspaceId || null,
          defaultProjectId: scope.projectId ?? null,
          workspaceIds: options.workspaceIds ?? (scope.workspaceId ? [scope.workspaceId] : []),
          children: element
        }
      )
    )
  );
}

export function stubDashboardFetch(
  fixtures: Partial<Record<DashboardDomain, unknown>>,
  options: {
    scope?: HubScopeKey;
    status?: number;
  } = {}
) {
  const scope = options.scope ?? testHubScope;
  const status = options.status ?? 200;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const domain = url.pathname.split("/").at(-1) as DashboardDomain;
    const data = fixtures[domain];
    if (data === undefined) {
      return new Response(JSON.stringify({ error: `No fixture for ${domain}` }), {
        status: 404,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify(dashboardEnvelope(data, scope)), {
      status,
      headers: { "content-type": "application/json" }
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
