import {
  applyWorkspaceSkillCloseoutEnforcementOnStore,
  assertSkillCloseoutEnforcementMode,
  type HubStore,
  type UUID
} from "@serai/core";

export interface SkillCloseoutEnforcementCommandInput {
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
 * `hub skill-closeout-enforcement <off|remind|block_once>` — the CLI-side governed mutation for
 * a workspace's `settings.skillForge.closeoutEnforcement` (D9), symmetric to skill-autonomy-mode.
 * Validation lives in core (assertSkillCloseoutEnforcementMode); the write + receipt live in
 * applyWorkspaceSkillCloseoutEnforcementOnStore. The outer run() flushes the runtime store.
 */
export function handleSkillCloseoutEnforcementCommand(input: SkillCloseoutEnforcementCommandInput): unknown {
  const raw = positionalMode(input.argv);
  if (raw === undefined) {
    throw new Error("skill-closeout-enforcement requires a mode: off, remind, or block_once.");
  }
  // Validate first so a bad mode fails before we require an actor / touch the store.
  const mode = assertSkillCloseoutEnforcementMode(raw);
  const actorId = input.requireActorForCommand(input.actorId ?? "", input.command);
  const result = applyWorkspaceSkillCloseoutEnforcementOnStore(input.runtimeStore, {
    workspaceId: input.workspaceId,
    actorId,
    mode
  });
  return {
    closeoutEnforcement: result.closeoutEnforcement,
    previousMode: result.previousMode,
    workspaceId: input.workspaceId,
    receiptId: result.receipt.id
  };
}
