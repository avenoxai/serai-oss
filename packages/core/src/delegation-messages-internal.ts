import type {
  DelegationMessage,
  DelegationMessageStatus,
  ResourceScope,
  UUID
} from "./types.js";

export function inScope(
  resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope },
  input: { workspaceId: UUID; projectId?: UUID }
): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

export function effectiveStatus(
  message: DelegationMessage,
  nowMs?: number
): DelegationMessageStatus {
  if (
    message.status === "pending" &&
    message.kind === "question" &&
    nowMs !== undefined &&
    message.expiresAt &&
    Date.parse(message.expiresAt) <= nowMs
  ) {
    return "expired";
  }
  return message.status;
}
