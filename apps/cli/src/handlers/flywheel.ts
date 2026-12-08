import { reconcileFlywheelOnStore, resolveActorAccess } from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import { handleRunsCommand, type RunsCommandInput } from "./runs.js";

export type FlywheelCommandInput = RunsCommandInput;

export async function handleFlywheelCommand(input: FlywheelCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const surface = assertSurface(String(flags.surface));
  const assertWriteAccess = () => {
    const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
    if (!access.permissions.includes("write")) {
      throw new Error(`Actor ${actorId} requires write permission to execute ${command}.`);
    }
  };

  if (command === "reconcile-delegation") {
    if (flags.apply === true && flags.dryRun === true) {
      throw new Error("reconcile-delegation accepts either --apply or --dryRun, not both.");
    }
    if (flags.apply === true) assertWriteAccess();
    return reconcileFlywheelOnStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      surface,
      apply: flags.apply === true
    });
  }

  if (command === "runs:reap") {
    if (flags.dryRun !== true) assertWriteAccess();
    const runs = await handleRunsCommand(input);
    const reconciliation = reconcileFlywheelOnStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      surface,
      apply: flags.dryRun !== true
    });
    return typeof runs === "object" && runs !== null && !Array.isArray(runs)
      ? { ...runs, reconciliation }
      : { runs, reconciliation };
  }

  throw new Error(`Unsupported flywheel command: ${command}`);
}
