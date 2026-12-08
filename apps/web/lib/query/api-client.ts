import type { DashboardDomain, HubScopeKey } from "./keys";
import type { DashboardEnvelope } from "./types";
import { isApiErrorBody } from "./types";

export type DashboardParams = Record<string, string | number | null | undefined>;

export class HubApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HubApiError";
    this.status = status;
  }
}

function appendDashboardParams(searchParams: URLSearchParams, params?: DashboardParams): void {
  if (!params) return;
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    if (value === undefined || value === null) continue;
    searchParams.set(key, String(value));
  }
}

function dashboardUrl(domain: DashboardDomain, scope: HubScopeKey, params?: DashboardParams): string {
  const searchParams = new URLSearchParams();
  searchParams.set("workspaceId", scope.workspaceId);
  if (scope.projectId) searchParams.set("projectId", scope.projectId);
  appendDashboardParams(searchParams, params);
  return `/api/dashboards/${domain}?${searchParams.toString()}`;
}

async function readJson(response: Response): Promise<{ body: unknown; encodedBytes: number; parseMs: number }> {
  const text = await response.text();
  const parseStart = performance.now();
  try {
    return { body: JSON.parse(text), encodedBytes: new TextEncoder().encode(text).length, parseMs: performance.now() - parseStart };
  } catch {
    return { body: null, encodedBytes: new TextEncoder().encode(text).length, parseMs: performance.now() - parseStart };
  }
}

function isDashboardEnvelope<T>(body: unknown): body is DashboardEnvelope<T> {
  return typeof body === "object" && body !== null && "data" in body && "meta" in body;
}

export async function fetchDashboard<T>(
  domain: DashboardDomain,
  scope: HubScopeKey,
  params?: DashboardParams
): Promise<DashboardEnvelope<T>> {
  const response = await fetch(dashboardUrl(domain, scope, params), {
    cache: "no-store",
    credentials: "same-origin"
  });
  const { body, encodedBytes, parseMs } = await readJson(response);

  if (!response.ok) {
    const message = isApiErrorBody(body) ? body.error : `Dashboard request failed with status ${response.status}`;
    throw new HubApiError(response.status, message);
  }

  if (!isDashboardEnvelope<T>(body)) {
    throw new HubApiError(response.status, "Malformed dashboard response");
  }

  body.meta.responseBudget = {
    ...(body.meta.responseBudget ?? { decodedBytes: encodedBytes, tokenEstimate: Math.ceil(encodedBytes / 4) }),
    encodedBytes,
    parseMs
  };
  return body;
}

export const dashboardApiForTests = {
  dashboardUrl
};
