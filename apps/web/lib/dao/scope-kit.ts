import type { ToolCallReceipt } from "@serai/core";
import { isUuid } from "../scope-refs";

export type DataReason = "no-supabase-env" | "explicit-demo";
export type DaoResult<T, ErrorExtra = {}> =
  | { kind: "demo"; reason: DataReason; data: T }
  | { kind: "ok"; data: T }
  | ({ kind: "error"; message: string } & ErrorExtra);

// Callers choose whether an absent project means all workspace rows or global rows only.
// Scope resolution normally supplies a UUID, but this is the final boundary before a value is
// interpolated into PostgREST filter syntax. Fail closed here if a caller violates that contract.
export function applyGlobalOrProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId: string | undefined,
  options: { unscoped: "all" | "global-only" }
): T {
  if (projectId) {
    if (!isUuid(projectId)) throw new Error("Project scope must be a valid UUID.");
    return query.or(`scope.eq.global,project_id.eq.${projectId}`);
  }
  return options.unscoped === "global-only" ? query.eq("scope", "global") : query;
}

export function ageMinutesFloor(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((Date.now() - parsed) / 60_000));
}

export function coerceReceiptStatus(value: unknown): ToolCallReceipt["status"] {
  if (value === "planned" || value === "blocked" || value === "executed" || value === "failed") return value;
  return "planned";
}
