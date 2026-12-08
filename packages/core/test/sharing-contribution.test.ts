import { describe, expect, it } from "vitest";
import {
  computeCanonicalKey,
  resolveSkillContribution
} from "../src/sharing/contribution.js";
import type { ResourceContributor } from "../src/types.js";

const base = {
  workspaceId: "ws_demo",
  proposedResourceId: "skill_proposed",
  canonicalKey: "canonical_a",
  contentHash: "hash_new",
  contributorOwnerId: "owner_a",
  contributorActorId: "agent_codex",
  sourceReceiptIds: ["receipt_a"],
  now: "2026-06-22T10:00:00.000Z"
};

function contributor(overrides: Partial<ResourceContributor> = {}): ResourceContributor {
  return {
    id: "contributor_existing",
    workspaceId: "ws_demo",
    resourceKind: "skill",
    resourceId: "skill_existing",
    canonicalKey: "canonical_a",
    contributorOwnerId: "owner_existing",
    contributorActorId: "agent_existing",
    contentHash: "hash_existing",
    contributionKind: "author",
    sourceReceiptIds: ["receipt_existing"],
    createdAt: "2026-06-21T10:00:00.000Z",
    ...overrides
  };
}

describe("computeCanonicalKey", () => {
  it("normalizes name, trigger text, and unordered list inputs into a stable key", () => {
    const first = computeCanonicalKey({
      name: "Deploy Helper",
      triggerReason: "  Need   SAFE Deploy  ",
      toolSequence: [" github.push ", "hub.context"],
      compatibility: ["Codex", " MCP "],
      supportFiles: ["scripts/run.sh", " references/checklist.md "]
    });
    const second = computeCanonicalKey({
      name: "deploy helper",
      triggerReason: "need safe deploy",
      toolSequence: ["hub.context", "github.push"],
      compatibility: ["mcp", "codex"],
      supportFiles: ["references/checklist.md", "scripts/run.sh"]
    });

    expect(first).toBe(second);
    expect(computeCanonicalKey({ name: "Different Helper", triggerReason: "need safe deploy" })).not.toBe(first);
  });
});

describe("resolveSkillContribution", () => {
  it("attaches exact content matches and creates variants for same canonical key with different content", () => {
    const exact = resolveSkillContribution({
      ...base,
      contentHash: "hash_existing",
      existingContributors: [contributor()]
    });
    expect(exact).toMatchObject({
      action: "attach",
      targetResourceId: "skill_existing",
      contributor: {
        workspaceId: "ws_demo",
        resourceKind: "skill",
        resourceId: "skill_existing",
        canonicalKey: "canonical_a",
        contentHash: "hash_existing",
        contributionKind: "author",
        sourceReceiptIds: ["receipt_a"],
        createdAt: "2026-06-22T10:00:00.000Z"
      }
    });

    const variant = resolveSkillContribution({
      ...base,
      parentVersionId: "version_parent",
      existingContributors: [contributor()]
    });
    expect(variant).toMatchObject({
      action: "variant",
      targetResourceId: "skill_existing",
      contributor: {
        resourceId: "skill_existing",
        contentHash: "hash_new",
        parentVersionId: "version_parent",
        contributionKind: "variant"
      }
    });
  });

  it("uses embedding similarity for duplicate attach and merge-review decisions", () => {
    const duplicate = resolveSkillContribution({
      ...base,
      canonicalKey: "canonical_new",
      existingContributors: [],
      embedding: [1, 0],
      candidateEmbeddings: [{ resourceId: "skill_duplicate", embedding: [1, 0] }],
      duplicateThreshold: 0.95,
      mergeThreshold: 0.5
    });
    expect(duplicate).toMatchObject({
      action: "attach",
      targetResourceId: "skill_duplicate",
      similarity: 1,
      contributor: {
        resourceId: "skill_duplicate",
        contributionKind: "author"
      }
    });

    const mergeReview = resolveSkillContribution({
      ...base,
      canonicalKey: "canonical_new",
      existingContributors: [],
      embedding: [1, 0],
      candidateEmbeddings: [{ resourceId: "skill_merge_candidate", embedding: [0.6, 0.8] }],
      duplicateThreshold: 0.95,
      mergeThreshold: 0.5
    });
    expect(mergeReview).toMatchObject({
      action: "merge-review",
      targetResourceId: "skill_merge_candidate",
      similarity: 0.6,
      contributor: {
        resourceId: "skill_merge_candidate",
        contributionKind: "merge"
      }
    });
  });

  it("creates a new umbrella when no existing contributor or candidate clears thresholds", () => {
    const result = resolveSkillContribution({
      ...base,
      canonicalKey: "canonical_new",
      existingContributors: [contributor({ workspaceId: "ws_other" })],
      embedding: [1, 0],
      candidateEmbeddings: [{ resourceId: "skill_low_similarity", embedding: [0, 1] }],
      duplicateThreshold: 0.95,
      mergeThreshold: 0.5
    });

    expect(result).toMatchObject({
      action: "new-umbrella",
      targetResourceId: "skill_proposed",
      contributor: {
        workspaceId: "ws_demo",
        resourceKind: "skill",
        resourceId: "skill_proposed",
        canonicalKey: "canonical_new",
        contributionKind: "author",
        sourceReceiptIds: ["receipt_a"]
      }
    });
  });
});
