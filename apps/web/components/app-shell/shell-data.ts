"use client";

import type { ShellProject } from "./shell-projects-context";

export type ShellWorkspace = { id: string; name: string; slug: string };
export type ShellData = { workspaces: ShellWorkspace[]; projects: ShellProject[] };

type WorkspaceApiBody =
  | { kind: "ok"; rows: Array<ShellWorkspace & { ownerId?: string; createdAt?: string }> }
  | { kind: "demo"; reason: string }
  | { kind: "error"; message: string; status?: number };

type ProjectsApiBody = {
  data?: {
    projects?: ShellProject[];
  };
  error?: string;
};

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function apiMessage(body: unknown, fallback: string): string {
  if (typeof body === "object" && body !== null) {
    const message = (body as { message?: unknown; error?: unknown }).message ?? (body as { error?: unknown }).error;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return fallback;
}

export function shellDataFromApi(workspacesBody: unknown, projectsBody: unknown): ShellData {
  const workspaceResult = workspacesBody as Partial<WorkspaceApiBody>;
  const projectResult = projectsBody as ProjectsApiBody;
  const workspaces = workspaceResult.kind === "ok" && Array.isArray(workspaceResult.rows)
    ? workspaceResult.rows.map((workspace) => ({ id: workspace.id, name: workspace.name, slug: workspace.slug }))
    : [];
  const projects = Array.isArray(projectResult.data?.projects) ? projectResult.data.projects : null;

  if (!projects) {
    throw new Error("Malformed projects response");
  }

  return { workspaces, projects };
}

export async function fetchShellData(workspaceId: string | null): Promise<ShellData> {
  const projectParams = new URLSearchParams({ limit: "200" });
  if (workspaceId) projectParams.set("workspaceId", workspaceId);
  const [workspacesResponse, projectsResponse] = await Promise.all([
    fetch("/api/workspaces?limit=200", { cache: "no-store", credentials: "same-origin" }),
    fetch(`/api/projects?${projectParams.toString()}`, { cache: "no-store", credentials: "same-origin" })
  ]);
  const [workspacesBody, projectsBody] = await Promise.all([
    readJson(workspacesResponse),
    readJson(projectsResponse)
  ]);

  if (!workspacesResponse.ok) {
    throw new Error(apiMessage(workspacesBody, `Workspace request failed with status ${workspacesResponse.status}`));
  }
  if (!projectsResponse.ok) {
    throw new Error(apiMessage(projectsBody, `Projects request failed with status ${projectsResponse.status}`));
  }

  return shellDataFromApi(workspacesBody, projectsBody);
}
