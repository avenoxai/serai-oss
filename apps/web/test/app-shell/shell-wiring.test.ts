import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { HubSyncStatusIndicator, syncStatusView } from "../../components/app-shell/sidebar-status-card";
import { fetchShellData, shellDataFromApi } from "../../components/app-shell/shell-data";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) }
  });
}

describe("shell provider wiring", () => {
  it("mounts query, scope, and live-sync wiring exactly at the app shell boundary", async () => {
    const [layout, appShell] = await Promise.all([
      readApp("app/app/layout.tsx"),
      readApp("components/app-shell/app-shell.tsx")
    ]);

    expect(layout).toContain("<HubQueryProvider>");
    expect(layout).toContain("<HubScopeProvider");
    expect(layout).toContain("workspaceIds={shellWorkspaces.map((workspace) => workspace.id)}");
    expect(appShell).toContain("queryKey: hubKeys.shell(scope.workspaceId)");
    expect(appShell).toContain("<HubSyncMount onStatusChange={setSyncStatus} />");
  });

  it("keeps scope switches client-side and avoids router refresh", async () => {
    const [workspaceSwitcher, projectPicker] = await Promise.all([
      readApp("components/app-shell/sidebar-workspace-switcher.tsx"),
      readApp("components/app-shell/topbar-project-picker.tsx")
    ]);

    expect(workspaceSwitcher).toContain("scope.setScope({ workspaceId: id, projectId: null })");
    expect(workspaceSwitcher).toContain("writeScopeCookie(SCOPE_WORKSPACE_COOKIE, id)");
    expect(workspaceSwitcher).toContain("writeScopeCookie(SCOPE_PROJECT_COOKIE, \"\")");
    expect(workspaceSwitcher).not.toContain("invalidateQueries");
    expect(workspaceSwitcher).not.toContain("useRouter");
    expect(workspaceSwitcher).not.toContain("router.refresh");
    expect(projectPicker).toContain("scope.setScope({ projectId: id })");
    expect(projectPicker).toContain("writeScopeCookie(SCOPE_PROJECT_COOKIE, id)");
    expect(projectPicker).not.toContain("useRouter");
    expect(projectPicker).not.toContain("router.refresh");
  });

  it("invalidates only the shell key when project context mutates (the page owns the projects dashboard)", async () => {
    const appShell = await readApp("components/app-shell/app-shell.tsx");

    expect(appShell).toContain("invalidateQueries({ queryKey: hubKeys.shell() })");
    // The shell must NOT re-invalidate the projects dashboard: the Projects page syncs FROM that
    // query into setProjects on every change, so re-invalidating it would refetch forever. The
    // page owns dashboard("projects") invalidation on real create/rename/delete.
    expect(appShell).not.toContain("hubKeys.dashboard");
  });
});

describe("shell data client fetch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches workspace and scoped project picker data from the existing routes", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/workspaces")) {
        return jsonResponse({ kind: "ok", rows: [{ id: "ws-1", name: "Alpha", slug: "alpha" }] });
      }
      if (url === "/api/projects?limit=200&workspaceId=ws-1") {
        return jsonResponse({ data: { source: "demo", projects: [{ id: "proj-1", name: "Core", slug: "core" }] } });
      }
      return jsonResponse({ error: "unexpected URL" }, { status: 500 });
    });

    await expect(fetchShellData("ws-1")).resolves.toEqual({
      workspaces: [{ id: "ws-1", name: "Alpha", slug: "alpha" }],
      projects: [{ id: "proj-1", name: "Core", slug: "core" }]
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/workspaces?limit=200", { cache: "no-store", credentials: "same-origin" });
    expect(fetchMock).toHaveBeenCalledWith("/api/projects?limit=200&workspaceId=ws-1", {
      cache: "no-store",
      credentials: "same-origin"
    });
  });

  it("surfaces auth failures from picker routes", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).startsWith("/api/workspaces")) {
        return jsonResponse({ kind: "error", message: "Authentication required.", status: 401 }, { status: 401 });
      }
      return jsonResponse({ data: { projects: [] } });
    });

    await expect(fetchShellData("ws-1")).rejects.toThrow(/Authentication required/);
  });

  it("rejects malformed project payloads before mutating picker state", () => {
    expect(() => shellDataFromApi({ kind: "ok", rows: [] }, { data: { projects: null } })).toThrow(/Malformed projects/);
  });
});

describe("hub sync status indicator", () => {
  it.each([
    ["live", "Live"],
    ["degraded", "Reconnecting"],
    ["unavailable", "Offline"]
  ] as const)("renders %s as %s", (status, label) => {
    expect(syncStatusView(status).label).toBe(label);
    const html = renderToStaticMarkup(createElement(HubSyncStatusIndicator, { status }));
    expect(html).toContain(label);
    expect(html).toContain(`Hub sync: ${label}`);
  });
});
