import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context.js";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams()
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

import { DocumentsPageClient } from "../../app/app/documents/page-client.js";
import { DocumentsGraphPageClient } from "../../app/app/documents/graph/page-client.js";
import { DocumentTagsPageClient } from "../../app/app/documents/tags/page-client.js";

const surfaces: Array<{ name: string; component: () => ReactElement }> = [
  { name: "document library", component: () => createElement(DocumentsPageClient) },
  { name: "document graph", component: () => createElement(DocumentsGraphPageClient) },
  { name: "document tags", component: () => createElement(DocumentTagsPageClient) }
];

function renderSurface(ui: ReactElement, workspaceId: string | null): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnMount: false } }
  });
  return renderToString(
    createElement(
      QueryClientProvider,
      { client },
      createElement(HubScopeProvider, {
        defaultWorkspaceId: workspaceId,
        defaultProjectId: null,
        workspaceIds: workspaceId ? [workspaceId] : [],
        children: ui
      })
    )
  );
}

describe("document surface scope loading", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });

  it.each(surfaces)("renders a terminal scope state for the $name when no workspace exists", ({ component }) => {
    const html = renderSurface(component(), null);

    expect(html).toContain("Workspace scope is required.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(surfaces)("retains the pending state for the scoped $name while its dashboard loads", ({ component }) => {
    const html = renderSurface(component(), "workspace-under-test");

    expect(html).not.toContain("Workspace scope is required.");
    expect(fetch).not.toHaveBeenCalled();
  });
});
