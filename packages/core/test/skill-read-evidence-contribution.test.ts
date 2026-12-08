import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { computeCanonicalKey, SkillContributionReadRequiredError } from "../src/sharing.js";
import { incrementSkillUsage } from "../src/skill-forge.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const TARGET_SKILL_ID = "skill_contribution_target";
const SESSION_ID = "session_contribution_read";

afterEach(() => {
  vi.useRealTimers();
});

function contributionFixture(): { dataset: HubDataset; canonicalKey: string } {
  const dataset = createDemoDataset();
  const target = createSkillCandidate({
    id: TARGET_SKILL_ID,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    name: "Existing Release Verification",
    description: "Verify a release before promotion.",
    triggerReason: "Repeated release verification workflow.",
    status: "active",
    draftContent: "# Existing Release Verification\n\nRead before contributing."
  });
  const canonicalKey = computeCanonicalKey({
    name: target.name,
    triggerReason: target.triggerReason
  });
  dataset.skills.push(target);
  dataset.resourceContributors.push({
    id: "contributor_existing_release_verification",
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
  return { dataset, canonicalKey };
}

function recordContribution(store: InMemoryHubStore, canonicalKey: string) {
  return store.recordSkillContribution({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    proposedResourceId: "skill_contribution_proposal",
    canonicalKey,
    contentHash: "content_updated",
    parentVersionId: "version_existing",
    sessionId: SESSION_ID,
    now: "2026-08-13T10:00:00.000Z",
    enforceTargetReadEvidence: true
  });
}

describe("recordSkillContribution — read-before-write", () => {
  it("rejects an update without target-skill read evidence and leaves no write side effects", () => {
    const { dataset, canonicalKey } = contributionFixture();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const contributorCount = dataset.resourceContributors.length;
    const receiptCount = dataset.receipts.length;

    expect(() => recordContribution(store, canonicalKey)).toThrow(SkillContributionReadRequiredError);
    expect(() => recordContribution(store, canonicalKey)).toThrow(
      /Refusing to update "Existing Release Verification" \(skill_contribution_target\) without read evidence\. Read that skill first via hub_get_skill \/ hub skill-get, then re-call hub_record_skill_contribution\./
    );
    expect(dataset.resourceContributors).toHaveLength(contributorCount);
    expect(dataset.receipts).toHaveLength(receiptCount);
  });

  it("accepts the update after a same-session read even outside the recency window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-08-13T10:00:00.000Z"));
    const { dataset, canonicalKey } = contributionFixture();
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
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = recordContribution(store, canonicalKey);

    expect(result.resolution).toMatchObject({
      action: "variant",
      targetResourceId: TARGET_SKILL_ID
    });
    expect(result.receipt).toMatchObject({
      toolName: "hub_record_skill_contribution",
      status: "executed"
    });
    expect(dataset.resourceContributors.at(-1)).toMatchObject({
      resourceId: TARGET_SKILL_ID,
      contributionKind: "variant",
      contributorActorId: ACTOR_ID
    });
  });
});
