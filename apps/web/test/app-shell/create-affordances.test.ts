import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context";
import { ShellProjectsProvider, type ShellProject } from "../../components/app-shell/shell-projects-context";
import { SidebarWorkspaceSwitcher } from "../../components/app-shell/sidebar-workspace-switcher";
import { TopbarProjectPicker } from "../../components/app-shell/topbar-project-picker";
import type { ShellWorkspace } from "../../components/app-shell/shell-data";

// Regression coverage for the two scope-creation affordances:
//   1. The sidebar "+ New workspace" item used to be a dead <Link> to /workspace — a no-op when
//      the user was already on that page. It must open an in-app create dialog instead.
//   2. The topbar project picker offered no way to create a project at all. It must expose a
//      "+ New project" action (so even a workspace with zero projects can make its first one).
//
// The web test env is node (no DOM), so dropdown/dialog *contents* (Radix portals) only mount
// when open and cannot be click-driven here. We therefore (a) SSR-render the closed components to
// prove they mount and reflect scope under their real providers, and (b) pin the create wiring +
// single-source-of-truth refactor at the source level — the same style as shell-wiring.test.ts.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function renderSwitcher(workspaces: ShellWorkspace[]): string {
  const first = workspaces[0]?.id ?? null;
  return renderToString(
    createElement(
      HubScopeProvider,
      {
        defaultWorkspaceId: first,
        defaultProjectId: null,
        workspaceIds: workspaces.map((w) => w.id),
        children: createElement(SidebarWorkspaceSwitcher, { collapsed: false, defaultWorkspaceId: first, workspaces })
      }
    )
  );
}

function renderPicker(projects: ShellProject[]): string {
  const first = projects[0]?.id ?? null;
  return renderToString(
    createElement(
      HubScopeProvider,
      {
        defaultWorkspaceId: "ws-1",
        defaultProjectId: first,
        workspaceIds: ["ws-1"],
        children: createElement(ShellProjectsProvider, {
          value: { projects, setProjects: vi.fn() },
          children: createElement(TopbarProjectPicker, { defaultProjectId: first, projects })
        })
      }
    )
  );
}

describe("scope switchers mount and reflect the active scope", () => {
  it("renders the active workspace name in the switcher trigger", () => {
    const html = renderSwitcher([
      { id: "ws-1", name: "serai", slug: "serai" },
      { id: "ws-2", name: "bench-l2 incumbent", slug: "bench-l2-incumbent" }
    ]);
    expect(html).toContain("serai");
  });

  it("renders the switcher without crashing when the user has no workspaces", () => {
    expect(() => renderSwitcher([])).not.toThrow();
  });

  it("renders the active project name in the picker trigger", () => {
    const html = renderPicker([{ id: "p1", name: "Core", slug: "core" }]);
    expect(html).toContain("Core");
  });

  it("shows the empty-state label when the workspace has no projects", () => {
    const html = renderPicker([]);
    expect(html).toContain("No project");
  });
});

describe("create affordances (regression: dead navigation -> working dialog)", () => {
  let workspaceSwitcher = "";
  let projectPicker = "";

  beforeAll(async () => {
    [workspaceSwitcher, projectPicker] = await Promise.all([
      readApp("components/app-shell/sidebar-workspace-switcher.tsx"),
      readApp("components/app-shell/topbar-project-picker.tsx")
    ]);
  });

  it("opens an in-app create-workspace dialog instead of navigating away", () => {
    expect(workspaceSwitcher).toContain("<CreateWorkspaceDialog");
    expect(workspaceSwitcher).toContain("setCreateOpen(true)");
    // The old dead `<Link href={`${APP_BASE}/workspace`}>` (a no-op on the page it points to) is gone.
    expect(workspaceSwitcher).not.toContain("next/link");
    expect(workspaceSwitcher).not.toContain("APP_BASE");
  });

  it("drops the user into the freshly created workspace", () => {
    expect(workspaceSwitcher).toContain("onSelect(workspace.id)");
  });

  it("exposes a create-project action in the picker", () => {
    expect(projectPicker).toContain("<CreateProjectDialog");
    expect(projectPicker).toContain("New project");
    expect(projectPicker).toContain("setCreateOpen(true)");
  });

  it("merges the new project into the picker list and switches into it", () => {
    expect(projectPicker).toContain("setProjects(");
    expect(projectPicker).toContain("onSelect(project.id)");
  });
});

describe("shared create dialogs own the create contract (single source of truth)", () => {
  let workspaceDialog = "";
  let projectDialog = "";
  let workspacePanel = "";
  let projectsPage = "";

  beforeAll(async () => {
    [workspaceDialog, projectDialog, workspacePanel, projectsPage] = await Promise.all([
      readApp("components/workspace/create-workspace-dialog.tsx"),
      readApp("components/projects/create-project-dialog.tsx"),
      readApp("components/workspace/workspace-lifecycle.tsx"),
      readApp("app/app/projects/page.tsx")
    ]);
  });

  it("workspace dialog POSTs the new workspace and reports it back via onCreated", () => {
    expect(workspaceDialog).toContain('fetch("/api/workspaces"');
    expect(workspaceDialog).toContain('method: "POST"');
    expect(workspaceDialog).toContain("onCreated(");
  });

  it("project dialog POSTs the new project and reports it back via onCreated", () => {
    expect(projectDialog).toContain('fetch("/api/projects"');
    expect(projectDialog).toContain('method: "POST"');
    expect(projectDialog).toContain("onCreated(");
  });

  it("the workspace panel and projects page reuse the shared dialogs (no forked copy)", () => {
    expect(workspacePanel).toContain('from "./create-workspace-dialog"');
    expect(workspacePanel).not.toContain("function CreateWorkspaceDialog");
    expect(projectsPage).toContain("create-project-dialog");
    expect(projectsPage).not.toContain("function CreateProjectDialog");
  });
});
