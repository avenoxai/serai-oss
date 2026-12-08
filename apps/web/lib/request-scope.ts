import { cookies } from "next/headers";
import { SCOPE_PROJECT_COOKIE, SCOPE_WORKSPACE_COOKIE } from "./scope-cookies";

export type ActiveScopeInput = {
  workspaceId?: string;
  projectId?: string;
};

function decodeCookieValue(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cookieValue(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rawValue] = part.trim().split("=");
    if (rawName !== name) continue;
    const value = rawValue.join("=").trim();
    return value ? decodeCookieValue(value) : undefined;
  }
  return undefined;
}

export function scopeFromCookieHeader(cookieHeader: string | null): ActiveScopeInput {
  return {
    workspaceId: cookieValue(cookieHeader, SCOPE_WORKSPACE_COOKIE),
    projectId: cookieValue(cookieHeader, SCOPE_PROJECT_COOKIE)
  };
}

export function scopeFromRequest(request: Request): ActiveScopeInput {
  const url = new URL(request.url);
  const cookies = scopeFromCookieHeader(request.headers.get("cookie"));
  return {
    workspaceId: url.searchParams.get("workspaceId") ?? cookies.workspaceId,
    projectId: url.searchParams.get("projectId") ?? cookies.projectId
  };
}

export async function scopeFromServerCookies(): Promise<ActiveScopeInput> {
  const cookieStore = await cookies();
  return {
    workspaceId: cookieStore.get(SCOPE_WORKSPACE_COOKIE)?.value,
    projectId: cookieStore.get(SCOPE_PROJECT_COOKIE)?.value
  };
}
