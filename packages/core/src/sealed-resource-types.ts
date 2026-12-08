export const HUB_INTERNAL_SEALED_RESOURCE_TYPE = {
  workspaceSecret: "workspace-secret",
  toolInvocationReplay: "tool-invocation-replay",
  hostCommandTicket: "host-command-ticket-v0",
  hostCommandResult: "host-command-result-v0"
} as const;

export const HUB_INTERNAL_SEALED_RESOURCE_TYPES: ReadonlySet<string> = new Set(
  Object.values(HUB_INTERNAL_SEALED_RESOURCE_TYPE)
);

export function isHubInternalSealedResourceType(type: unknown): boolean {
  return typeof type === "string" && HUB_INTERNAL_SEALED_RESOURCE_TYPES.has(type);
}
