// Response envelope contract for /api/dashboards/* (hub-warp-v1 contract file).
// Client-safe: types only.

export type DashboardMeta = {
  generatedAt: string;
  workspaceId: string;
  projectId?: string | null;
  responseBudget?: {
    encodedBytes: number;
    decodedBytes: number;
    tokenEstimate: number;
    serializeMs?: number;
    parseMs?: number;
  };
};

// Success body. `data` is the DAO dashboard payload, typed per-domain via type-only imports
// from lib/dao/* (types are erased at build; never runtime-import a DAO into client code).
export type DashboardEnvelope<T> = {
  data: T;
  meta: DashboardMeta;
};

// Error body — matches the existing app/api convention ({ error: string }) so DataStatePanel
// and dataStateFromErrorMessage keep working unchanged.
export type ApiErrorBody = {
  error: string;
};

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  return typeof value === "object" && value !== null && typeof (value as ApiErrorBody).error === "string";
}
