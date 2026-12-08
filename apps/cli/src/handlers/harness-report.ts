import { readFileSync } from "node:fs";
import {
  ingestHarnessRunReportOnStore,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertRisk } from "../cli-validators.js";

export interface HarnessReportCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export function handleHarnessReportCommand(input: HarnessReportCommandInput): unknown {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const report = flags.reportPath
    ? readFileSync(String(flags.reportPath), "utf8")
    : flags.input
      ? String(flags.input)
      : flags.content
        ? String(flags.content)
        : undefined;
  if (!report) throw new Error("harness-report requires --reportPath, --input, or --content.");
  return ingestHarnessRunReportOnStore(runtimeStore, {
    report,
    idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
    riskLevel: flags.risk ? assertRisk(String(flags.risk)) : undefined,
    expectedWorkspaceId: workspaceId,
    expectedProjectId: projectId,
    expectedActorId: actorId,
    // P1.R5: forward loaded skills so the run outcome tunes the loaded-skill weight.
    loadedSkillNames: flags.loadedSkill ? String(flags.loadedSkill).split(",").map((item) => item.trim()).filter(Boolean) : undefined
  });
}
