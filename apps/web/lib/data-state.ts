export type DataStateKind =
  | "loading"
  | "empty"
  | "unauthorized"
  | "forbidden"
  | "error"
  | "stale"
  | "demo"
  | "live";

export type DataState = {
  kind: DataStateKind;
  message: string;
  details?: string;
};

export function dataStateFromErrorMessage(message: string): DataState {
  const normalized = message.toLowerCase();
  if (normalized.includes("authentication required")) {
    return {
      kind: "unauthorized",
      message: "Authentication required.",
      details: message
    };
  }
  if (
    normalized.includes("access") ||
    normalized.includes("permission") ||
    normalized.includes("forbidden")
  ) {
    return {
      kind: "forbidden",
      message: "Access denied.",
      details: message
    };
  }
  return {
    kind: "error",
    message: "Live data unavailable.",
    details: message
  };
}

export function dataStateFromThrown(error: unknown): DataState {
  if (
    error &&
    typeof error === "object" &&
    "kind" in error &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return error as DataState;
  }
  return dataStateFromErrorMessage(error instanceof Error ? error.message : String(error));
}
