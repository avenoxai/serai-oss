import { cookies } from "next/headers";
import { AppShell } from "@/components/app-shell/app-shell";
import { WebVitals } from "@/components/performance/web-vitals";
import { HubScopeProvider } from "@/components/app-shell/hub-scope-context";
import { HubQueryProvider } from "@/components/providers/hub-query-provider";
import { LazyToaster } from "@/components/providers/lazy-toaster";
import { ThemeProvider } from "@/components/theme-provider";
import { listProjects } from "@/lib/dao/projects";
import { listWorkspaces } from "@/lib/dao/workspaces";
import { getLayoutShellData, layoutShellCacheKey } from "@/lib/layout-shell-cache";
import { getClaimsUserIdentity, getRequestDbClient } from "@/lib/request-context";
import {
  ENVIRONMENT_SCOPES,
  isEnvironmentScope,
  SCOPE_ENV_COOKIE,
  SCOPE_PROJECT_COOKIE,
  SCOPE_WORKSPACE_COOKIE
} from "@/lib/scope-cookies";

type ShellWorkspace = { id: string; name: string; slug: string };
type ShellProject = {
  id: string;
  workspaceId: string;
  ownerId: string;
  name: string;
  slug: string;
  createdAt: string;
};
type ShellData = { workspaces: ShellWorkspace[]; projects: ShellProject[] };

// The picker queries behind every layout render. Marked non-cacheable when either side
// errored or we are off the live backend, so a transient failure or demo render is never
// pinned for the TTL window.
async function loadShellData(workspaceId: string | null): Promise<{ value: ShellData; cacheable: boolean }> {
  const [workspaceResult, projectResult] = await Promise.all([
    listWorkspaces(),
    listProjects({ workspaceId: workspaceId ?? undefined })
  ]);
  // Only a hard error collapses the picker to an empty list. A demo result carries real rows
  // (mirror of listProjects), and discarding them left HubScopeProvider with no workspaceId, so
  // every scoped page refused with "Workspace scope is required." under the documented
  // SERAI_RUNTIME_MODE=demo path (FE-Q2).
  const workspaces = workspaceResult.kind === "error"
    ? []
    : workspaceResult.rows.map((workspace) => ({ id: workspace.id, name: workspace.name, slug: workspace.slug }));
  const projects = projectResult.kind === "error"
    ? []
    : projectResult.data.map((project) => ({
      id: project.id,
      workspaceId: project.workspaceId,
      ownerId: project.ownerId,
      name: project.name,
      slug: project.slug,
      createdAt: project.createdAt
    }));
  return {
    value: { workspaces, projects },
    cacheable: workspaceResult.kind === "ok" && projectResult.kind === "ok"
  };
}

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  const collapsed = cookieStore.get("serai_sidebar_collapsed")?.value === "1";
  const workspaceId = cookieStore.get(SCOPE_WORKSPACE_COOKIE)?.value ?? null;
  const projectId = cookieStore.get(SCOPE_PROJECT_COOKIE)?.value ?? null;
  const envCookie = cookieStore.get(SCOPE_ENV_COOKIE)?.value;
  const env = isEnvironmentScope(envCookie) ? envCookie : ENVIRONMENT_SCOPES[0];

  // Hard loads / refreshes within the TTL share one picker query flight per verified user +
  // scope cookies (see lib/layout-shell-cache.ts); soft navigations never re-run this layout
  // at all. Demo mode and logged-out renders skip the cache — their loaders are local/cheap
  // and their results must not occupy keyed entries.
  // Identity here is cosmetic (account menu + cache key), so the locally-verified
  // getClaims() identity suffices — the GoTrue /user round-trip stays at the DAO wall.
  const db = await getRequestDbClient();
  const identity = db.kind === "supabase" ? await getClaimsUserIdentity(db.client) : null;
  const shell = identity
    ? await getLayoutShellData(layoutShellCacheKey(identity.id, workspaceId, projectId), () => loadShellData(workspaceId))
    : (await loadShellData(workspaceId)).value;

  const shellWorkspaces = shell.workspaces;
  const shellProjects = shell.projects;

  return (
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      {/* Hub-only: instruments client route transitions + vitals. Lives here (not the root
          layout) so the marketing page never hydrates instrumentation it can't use. */}
      <WebVitals />
      <HubQueryProvider>
        <HubScopeProvider
          defaultWorkspaceId={workspaceId}
          defaultProjectId={projectId}
          workspaceIds={shellWorkspaces.map((workspace) => workspace.id)}
        >
          <AppShell
            defaultCollapsed={collapsed}
            defaultWorkspaceId={workspaceId}
            defaultProjectId={projectId}
            defaultEnv={env}
            workspaces={shellWorkspaces}
            projects={shellProjects}
            initialIdentity={identity ? { email: identity.email, seed: identity.seed } : null}
          >
            {children}
          </AppShell>
        </HubScopeProvider>
      </HubQueryProvider>
      <LazyToaster richColors position="top-right" closeButton />
    </ThemeProvider>
  );
}
