import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

describe("app shell scope selectors", () => {
  let layout = "";
  let appShell = "";
  let sidebar = "";
  let mobileSidebarSheet = "";
  let workspaceSwitcher = "";
  let deferredScopePickers = "";
  let topbar = "";
  let projectPicker = "";
  let overviewDao = "";
  let projectsDao = "";

  beforeAll(async () => {
    [layout, appShell, sidebar, mobileSidebarSheet, workspaceSwitcher, deferredScopePickers, topbar, projectPicker, overviewDao, projectsDao] = await Promise.all([
      readApp("app/app/layout.tsx"),
      readApp("components/app-shell/app-shell.tsx"),
      readApp("components/app-shell/sidebar.tsx"),
      readApp("components/app-shell/mobile-sidebar-sheet.tsx"),
      readApp("components/app-shell/sidebar-workspace-switcher.tsx"),
      readApp("components/app-shell/deferred-scope-pickers.tsx"),
      readApp("components/app-shell/topbar.tsx"),
      readApp("components/app-shell/topbar-project-picker.tsx"),
      readApp("lib/dao/control-plane-overview.ts"),
      readApp("lib/dao/projects.ts")
    ]);
  });

  it("loads workspaces and projects from the DAO layer before rendering the shell", () => {
    expect(layout).toContain("listWorkspaces()");
    expect(layout).toContain("listProjects({ workspaceId");
    expect(layout).toContain("HubQueryProvider");
    expect(layout).toContain("HubScopeProvider");
    expect(layout).toContain("workspaces={shellWorkspaces}");
    expect(layout).toContain("projects={shellProjects}");
  });

  it("does not import static demo data inside the interactive selectors", () => {
    expect(workspaceSwitcher).not.toContain("@/lib/control-plane-data");
    expect(projectPicker).not.toContain("@/lib/control-plane-data");
  });

  it("threads live workspace options from layout to the sidebar switcher", () => {
    expect(appShell).toContain("workspaces: ShellWorkspace[]");
    expect(sidebar).toContain("workspaces: ShellWorkspace[]");
    expect(sidebar).toContain("workspaces={workspaces}");
    expect(workspaceSwitcher).toContain("workspaces: ShellWorkspace[]");
  });

  it("threads live project options from layout to the topbar picker", () => {
    expect(appShell).toContain("projects: ShellProject[]");
    expect(appShell).toContain("ShellProjectsProvider");
    expect(topbar).toContain("projects: ShellProject[]");
    expect(topbar).toContain("DeferredTopbarProjectPicker");
    expect(topbar).toContain("projects={projects}");
    expect(projectPicker).toContain("projects: ShellProject[]");
  });

  it("lets the projects page reuse shell-loaded projects instead of refetching on mount", async () => {
    const projectsPage = await readApp("app/app/projects/page.tsx");
    expect(projectsPage).toContain("useShellProjects");
    expect(projectsPage).not.toContain("fetch(\"/api/projects\", { cache: \"no-store\" })");
  });

  it("persists selector changes in scope cookies and updates client scope without a router refresh", () => {
    expect(workspaceSwitcher).toContain("SCOPE_WORKSPACE_COOKIE");
    expect(workspaceSwitcher).toContain("SCOPE_PROJECT_COOKIE");
    expect(workspaceSwitcher).toContain("scope.setScope({ workspaceId: id, projectId: null })");
    expect(appShell).toContain("invalidateQueries({ queryKey: hubKeys.shell() })");
    expect(workspaceSwitcher).not.toContain("router.refresh()");
    expect(projectPicker).toContain("SCOPE_PROJECT_COOKIE");
    expect(projectPicker).toContain("scope.setScope({ projectId: id })");
    expect(projectPicker).not.toContain("router.refresh()");
  });

  it("keys project-bearing shell reads by workspace so cached rows cannot cross a scope switch", () => {
    expect(appShell).toContain("queryKey: hubKeys.shell(scope.workspaceId)");
    expect(appShell).toContain("initialWorkspaceId.current === scope.workspaceId ? initialShellData : undefined");
  });

  it("does not invalidate the projects dashboard from the shell (prevents the projects refetch loop)", async () => {
    // The Projects page syncs FROM dashboard("projects") into setProjects on every query.data
    // change; if the shell's setProjects re-invalidated that same query the page would refetch
    // forever (each envelope carries a fresh meta.generatedAt -> new query.data ref -> setProjects
    // -> invalidate ...). The shell must only refresh the picker via hubKeys.shell(); the Projects
    // page owns dashboard("projects") invalidation on real create/rename/delete.
    // NOTE: structural guard — the web suite renders via renderToString (no effects), so the loop
    // itself cannot be exercised here; this pins the source-level invariant instead.
    expect(appShell).not.toContain("hubKeys.dashboard");
    expect(appShell).toContain("invalidateQueries({ queryKey: hubKeys.shell() })");

    const projectsPage = await readApp("app/app/projects/page.tsx");
    expect(projectsPage).toContain('hubKeys.dashboard(queryScope, "projects")');
  });

  it("keeps the mobile-only sheet dialog out of the eager desktop sidebar chunk", () => {
    expect(sidebar).toContain("dynamic(");
    expect(sidebar).toContain("mobile-sidebar-sheet");
    expect(sidebar).not.toContain("@/components/ui/sheet");
  });

  it("keeps Radix scope dropdowns out of the eager app-shell chunks", () => {
    expect(topbar).not.toContain('import { TopbarProjectPicker } from "./topbar-project-picker"');
    expect(topbar).not.toContain('import { TopbarEnvPicker } from "./topbar-env-picker"');
    expect(sidebar).not.toContain('import { SidebarWorkspaceSwitcher } from "./sidebar-workspace-switcher"');
    expect(deferredScopePickers).toContain('import("./topbar-project-picker")');
    expect(deferredScopePickers).toContain('import("./topbar-env-picker")');
    expect(deferredScopePickers).toContain('import("./sidebar-workspace-switcher")');
    expect(deferredScopePickers).not.toContain("@/components/ui/dropdown-menu");
  });

  it("gives the mobile sidebar sheet an accessible title and description", () => {
    expect(mobileSidebarSheet).toContain("SheetTitle");
    expect(mobileSidebarSheet).toContain("SheetDescription");
    expect(mobileSidebarSheet).toContain("Hub navigation");
  });

  it("uses the request-scoped Supabase client for repeated shell read paths", () => {
    expect(overviewDao).toContain("getRequestDbClient");
    expect(overviewDao).not.toContain("getDbClient");
    expect(projectsDao).toContain("getRequestDbClient");
  });
});
