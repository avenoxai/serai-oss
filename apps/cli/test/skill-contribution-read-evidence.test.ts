import { afterEach, describe, expect, it, vi } from "vitest";

import {
  computeCanonicalKey,
  createDemoDataset,
  createSkillCandidate,
  incrementSkillUsage,
  InMemoryHubStore,
  SkillContributionReadRequiredError,
  type ImportSurface
} from "@serai/core";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const TARGET_SKILL_ID = "skill_cli_contribution_target";
const SESSION_ID = "session_cli_contribution_read";

afterEach(() => {
  vi.useRealTimers();
});

function fixture() {
  const dataset = createDemoDataset();
  const target = createSkillCandidate({
    id: TARGET_SKILL_ID,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    name: "CLI Release Verification",
    description: "Verify a release from the CLI.",
    triggerReason: "Repeated CLI release workflow.",
    status: "active"
  });
  const canonicalKey = computeCanonicalKey({
    name: target.name,
    triggerReason: target.triggerReason
  });
  dataset.skills.push(target);
  dataset.resourceContributors.push({
    id: "contributor_cli_release_verification",
    workspaceId: WORKSPACE_ID,
    resourceKind: "skill",
    resourceId: target.id,
    canonicalKey,
    contributorOwnerId: "user_avenox",
    contributorActorId: ACTOR_ID,
    contentHash: "content_existing",
    contributionKind: "author",
    sourceReceiptIds: [],
    createdAt: "2026-08-01T09:00:00.000Z"
  });
  return { dataset, runtimeStore: new InMemoryHubStore(dataset, { clone: false }) };
}

function commandInput(runtimeStore: InMemoryHubStore): SkillsCommandInput {
  return {
    command: "record-contribution",
    flags: {
      name: "CLI Release Verification",
      content: "Updated CLI release procedure.",
      triggerReason: "Repeated CLI release workflow.",
      resourceId: "skill_cli_contribution_proposal",
      parentVersion: "version_cli_existing",
      session: SESSION_ID
    },
    runtimeStore,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    argv: [],
    requireActorForCommand: (actorId) => actorId,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined
  };
}

describe("record-contribution CLI read evidence", () => {
  it("rejects an unread target through the direct CLI handler", async () => {
    const { runtimeStore } = fixture();

    await expect(handleSkillsCommand(commandInput(runtimeStore))).rejects.toThrow(SkillContributionReadRequiredError);
    await expect(handleSkillsCommand(commandInput(runtimeStore))).rejects.toThrow(
      /Refusing to update "CLI Release Verification" \(skill_cli_contribution_target\) without read evidence/
    );
  });

  it("accepts a same-session read threaded from the CLI --session flag", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-08-13T10:00:00.000Z"));
    const { dataset, runtimeStore } = fixture();
    incrementSkillUsage({
      dataset,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      skillIds: [TARGET_SKILL_ID],
      counter: "view",
      viewEvidence: { actorId: ACTOR_ID, sessionId: SESSION_ID },
      now: new Date().toISOString()
    });
    vi.setSystemTime(new Date("2026-08-13T10:00:00.000Z"));

    const result = await handleSkillsCommand(commandInput(runtimeStore)) as {
      resolution: { action: string; targetResourceId: string };
    };

    expect(result.resolution).toMatchObject({
      action: "variant",
      targetResourceId: TARGET_SKILL_ID
    });
  });
});
