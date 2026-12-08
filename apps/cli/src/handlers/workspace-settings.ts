import { UnknownWorkspaceError } from "@serai/core";
import type { HubStore, UUID } from "@serai/core";

export function handleWorkspaceSettingsCommand(input: {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}): unknown {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = input;
  if (flags.allowHostExecution === undefined) {
    const workspace = runtimeStore.snapshot().workspaces.find((item) => item.id === workspaceId);
    if (!workspace) {
      throw new UnknownWorkspaceError(workspaceId, runtimeStore.snapshot().workspaces.map((item) => item.id));
    }
    return { workspaceId, settings: workspace.settings ?? {} };
  }

  const value = String(flags.allowHostExecution).toLowerCase();
  if (value !== "true" && value !== "false") {
    throw new Error("workspace-settings --allowHostExecution must be true or false.");
  }
  return runtimeStore.setWorkspaceHostExecution({
    workspaceId,
    projectId,
    actorId,
    allowHostExecution: value === "true"
  });
}
