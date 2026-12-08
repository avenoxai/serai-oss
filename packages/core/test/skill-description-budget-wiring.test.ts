import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { computeCanonicalKey, SkillDescriptionBudgetError } from "../src/sharing.js";
import {
  SKILL_DESCRIPTION_HARD_CAP_CHARACTERS,
  SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS
} from "../src/skill-forge/validation.js";
import { skillHintDescription, SKILL_HINT_DESCRIPTION_MAX_CHARS } from "../src/context/skill-hints.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HubDataset } from "../src/types.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const TARGET_SKILL_ID = "skill_description_budget_target";

const SOFT = SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS;
const HARD = SKILL_DESCRIPTION_HARD_CAP_CHARACTERS;

function descriptionWithLength(length: number): string {
  const value = "a ".repeat(Math.ceil(length / 2)).slice(0, length);
  return value.endsWith(" ") ? `${value.slice(0, -1)}a` : value;
}

function contributionFixture(storedDescription: string): { dataset: HubDataset; canonicalKey: string } {
  const dataset = createDemoDataset();
  const target = createSkillCandidate({
    id: TARGET_SKILL_ID,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    name: "Existing Budget Target",
    description: storedDescription,
    triggerReason: "Description budget seam fixture.",
    status: "active",
    draftContent: "# Existing Budget Target\n\nSeam fixture."
  });
  const canonicalKey = computeCanonicalKey({ name: target.name, triggerReason: target.triggerReason });
  dataset.skills.push(target);
  dataset.resourceContributors.push({
    id: "contributor_existing_budget_target",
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

function contribute(store: InMemoryHubStore, canonicalKey: string, description: string | undefined) {
  return store.recordSkillContribution({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    proposedResourceId: "skill_description_budget_proposal",
    canonicalKey,
    contentHash: "content_updated",
    description,
    now: "2026-08-15T10:00:00.000Z"
  });
}

describe("recordSkillContribution — description budget", () => {
  it("rejects a contribution that grows a compliant stored description past the hard cap, with no write side effects", () => {
    const { dataset, canonicalKey } = contributionFixture(descriptionWithLength(SOFT - 20));
    const store = new InMemoryHubStore(dataset, { clone: false });
    const contributorCount = dataset.resourceContributors.length;
    const receiptCount = dataset.receipts.length;

    expect(() => contribute(store, canonicalKey, descriptionWithLength(HARD + 1))).toThrow(SkillDescriptionBudgetError);
    expect(() => contribute(store, canonicalKey, descriptionWithLength(HARD + 1))).toThrow(
      new RegExp(`Skill description exceeds the ${HARD}-character hard cap \\(${HARD + 1}\\)\\.`)
    );
    expect(dataset.resourceContributors).toHaveLength(contributorCount);
    expect(dataset.receipts).toHaveLength(receiptCount);
  });

  it("resolves the previous description from the stored row, not from the contribution input", () => {
    const overCap = descriptionWithLength(HARD + 40);
    const grandfathered = contributionFixture(overCap);
    const grandfatheredStore = new InMemoryHubStore(grandfathered.dataset, { clone: false });
    const shrunk = descriptionWithLength(HARD + 10);

    const allowed = contribute(grandfatheredStore, grandfathered.canonicalKey, shrunk);

    expect(allowed.descriptionBudget).toMatchObject({
      status: "warn",
      characters: HARD + 10,
      previousCharacters: HARD + 40,
      grandfathered: true
    });
    expect(allowed.receipt.metadata).toMatchObject({
      descriptionBudget: { status: "warn", grandfathered: true, hardCapCharacters: HARD }
    });

    // Identical write, but the stored row is short: the same text is now growth past the cap.
    const compliant = contributionFixture(descriptionWithLength(SOFT - 20));
    const compliantStore = new InMemoryHubStore(compliant.dataset, { clone: false });

    expect(() => contribute(compliantStore, compliant.canonicalKey, shrunk)).toThrow(SkillDescriptionBudgetError);
  });

  it("rejects a brand-new over-cap description and accepts one in the warn tier", () => {
    const { dataset } = contributionFixture(descriptionWithLength(SOFT - 20));
    const store = new InMemoryHubStore(dataset, { clone: false });
    const unknownKey = computeCanonicalKey({ name: "Brand New Budget Skill", triggerReason: "Fresh umbrella." });

    expect(() => contribute(store, unknownKey, descriptionWithLength(HARD + 1))).toThrow(SkillDescriptionBudgetError);

    const accepted = contribute(store, unknownKey, descriptionWithLength(SOFT + 1));

    expect(accepted.resolution.action).toBe("new-umbrella");
    expect(accepted.descriptionBudget).toMatchObject({ status: "warn", characters: SOFT + 1, grandfathered: false });
    expect(accepted.descriptionBudget).not.toHaveProperty("previousCharacters");
    expect(accepted.receipt.id).toBeTruthy();
  });

  it("accepts a compliant description silently and leaves description-free contributions unevaluated", () => {
    const { dataset, canonicalKey } = contributionFixture(descriptionWithLength(SOFT - 20));
    const store = new InMemoryHubStore(dataset, { clone: false });

    const compliant = contribute(store, canonicalKey, descriptionWithLength(SOFT));
    expect(compliant.descriptionBudget).toMatchObject({ status: "ok" });
    expect(compliant.receipt.metadata?.descriptionBudget).toBeUndefined();

    const withoutDescription = contribute(store, canonicalKey, undefined);
    expect(withoutDescription.descriptionBudget).toBeUndefined();
    expect(withoutDescription.receipt.id).toBeTruthy();
  });
});

// The governed MCP/native route reaches the SAME orchestrator the CLI route calls, but only if
// the closed catalog schema advertises `description`. These cases pin both halves: the field is
// admitted at the router boundary, and the budget still refuses an over-cap new description —
// i.e. routing through governance is not a bypass.
const GOVERNED_SCOPE = {
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  actorId: ACTOR_ID,
  surface: "mcp" as const,
  sessionId: "session_description_budget_governed"
};

function contributionToolInput(name: string, description: string | undefined): Record<string, unknown> {
  return {
    name,
    content: `# ${name}\n\nGoverned-route contribution body.\n`,
    ...(description === undefined ? {} : { description }),
    triggerReason: "governed route description budget"
  };
}

async function invokeContribution(
  store: InMemoryHubStore,
  toolInput: Record<string, unknown>,
  approvalId?: string
) {
  return invokeToolThroughHub({
    store,
    ...GOVERNED_SCOPE,
    toolName: "hub.record_skill_contribution",
    toolInput,
    approvalId
  });
}

async function approveAndInvokeContribution(store: InMemoryHubStore, toolInput: Record<string, unknown>) {
  const gated = await invokeContribution(store, toolInput);
  // A `failed` decision here would mean the router refused the shape itself (an unadvertised
  // `description`), never the budget — so this assertion is what proves the field is carried.
  expect(gated.decision, gated.reason).toBe("needs_approval");
  const approval = gated.approval;
  if (!approval) throw new Error("missing generated approval request");
  store.decideApproval({
    ...GOVERNED_SCOPE,
    approvalId: approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve governed description budget contribution",
    ownerOverride: true
  });
  return invokeContribution(store, toolInput, approval.id);
}

describe("hub.record_skill_contribution — governed MCP/native route", () => {
  it("advertises description on the seeded catalog row so the closed schema admits it", () => {
    const tool = createDemoDataset().tools.find((entry) => entry.name === "hub.record_skill_contribution");
    expect(tool, "missing seeded hub.record_skill_contribution tool").toBeDefined();
    expect(tool?.inputSchema.description).toBe("string?");
  });

  it("rejects an oversized new description through governed shapes and writes no contributor row", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const contributorsBefore = dataset.resourceContributors.length;

    const executed = await approveAndInvokeContribution(
      store,
      contributionToolInput("Governed Over Cap Contribution", descriptionWithLength(HARD + 1))
    );

    expect(executed.decision).toBe("failed");
    expect(executed.reason).toMatch(
      new RegExp(`Skill description exceeds the ${HARD}-character hard cap \\(${HARD + 1}\\)\\.`)
    );
    expect(dataset.resourceContributors).toHaveLength(contributorsBefore);
  });

  it("carries a warn-tier description through to the identical evaluation the direct store call produces", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });

    const executed = await approveAndInvokeContribution(
      store,
      contributionToolInput("Governed Warn Tier Contribution", descriptionWithLength(SOFT + 1))
    );

    expect(executed.decision, executed.reason).toBe("executed");
    const output = executed.output as {
      descriptionBudget?: Record<string, unknown>;
      resolution?: { action?: string };
    };
    expect(output.resolution?.action).toBe("new-umbrella");
    expect(output.descriptionBudget).toMatchObject({
      status: "warn",
      characters: SOFT + 1,
      softBudgetCharacters: SOFT,
      hardCapCharacters: HARD,
      grandfathered: false
    });
  });

  it("leaves a governed contribution without a description unevaluated", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });

    const executed = await approveAndInvokeContribution(
      store,
      contributionToolInput("Governed No Description Contribution", undefined)
    );

    expect(executed.decision, executed.reason).toBe("executed");
    expect((executed.output as { descriptionBudget?: unknown }).descriptionBudget).toBeUndefined();
  });
});

// SKR-3 / F6: until 2026-09-05 this write-time budget governed a field NO model-facing surface
// read — descriptions were excluded from every hint render. The hint line now carries the
// sanitized one-liner under the SAME character budget, which is what gives the budget a reader.
describe("the write-time description budget is the hint-line budget", () => {
  it("uses the soft budget as the model-facing hard cap", () => {
    expect(SKILL_HINT_DESCRIPTION_MAX_CHARS).toBe(SOFT);
    expect(SKILL_HINT_DESCRIPTION_MAX_CHARS).toBeLessThan(HARD);
  });

  it("renders a soft-budget description whole and truncates a grandfathered over-cap one", () => {
    const withinBudget = descriptionWithLength(SOFT);
    expect(skillHintDescription(withinBudget)).toBe(withinBudget);

    const overCap = descriptionWithLength(HARD);
    const rendered = skillHintDescription(overCap);
    expect(Array.from(rendered)).toHaveLength(SOFT);
    expect(rendered.endsWith("...")).toBe(true);
    expect(overCap.startsWith(rendered.slice(0, -3))).toBe(true);
  });
});
