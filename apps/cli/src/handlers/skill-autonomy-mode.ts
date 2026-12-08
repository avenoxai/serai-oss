import {
  applyWorkspaceSkillAutonomyModeOnStore,
  assertSkillAutonomyMode,
  type HubStore,
  type UUID
} from "@serai/core";

export interface SkillAutonomyModeCommandInput {
  command: string;
  argv: readonly string[];
  runtimeStore: HubStore;
  workspaceId: UUID;
  actorId?: string;
  requireActorForCommand: (actorId: string, command: string) => string;
}

function positionalMode(argv: readonly string[]): string | undefined {
  return argv[1] && !argv[1].startsWith("--") ? String(argv[1]) : undefined;
}

/**
 * `hub skill-autonomy-mode <off|recommend|auto_bounded>` — the CLI-side governed mutation for
 * a workspace's `settings.skillForge.autonomyMode`, symmetric to the web gardener-settings
 * PATCH. Validation lives in core (assertSkillAutonomyMode); the write + receipt live in
 * applyWorkspaceSkillAutonomyModeOnStore. The outer run() flushes the runtime store.
 */
export function handleSkillAutonomyModeCommand(input: SkillAutonomyModeCommandInput): unknown {
  const raw = positionalMode(input.argv);
  if (raw === undefined) {
    throw new Error("skill-autonomy-mode requires a mode: off, recommend, or auto_bounded.");
  }
  // Validate first so a bad mode fails before we require an actor / touch the store.
  const mode = assertSkillAutonomyMode(raw);
  const actorId = input.requireActorForCommand(input.actorId ?? "", input.command);
  const result = applyWorkspaceSkillAutonomyModeOnStore(input.runtimeStore, {
    workspaceId: input.workspaceId,
    actorId,
    mode
  });
  return {
    autonomyMode: result.autonomyMode,
    previousMode: result.previousMode,
    workspaceId: input.workspaceId,
    receiptId: result.receipt.id
  };
}
