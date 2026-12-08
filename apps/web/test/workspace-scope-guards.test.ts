import { readFile } from "node:fs/promises";
import { createElement, type FunctionComponent } from "react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ShellProjectsProvider } from "../components/app-shell/shell-projects-context";
import { createTestQueryClient, renderWithHubProviders } from "./helpers/render-with-hub-providers";
import ProjectsPage from "../app/app/projects/page";
import { MembersClient } from "../app/app/workspace/members/members-client";
import { MemoryPageClient } from "../app/app/memory/page-client";
import { SoulPageClient } from "../app/app/soul/page-client";
import { CrewPageClient } from "../app/app/crew/page-client";
import { RecipesPageClient } from "../app/app/recipes/page-client";
import { SkillsPageClient } from "../app/app/skills/page-client";
import { KnowledgePageClient } from "../app/app/knowledge/page-client";
import { GraphPageClient } from "../app/app/graph/page-client";
import { ToolsPageClient } from "../app/app/tools/page-client";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFile(resolve(appRoot, rel), "utf8");

// #17: useDashboardQuery is disabled when scope.workspaceId is empty, so a zero-workspace account
// resolves workspaceId to null and the query stays isPending forever. The page-clients must
// short-circuit to an empty state instead of an infinite skeleton.
describe("page-clients render an empty state (not an infinite skeleton) with no workspace", () => {
  it.each<[string, FunctionComponent]>([
    ["Memory Provider", MemoryPageClient],
    ["Soul", SoulPageClient],
    ["Crew", CrewPageClient],
    ["Recipes", RecipesPageClient],
    ["Skill Forge", SkillsPageClient],
    ["Knowledge", KnowledgePageClient],
    ["Logic Graph", GraphPageClient],
    ["Tools", ToolsPageClient]
  ])("%s short-circuits on null workspace scope", (title, Client) => {
    const html = renderWithHubProviders(createElement(Client), {
      client: createTestQueryClient(),
      scope: { workspaceId: "", projectId: null },
      workspaceIds: []
    });
    expect(html).toContain("Workspace scope is required");
    expect(html).toContain(title);
  });
});

describe("workspace onboarding surfaces explain and repair missing scope without fallback data", () => {
  it.each([
    {
      title: "Members",
      normalBody: "Workspace seats",
      render: () => createElement(MembersClient)
    },
    {
      title: "Skill Forge",
      normalBody: "Curation Plan",
      render: () => createElement(SkillsPageClient)
    },
    {
      title: "Projects",
      normalBody: "Projects own scope",
      render: () => createElement(ShellProjectsProvider, {
        value: { projects: [], setProjects: vi.fn() },
        children: createElement(ProjectsPage)
      })
    }
  ])("$title offers the real create-workspace action", ({ title, normalBody, render }) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const html = renderWithHubProviders(render(), {
        client: createTestQueryClient(),
        scope: { workspaceId: "", projectId: null },
        workspaceIds: []
      });

      expect(html).toContain(title);
      expect(html).toContain("No workspace is bound to your account.");
      expect(html).toContain("Workspace scope is required for members, projects, and Skill Forge.");
      expect(html).toContain("Create workspace");
      expect(html).toMatch(/<button[^>]*type="button"[^>]*>/);
      expect(html).not.toContain(normalBody);
      expect(html).not.toMatch(/\bws_demo\b|\bdemo data\b/i);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes the shared action through workspace creation and binds the resulting scope", async () => {
    const state = await read("components/workspace/no-workspace-state.tsx");
    const dialog = await read("components/workspace/create-workspace-dialog.tsx");

    expect(state).toContain("<CreateWorkspaceDialog");
    expect(state).toContain("setCreateOpen(true)");
    expect(state).toContain("writeScopeCookie(SCOPE_WORKSPACE_COOKIE, workspace.id)");
    expect(state).toContain("scope.setScope({ workspaceId: workspace.id, projectId: null })");
    expect(dialog).toContain('fetch("/api/workspaces"');
    expect(state).not.toMatch(/demoDataset|useDashboardQuery|ws_demo/);
  });
});

// #10 / #16: the shadowed workspace clients must synchronously gate their local shadow
// by the current scope key when scope changes (so the transition cannot commit the previous
// tenant's rows even before effects run) and must NOT clear the status notice inside the
// [query.data] sync effect (a mutation's invalidate refetch resolves there and would wipe
// the success notice). The web suite renders via renderToString with no effects, so these
// are source-level guards.
describe("workspace clients synchronously gate local shadow data by scope and keep the success notice", () => {
  it.each([
    "app/app/workspace/members/members-client.tsx",
    "app/app/workspace/positions/positions-client.tsx",
    "app/app/workspace/elevation/elevation-client.tsx"
  ])("%s", async (rel) => {
    const src = await read(rel);
    // scopeKey is derived from the active scope via the shared scopeKeyOf helper (unit-tested in
    // scope-key.test.ts to produce `${ws}:${proj}`); all three clients adopt it uniformly.
    expect(src).toContain("const scopeKey = scopeKeyOf(scope.workspaceId, scope.projectId);");
    expect(src).toMatch(/setData\(\{ scopeKey, data: query\.data\.data \}\);/);
    expect(src).toMatch(/const currentData = data\?\.scopeKey === scopeKey \? data\.data : \(query\.data\?\.data \?\? null\);/);
    const syncEffect = src.match(/setData\(\{ scopeKey, data: query\.data\.data \}\);([\s\S]*?)\}, \[query\.data, scopeKey\]\)/)?.[1] ?? "";
    expect(syncEffect, `${rel} data-sync effect must not clear the notice`).not.toContain("setNotice(undefined)");
  });

  it("projects page resets its local shadow on scope change", async () => {
    const src = await read("app/app/projects/page.tsx");
    expect(src).toMatch(/setLocalProjects\(\[\]\);\s*\n\s*}, \[scope\.workspaceId, scope\.projectId\]\)/);
  });
});
