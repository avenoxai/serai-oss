import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context";
import { ShellProjectsProvider, type ShellProject } from "../../components/app-shell/shell-projects-context";
import { hubKeys, type HubScopeKey } from "../../lib/query/keys";

const navigation = vi.hoisted(() => ({
  search: ""
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search)
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children)
}));

vi.mock("../../app/app/activity/war-room-live", () => ({
  WarRoomLive: () => createElement("div", null, "Live room stub")
}));

import { ActivityPageClient } from "../../app/app/activity/page-client";
import { AutomationsPageClient } from "../../app/app/automations/page-client";
import { WorkspacePageClient } from "../../app/app/workspace/page-client";
import ProjectsPage from "../../app/app/projects/page";

const scope: HubScopeKey = { workspaceId: "ws-1", projectId: "proj-1" };

function envelope<T>(data: T) {
  return {
    data,
    meta: {
      generatedAt: "2026-06-12T00:00:00.000Z",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }
  };
}

function renderWithHub(
  element: ReactElement,
  seed: (client: QueryClient) => void,
  shellProjects: ShellProject[] = []
): string {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false }
    }
  });
  seed(client);
  const shellValue = {
    projects: shellProjects,
    setProjects: vi.fn()
  };
  const shell = createElement(ShellProjectsProvider, { value: shellValue, children: element });
  const scoped = createElement(HubScopeProvider, {
    defaultWorkspaceId: scope.workspaceId,
    defaultProjectId: scope.projectId ?? null,
    workspaceIds: [scope.workspaceId],
    children: shell
  });
  return renderToString(createElement(QueryClientProvider, { client }, scoped));
}

describe("wave-2 dashboard client pages", () => {
  beforeEach(() => {
    navigation.search = "";
  });

  it("renders the activity history view from the activity dashboard cache", () => {
    navigation.search = "view=history";
    const html = renderWithHub(createElement(ActivityPageClient), (client) => {
      client.setQueryData(
        hubKeys.dashboardWith(scope, "activity", { limit: 100, sinceSequence: null }),
        envelope({
          source: "supabase",
          timeline: {
            items: [],
            cursors: { latestSequence: 0 }
          }
        })
      );
    });

    expect(html).toContain("Activity");
    expect(html).toContain("One spine per agent run");
    expect(html).toContain("No run events in scope.");
  });

  it("renders automations from the combined automations dashboard envelope and keeps URL filtering client-side", () => {
    navigation.search = "kind=webhook";
    const html = renderWithHub(createElement(AutomationsPageClient), (client) => {
      client.setQueryData(
        hubKeys.dashboard(scope, "automations"),
        envelope({
          triggers: {
            source: "supabase",
            triggers: [
              {
                id: "trigger-webhook",
                displayName: "Webhook Alpha",
                sourceProvider: "github",
                sourceEvent: "push",
                status: "active",
                kind: "webhook",
                managedBy: "hub",
                surface: "codex",
                updatedAt: "2026-06-12T09:00:00.000Z"
              },
              {
                id: "trigger-manual",
                displayName: "Manual Beta",
                sourceProvider: "cli",
                sourceEvent: "run",
                status: "active",
                kind: "manual",
                managedBy: "hub",
                surface: "codex",
                updatedAt: "2026-06-12T09:00:00.000Z"
              }
            ],
            inboundEvents: []
          },
          workflows: {
            source: "supabase",
            stats: { schedules: 0, activeSchedules: 0, openTasks: 0, waitingApproval: 0, compactionArtifacts: 0 },
            schedules: [],
            tasks: [],
            artifacts: []
          }
        })
      );
    });

    expect(html).toContain("Automations");
    expect(html).toContain("Webhook Alpha");
    expect(html).not.toContain("Manual Beta");
    expect(html).toContain("Queue");
  });

  it("renders workspace chrome from the workspace dashboard cache", () => {
    const html = renderWithHub(createElement(WorkspacePageClient), (client) => {
      client.setQueryData(
        hubKeys.dashboard(scope, "workspace"),
        envelope({
          source: "supabase",
          workspace: { id: "ws-1", name: "Northwind Workspace", slug: "northwind" },
          projectId: "proj-1",
          projects: [{ id: "proj-1", name: "Serai", slug: "serai" }],
          actors: [
            {
              id: "actor-1",
              displayName: "Codex",
              surface: "codex",
              connectionMode: "local",
              path: "/Users/dev/serai",
              status: "ready"
            }
          ],
          members: [],
          keyRecords: [
            {
              id: "key-1",
              name: "Vault key",
              scope: "workspace",
              provider: "supabase",
              status: "active",
              version: "v1"
            }
          ],
          encryptionPolicy: ["Raw secrets stay out of agent context."]
        })
      );
    });

    expect(html).toContain("Northwind Workspace");
    expect(html).toContain("Connected surfaces");
    expect(html).toContain("Vault key");
    // The hero names no key provider of its own: the provider is shown per key record.
    expect(html).toContain("Custody follows each key&#x27;s provider; raw secrets never leave the hub boundary.");
    expect(html).not.toContain("Vault-backed");
  });

  it("renders projects from the projects dashboard cache instead of shell project props", () => {
    const html = renderWithHub(
      createElement(ProjectsPage),
      (client) => {
        client.setQueryData(
          hubKeys.dashboardWith(scope, "projects", { limit: 200 }),
          envelope([
            {
              id: "proj-dashboard",
              workspaceId: "ws-1",
              ownerId: "owner-1",
              slug: "dashboard-project",
              name: "Dashboard Project",
              createdAt: "2026-06-12T09:00:00.000Z"
            }
          ])
        );
      },
      [
        {
          id: "proj-shell",
          workspaceId: "ws-1",
          slug: "shell-project",
          name: "Shell Project",
          createdAt: "2026-06-11T09:00:00.000Z"
        }
      ]
    );

    expect(html).toContain("Dashboard Project");
    expect(html).not.toContain("Shell Project");
  });
});
