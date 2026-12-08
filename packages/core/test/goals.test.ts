import { describe, expect, it, beforeEach } from "vitest";
import { buildContextBundle, buildContextFrame } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  DuplicateGoalError,
  linkResourceToGoal,
  listGoalProfilesForScope,
  listReadableGoalResourceLinksForScope,
  resolveGoalContext
} from "../src/goals.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createResourceMarking } from "../src/sharing.js";
import { InMemoryHubStore, setDatasetHydrationDiagnostics } from "../src/store.js";
import { hydrationSectionsForCliCommand } from "../src/store/hydration.js";
import type { GoalProfile, GoalResourceLink, HubActor, HubDataset } from "../src/types.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-05-22T10:00:00.000Z";

function addMarketingGoal(dataset: HubDataset, overrides: Partial<GoalProfile> = {}): GoalProfile {
  const goal: GoalProfile = {
    id: "goal_marketing",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    ownerId: "user_avenox",
    name: "Marketing launch",
    description: "Center campaign planning, positioning, launch copy, and GTM memory.",
    anchors: ["launch copy", "campaign", "positioning", "growth"],
    sourceWeightOverrides: { docs: 1.8, memories: 1.4, repo_code: 0.5 },
    toolBoosts: { "smartlead.create_campaign": 4 },
    skillBoosts: {},
    status: "active",
    sourceReceiptIds: [],
    metadata: { slug: "marketing" },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
  dataset.goalProfiles.push(goal);
  return goal;
}

function addGoalLink(dataset: HubDataset, link: Partial<GoalResourceLink> & Pick<GoalResourceLink, "goalId" | "resourceKind" | "resourceId">) {
  dataset.goalResourceLinks.push({
    id: "goal_link_test",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    boost: 3,
    status: "active",
    source: "human",
    createdBy: "agent_codex",
    sourceReceiptIds: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...link
  });
}

beforeEach(() => clearRetrievalCache());

describe("goal context lenses", () => {
  it("qualifies receipt-linked goal context and refuses unverifiable truncated targets", () => {
    const completeDataset = createDemoDataset();
    expect(resolveGoalContext(completeDataset, {
      workspaceId: WS,
      projectId: PROJECT,
      goalId: null
    }).receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: true
    });

    const truncatedDataset = createDemoDataset();
    const goal = addMarketingGoal(truncatedDataset, { id: "goal_receipt_retention" });
    setDatasetHydrationDiagnostics(truncatedDataset, {
      source: "supabase",
      generatedAt: NOW,
      degraded: false,
      tables: [{
        table: "tool_call_receipts",
        collection: "receipts",
        status: "windowed",
        returned: truncatedDataset.receipts.length,
        window: truncatedDataset.receipts.length
      }]
    });

    expect(resolveGoalContext(truncatedDataset, {
      workspaceId: WS,
      projectId: PROJECT,
      goalId: goal.id
    }).receiptCoverage).toMatchObject({
      basis: "retained-records",
      complete: false
    });
    expect(() => linkResourceToGoal({
      dataset: truncatedDataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: goal.id,
      resourceKind: "receipt",
      resourceId: "receipt_outside_retained_window"
    })).toThrow(/Cannot verify receipt goal-link target from incomplete retained history/);
  });

  it("keeps active-goal receipt coverage to the one-bit frame contract", () => {
    const dataset = createDemoDataset();
    const goal = addMarketingGoal(dataset, { id: "goal_compact_receipt_coverage" });

    const frame = buildContextFrame(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      goalId: goal.id,
      task: "plan the launch"
    });

    expect(frame.goal.active).toBe(true);
    expect(frame.goal.receiptCoverage).toEqual({ complete: true });
    expect(Object.keys(frame.goal.receiptCoverage ?? {})).toEqual(["complete"]);
  });

  it("biases retrieval/tool hints, surfaces mismatch, and varies frame state by goal", () => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset);
    addGoalLink(dataset, {
      id: "goal_link_smartlead",
      goalId: "goal_marketing",
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign",
      boost: 4
    });

    const task = "fix src package interface migration";
    const noGoal = buildContextFrame(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      task,
      collectionLimits: { tools: 50 }
    });
    const withGoal = buildContextFrame(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      goalId: "marketing",
      task,
      collectionLimits: { tools: 50, goalProfiles: 10 },
      include: ["goals"]
    });

    expect(withGoal.stateHash).not.toBe(noGoal.stateHash);
    expect(withGoal.goal).toMatchObject({
      active: true,
      id: "goal_marketing",
      name: "Marketing launch",
      anchorsPreview: expect.arrayContaining(["launch copy", "campaign"])
    });
    expect(withGoal.goal.sourceWeightSummary.docs).toBeGreaterThan(withGoal.goal.sourceWeightSummary.repo_code ?? 0);
    expect(withGoal.goal.warning?.taskClassifierRule).toBe("repo-code");
    expect((withGoal.hydrationHints ?? []).join(" ")).toContain("Task looks coding-heavy");
    expect(withGoal.toolHints[0]?.name).toBe("smartlead.create_campaign");
    expect(withGoal.included?.goals?.map((goal) => goal.id)).toContain("goal_marketing");
  });

  it("composes an active goal with session intent while keeping the goal classifier stable (D2)", () => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset);
    const common = {
      workspaceId: WS, projectId: PROJECT, actorId: "agent_codex", surface: "codex" as const,
      goalId: "marketing", task: "plan the launch", collectionLimits: { tools: 50 }
    };

    const goalOnly = buildContextFrame(dataset, common);
    const goalPlusIntent = buildContextFrame(dataset, { ...common, sessionIntent: "ship the launch carefully" });

    // both lenses surface side by side
    expect(goalPlusIntent.goal).toMatchObject({ active: true, id: "goal_marketing" });
    expect(goalPlusIntent.intent).toMatchObject({ active: true, text: "ship the launch carefully" });

    // Intent does not recategorize the task away from the goal classifier.
    // The goal profile remains the source-weight base; session intent can add its ephemeral
    // memory prior without mutating the stored goal profile.
    const classifierRuleOf = (frame: typeof goalOnly) => {
      const summary = frame.state.retrievalSummary;
      return "classifierRule" in summary ? summary.classifierRule : undefined;
    };
    expect(classifierRuleOf(goalOnly)).toBeDefined();
    expect(classifierRuleOf(goalPlusIntent)).toBe(classifierRuleOf(goalOnly));
    expect(goalPlusIntent.goal.sourceWeightSummary.docs).toBe(goalOnly.goal.sourceWeightSummary.docs);
    expect(goalPlusIntent.goal.sourceWeightSummary.repo_code).toBe(goalOnly.goal.sourceWeightSummary.repo_code);
    expect(goalPlusIntent.goal.sourceWeightSummary.memories).toBeGreaterThan(goalOnly.goal.sourceWeightSummary.memories ?? 0);

    // but intent still shifts the state hash (it affects retrieval/state)
    expect(goalPlusIntent.stateHash).not.toBe(goalOnly.stateHash);
  });

  it("warns when a coding task is run under a non-code docs/memory goal", () => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset, {
      id: "goal_research_archive",
      name: "Research archive",
      description: "Center notes, interview summaries, and durable memory.",
      anchors: ["research archive", "field notes"],
      sourceWeightOverrides: { docs: 1.8, memories: 1.4, repo_code: 0.5 },
      metadata: { slug: "research" }
    });

    const frame = buildContextFrame(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      goalId: "research",
      task: "fix src package interface migration"
    });

    expect(frame.goal.warning?.taskClassifierRule).toBe("repo-code");
    expect(frame.goal.warning?.reason).toContain("Research archive");
  });

  it("warns when a broad coding anchor has near-zero affinity with the declared task (A136)", () => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset, {
      id: "goal_data_lifecycle",
      name: "Production Data Lifecycle and Retention",
      description: "Operate production dataset pruning, expiry policy, and retention windows.",
      anchors: ["database", "schema"],
      sourceWeightOverrides: { docs: 1.8, memories: 1.4, repo_code: 0.5 },
      metadata: { slug: "data-lifecycle" }
    });
    const common = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex" as const,
      goalId: "data-lifecycle"
    };

    const unrelated = buildContextFrame(dataset, {
      ...common,
      task: "Review every commit and affected file from the last 24 hours, fix one confirmed bug, and add a regression test."
    });
    expect(unrelated.goal.warning).toMatchObject({
      taskClassifierRule: "repo-code",
      reason: expect.stringMatching(/stated task has near-zero affinity .*Production Data Lifecycle and Retention/)
    });
    expect((unrelated.hydrationHints ?? []).join(" ")).toContain("stated task has near-zero affinity");

    const matched = buildContextFrame(dataset, {
      ...common,
      task: "Fix the data lifecycle retention database schema test."
    });
    expect(matched.goal.warning).toBeUndefined();

    const ruleOnly = {
      ...common,
      taskHint: "fix src package interface migration"
    };
    expect(buildContextFrame(dataset, ruleOnly).goal.warning).toBeUndefined();
    expect(buildContextFrame(dataset, { ...ruleOnly, task: "" }).goal.warning).toBeUndefined();

    const legacyDataset = createDemoDataset();
    addMarketingGoal(legacyDataset, {
      id: "goal_rule_only",
      name: "Research Archive",
      description: "Center interview summaries, field notes, and durable memory.",
      anchors: ["research archive", "field notes"],
      metadata: { slug: "rule-only" }
    });
    const legacyRuleOnly = {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex" as const,
      goalId: "rule-only",
      taskHint: "fix src package interface migration"
    };
    expect(buildContextFrame(legacyDataset, legacyRuleOnly).goal.warning?.reason)
      .toContain("Task looks coding-heavy");
    expect(buildContextFrame(legacyDataset, { ...legacyRuleOnly, task: "" }).goal.warning?.reason)
      .toContain("Task looks coding-heavy");
  });

  it("keeps explicit goal links internal and filters them by readable audience", () => {
    const dataset = createDemoDataset();
    const editorActor: HubActor = {
      id: "agent_ayse",
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: "user_ayse",
      surface: "cli",
      label: "Editor Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Editor Agent"
    };
    dataset.actors.push(editorActor);
    addMarketingGoal(dataset, { anchors: ["hidden-marketing-anchor"] });
    dataset.memories.push({
      id: "memory_hidden_goal",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      namespace: "private",
      subject: "Hidden marketing strategy",
      content: "hidden-marketing-anchor private launch plan",
      source: "human",
      confidence: 1,
      createdAt: NOW
    });
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "memory",
      resourceId: "memory_hidden_goal",
      audience: "seat-private",
      seatOwnerId: "user_private_owner",
      createdBy: "user_private_owner"
    }));
    addGoalLink(dataset, {
      id: "goal_link_hidden_memory",
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_hidden_goal",
      boost: 5
    });

    const bundle = buildContextBundle(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      surface: "codex",
      goalId: "goal_marketing",
      task: "hidden-marketing-anchor",
      budget: { tier: "high", maxItems: 40, maxTokens: 10_000 },
      collectionLimits: { memories: 40 }
    });

    expect(bundle.items.map((item) => item.sourceId)).not.toContain("memory_hidden_goal");
    expect(bundle.memories.map((item) => item.id)).not.toContain("memory_hidden_goal");
    expect(bundle.goal.resourceLinks).toEqual([]);
    expect(JSON.stringify(bundle.goal)).not.toContain("memory_hidden_goal");
    expect(bundle.retrieval.goal?.appliedResourceLinkCount).toBe(0);
    expect(() => new InMemoryHubStore(dataset).linkResourceToGoal({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: editorActor.id,
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_hidden_goal",
      boost: 2
    })).toThrow(/^Cannot link unknown resource to goal: memory\/memory_hidden_goal$/);
    // A memory the caller's audience cannot read answers exactly like one that does not exist.
    const refusalFor = (resourceId: string): string => {
      const store = new InMemoryHubStore(dataset);
      const linksBefore = store.snapshot().goalResourceLinks.length;
      try {
        store.linkResourceToGoal({
          dataset, workspaceId: WS, projectId: PROJECT, actorId: editorActor.id,
          goalId: "goal_marketing", resourceKind: "memory", resourceId
        });
      } catch (error) {
        expect(store.snapshot().goalResourceLinks).toHaveLength(linksBefore);
        return (error as Error).message.replace(resourceId, "<id>");
      }
      throw new Error("expected the link to be refused, but it was stored");
    };
    expect(refusalFor("memory_hidden_goal")).toBe(refusalFor("memory_that_does_not_exist"));
    expect(listReadableGoalResourceLinksForScope(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      goalId: "goal_marketing"
    })).toHaveLength(0);
    expect(listReadableGoalResourceLinksForScope(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing"
    }).map((link) => link.resourceId)).toContain("memory_hidden_goal");
  });

  it("requires an editor-capable actor for profile and link mutations", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Coding focus",
      anchors: ["src"],
      status: "active"
    });
    store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: created.profile.id,
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign",
      boost: 2
    });
    const before = store.snapshot();
    const counts = {
      goalProfiles: before.goalProfiles.length,
      goalResourceLinks: before.goalResourceLinks.length,
      receipts: before.receipts.length,
      versions: before.resourceVersions.length
    };

    expect(() => store.createGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      name: "Viewer goal"
    })).toThrow(/editor-capable agent identity/);
    expect(() => store.updateGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      goalId: created.profile.id,
      name: "Viewer takeover"
    })).toThrow(/editor-capable agent identity/);
    expect(() => store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      goalId: created.profile.id,
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign",
      boost: 3
    })).toThrow(/editor-capable agent identity/);
    expect(() => store.unlinkResourceFromGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_readonly",
      goalId: created.profile.id,
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign"
    })).toThrow(/editor-capable agent identity/);

    const after = store.snapshot();
    expect({
      goalProfiles: after.goalProfiles.length,
      goalResourceLinks: after.goalResourceLinks.length,
      receipts: after.receipts.length,
      versions: after.resourceVersions.length
    }).toEqual(counts);
  });

  // G112: a create_goal retry that collided threw a bare string with no id and no status, so
  // the caller had nothing to adopt and had to re-inventory goals to find the row it had just
  // been told about.
  describe("duplicate-goal rejection carries the existing goal", () => {
    it("throws a typed DuplicateGoalError naming the existing id, status, scope and updatedAt", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const created = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "Coding focus",
        status: "active"
      });

      let thrown: unknown;
      try {
        store.createGoalProfile({
          dataset: store.snapshot(),
          workspaceId: WS,
          projectId: PROJECT,
          actorId: "agent_codex",
          name: "Coding focus"
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(DuplicateGoalError);
      const duplicate = thrown as DuplicateGoalError;
      expect(duplicate.code).toBe("goal_already_exists");
      expect(duplicate.goalId).toBe(created.profile.id);
      expect(duplicate.goalName).toBe("Coding focus");
      expect(duplicate.goalStatus).toBe("active");
      expect(duplicate.goalScope).toBe("project");
      expect(duplicate.goalUpdatedAt).toBe(created.profile.updatedAt);
      expect(duplicate.message).toContain(created.profile.id);
      expect(duplicate.message).toMatch(/goal-update/);
    });

    it("still collides case- and whitespace-insensitively, and still ignores archived goals", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const created = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "Coding Focus"
      });
      expect(() => store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "  coding focus  "
      })).toThrow(DuplicateGoalError);

      store.updateGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        goalId: created.profile.id,
        status: "archived"
      });
      const reborn = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "Coding Focus"
      });
      expect(reborn.profile.id).not.toBe(created.profile.id);
    });

    it("allows same-name global and project goals while resolving the project goal first", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const global = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        actorId: "agent_codex",
        name: "Shared focus"
      });
      expect(global.profile.scope).toBe("global");

      const project = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "Shared focus"
      });
      expect(project.profile.scope).toBe("project");
      expect(project.profile.id).not.toBe(global.profile.id);

      const readableMatches = listGoalProfilesForScope(store.snapshot(), WS, PROJECT)
        .filter((goal) => goal.name === "Shared focus");
      expect(readableMatches.map((goal) => goal.id)).toEqual([
        project.profile.id,
        global.profile.id
      ]);
    });
  });

  // G142: "document" is a ShareableResourceKind, so it passed the guard and then fell off the
  // linkedResourceForAccess switch — every live document-search id came back as
  // `Cannot link unknown resource to goal: document/<id>`.
  describe("document goal links", () => {
    it("links a live document-search result id to a goal", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const document = store.upsertDocument({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        surface: "codex",
        path: "notes/goal-link-target.md",
        title: "Goal Link Target",
        content: "goallinkanchor is the searchable anchor for this note."
      });
      const search = store.searchDocuments({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        surface: "codex",
        query: "goallinkanchor",
        maxItems: 1
      });
      const hitId = search.items[0]?.document.id;
      expect(hitId, "document-search fixture produced no hit").toBe(document.document.id);

      const created = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "Docs focus"
      });
      const linked = store.linkResourceToGoal({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        goalId: created.profile.id,
        resourceKind: "document",
        resourceId: hitId!,
        boost: 2
      });
      expect(linked.link.resourceKind).toBe("document");
      expect(linked.link.resourceId).toBe(hitId);
    });

    it("still rejects a document id that does not exist", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const created = store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        name: "Docs focus"
      });
      expect(() => store.linkResourceToGoal({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        goalId: created.profile.id,
        resourceKind: "document",
        resourceId: "doc_does_not_exist",
        boost: 1
      })).toThrow(/Cannot link unknown resource to goal: document\/doc_does_not_exist/);
    });

    it("hydrates the documents facet for goal-link so the link target can resolve at all", () => {
      expect(hydrationSectionsForCliCommand("goal-link")).toContain("documents");
    });
  });

  it("strips raw and secret-like goal metadata before persistence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Safe metadata",
      metadata: {
        slug: "safe-metadata",
        rawPayload: { token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" },
        nested: { secret: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", kept: true }
      }
    });

    expect(created.profile.metadata).toEqual({
      slug: "safe-metadata",
      nested: { kept: true }
    });
  });

  it("records governed receipts and version lineage for profile/link CRUD", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Coding focus",
      description: "Center implementation work.",
      anchors: ["src", "test"],
      sourceWeightOverrides: { repo_code: 1.8 },
      status: "active"
    });
    const updated = store.updateGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: created.profile.id,
      anchors: ["migration"],
      sourceWeightOverrides: { docs: 1.2 }
    });
    const linked = store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: created.profile.id,
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign",
      boost: 2.5
    });
    const unlinked = store.unlinkResourceFromGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: created.profile.id,
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign"
    });

    expect(created.version.resourceKind).toBe("goal-profile");
    expect(created.version.operation).toBe("create");
    expect(updated.version.version).toBe(created.version.version + 1);
    expect(updated.version.parentVersionId).toBe(created.version.id);
    expect(linked.version.resourceKind).toBe("goal-resource-link");
    expect(linked.version.sourceReceiptIds).toContain(linked.receipt.id);
    expect(unlinked.link.status).toBe("archived");
    expect(unlinked.version.operation).toBe("archive");
    expect(store.snapshot().receipts.map((receipt) => receipt.toolName)).toEqual(
      expect.arrayContaining(["hub_create_goal", "hub_update_goal", "hub_link_resource_to_goal", "hub_unlink_resource_from_goal"])
    );
  });

  it("can replace the complete goal lens instead of merging stale template configuration", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      name: "Template-owned goal",
      description: "Version one",
      anchors: ["old-anchor"],
      sourceWeightOverrides: { repo_code: 2, docs: 1.5 },
      toolBoosts: { "hub.get_context": 2 },
      skillBoosts: { "old-skill": 2 },
      status: "active"
    });

    const updated = store.updateGoalProfile({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: created.profile.id,
      description: "Version two",
      anchors: ["new-anchor"],
      mergeAnchors: false,
      sourceWeightOverrides: { docs: 1.25 },
      toolBoosts: {},
      skillBoosts: { "new-skill": 1.75 },
      replaceConfiguration: true
    });

    expect(updated.profile).toMatchObject({
      description: "Version two",
      anchors: ["new-anchor"],
      sourceWeightOverrides: { docs: 1.25 },
      toolBoosts: {},
      skillBoosts: { "new-skill": 1.75 }
    });
  });

  it("rejects sibling-project goal targets while preserving workspace-global targets", () => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset);
    dataset.memories.push({
      id: "memory_sibling_goal_target",
      workspaceId: WS,
      projectId: "proj_avenoxos",
      scope: "project",
      namespace: "sibling.private",
      subject: "Sibling project target",
      content: "This resource belongs to a sibling project.",
      source: "human",
      confidence: 1,
      createdAt: NOW
    }, {
      id: "memory_global_goal_target",
      workspaceId: WS,
      scope: "global",
      namespace: "workspace.shared",
      subject: "Workspace global target",
      content: "This resource is intentionally visible across projects.",
      source: "human",
      confidence: 1,
      createdAt: NOW
    });
    const store = new InMemoryHubStore(dataset);
    const linkCountBefore = store.snapshot().goalResourceLinks.length;

    expect(() => store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_sibling_goal_target"
    })).toThrow(/^Cannot link unknown resource to goal: memory\/memory_sibling_goal_target$/);
    expect(store.snapshot().goalResourceLinks).toHaveLength(linkCountBefore);

    const globalLink = store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_global_goal_target"
    });
    expect(globalLink.link.resourceId).toBe("memory_global_goal_target");
  });

  it("ignores a stale sibling-project link before anchor-based auto-goal scoring", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [];
    dataset.goalResourceLinks = [];
    addMarketingGoal(dataset, {
      name: "Unrelated focus",
      description: "A profile with no matching task text.",
      anchors: ["unrelated-only"]
    });
    dataset.memories.push({
      id: "memory_stale_sibling_anchor",
      workspaceId: WS,
      projectId: "proj_avenoxos",
      scope: "project",
      namespace: "sibling.private",
      subject: "siblingsecretanchor",
      content: "siblingsecretanchor must not influence another project's auto-goal.",
      source: "human",
      confidence: 1,
      createdAt: NOW
    });
    addGoalLink(dataset, {
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_stale_sibling_anchor"
    });

    const bundle = buildContextBundle(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      task: "siblingsecretanchor"
    });

    expect(bundle.goal.active).toBe(false);
    expect(listReadableGoalResourceLinksForScope(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing"
    })).toEqual([]);
  });

  it("keeps workspace-global linked anchors eligible for project auto-goal scoring", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [];
    dataset.goalResourceLinks = [];
    addMarketingGoal(dataset, {
      name: "Unrelated focus",
      description: "A profile with no matching task text.",
      anchors: ["unrelated-only"]
    });
    dataset.memories.push({
      id: "memory_global_auto_goal_anchor",
      workspaceId: WS,
      scope: "global",
      namespace: "workspace.shared",
      subject: "globalsharedanchor",
      content: "globalsharedanchor is intentionally reusable across projects.",
      source: "human",
      confidence: 1,
      createdAt: NOW
    });
    addGoalLink(dataset, {
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_global_auto_goal_anchor"
    });

    const bundle = buildContextBundle(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      task: "globalsharedanchor"
    });

    expect(bundle.goal).toMatchObject({ active: true, autoBound: true });
    expect(bundle.goal.profile?.id).toBe("goal_marketing");
  });
});

// A goal link is workspace-bound for EVERY goal, global ones included: the target must live in the
// goal's own workspace, and a row of another workspace answers exactly like a missing id.
describe("goal link targets stay inside the goal's workspace", () => {
  const OTHER_WS = "ws_other";
  const FOREIGN_ID = "foreign_goal_link_target";

  type ForeignKind = "memory" | "skill" | "tool" | "context-source" | "fact" | "integration" | "mcp-connection" | "document";

  /** A copy of a real demo row of that kind, moved to another workspace as a workspace-global row. */
  function addForeignResource(dataset: HubDataset, kind: ForeignKind, scope: "global" | "project" = "global"): void {
    const collections = {
      memory: dataset.memories,
      skill: dataset.skills,
      tool: dataset.tools,
      "context-source": dataset.contextSources,
      fact: dataset.facts,
      integration: dataset.integrations,
      "mcp-connection": dataset.mcpConnections,
      document: dataset.documents
    } as const;
    const rows = collections[kind] as unknown as Array<Record<string, unknown>>;
    // The demo dataset seeds no document, so that one row is minted through the real store.
    const template = rows[0] ?? (kind === "document"
      ? new InMemoryHubStore(createDemoDataset()).upsertDocument({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: "agent_codex",
          surface: "codex",
          path: "notes/foreign-goal-link-target.md",
          title: "Foreign goal link target",
          content: "A document that will be moved to another workspace."
        }).document as unknown as Record<string, unknown>
      : undefined);
    expect(template, `demo dataset has no ${kind} row to copy`).toBeDefined();
    rows.push({
      ...template,
      id: FOREIGN_ID,
      workspaceId: OTHER_WS,
      scope,
      projectId: scope === "project" ? PROJECT : undefined
    });
  }

  const KINDS: ForeignKind[] = ["memory", "skill", "tool", "context-source", "fact", "integration", "mcp-connection", "document"];

  it.each(KINDS)("refuses to link another workspace's %s to a GLOBAL goal, as an unknown resource", (kind) => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset, { scope: "global", projectId: undefined });
    addForeignResource(dataset, kind);
    const store = new InMemoryHubStore(dataset);
    const before = store.snapshot().goalResourceLinks.length;

    for (const projectId of [undefined, PROJECT]) {
      expect(() => store.linkResourceToGoal({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId,
        actorId: "agent_codex",
        goalId: "goal_marketing",
        resourceKind: kind,
        resourceId: FOREIGN_ID
      })).toThrow(new RegExp(`^Cannot link unknown resource to goal: ${kind}/${FOREIGN_ID}$`));
    }
    expect(store.snapshot().goalResourceLinks).toHaveLength(before);
  });

  it.each(KINDS)("answers another workspace's %s like a missing id for a PROJECT goal too, even when it carries the goal's project id", (kind) => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset);
    addForeignResource(dataset, kind, "project");
    const store = new InMemoryHubStore(dataset);
    const link = (resourceId: string) => () => store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing",
      resourceKind: kind,
      resourceId
    });

    expect(link(FOREIGN_ID)).toThrow(new RegExp(`^Cannot link unknown resource to goal: ${kind}/${FOREIGN_ID}$`));
    // No existence oracle: the same sentence a truly missing id gets.
    expect(link("goal_link_target_that_does_not_exist")).toThrow(
      new RegExp(`^Cannot link unknown resource to goal: ${kind}/goal_link_target_that_does_not_exist$`)
    );
  });

  it("still links a same-workspace project resource to a global goal", () => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset, { scope: "global", projectId: undefined });
    const store = new InMemoryHubStore(dataset);

    const linked = store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing",
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign"
    });

    expect(linked.link).toMatchObject({ goalId: "goal_marketing", resourceKind: "tool", resourceId: "tool_smartlead_campaign", status: "active" });
  });

  // Pin: the scorer already drops a linked resource that is out of scope for the caller before it
  // reads any anchor text (the check sits in autoGoalScore, in front of linkedResourceAnchorTexts).
  it.each([
    ["another workspace's global memory", OTHER_WS, undefined],
    ["another workspace's memory carrying this project's id", OTHER_WS, PROJECT]
  ] as const)("a stale link to %s contributes no anchor tokens to auto-goal scoring", (_label, workspaceId, projectId) => {
    const dataset = createDemoDataset();
    dataset.goalProfiles = [];
    dataset.goalResourceLinks = [];
    addMarketingGoal(dataset, {
      scope: "global",
      projectId: undefined,
      name: "Unrelated focus",
      description: "A profile with no matching task text.",
      anchors: ["unrelated-only"]
    });
    dataset.memories.push({
      id: "memory_foreign_workspace_anchor",
      workspaceId,
      projectId,
      scope: projectId ? "project" : "global",
      namespace: "foreign.private",
      subject: "foreignworkspaceanchor",
      content: "foreignworkspaceanchor must not influence another workspace's auto-goal.",
      source: "human",
      confidence: 1,
      createdAt: NOW
    });
    addGoalLink(dataset, {
      goalId: "goal_marketing",
      resourceKind: "memory",
      resourceId: "memory_foreign_workspace_anchor",
      scope: "global",
      projectId: undefined
    });

    const bundle = buildContextBundle(dataset, {
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      surface: "codex",
      task: "foreignworkspaceanchor"
    });

    expect(bundle.goal.active).toBe(false);
    expect(JSON.stringify(bundle.goal)).not.toContain("foreignworkspaceanchor");
  });
});

// A goal link target must be in the CALL's scope for every goal, global ones included: a global
// goal reached from project A (or from a workspace-level call) cannot be pointed at a row that
// belongs to another project of the same workspace, and that row answers exactly like a missing id.
describe("goal link targets stay inside the calling scope (w9-core-scope-leftovers)", () => {
  const SIBLING_PROJECT = "proj_avenoxos";
  const SIBLING_ID = "sibling_project_goal_link_target";
  const OWN_ID = "own_project_goal_link_target";
  const GLOBAL_ID = "workspace_global_goal_link_target";
  const SECRET_LABEL = "sibling-project-private-label";

  type RowKind = "memory" | "skill" | "tool" | "context-source" | "fact" | "integration" | "mcp-connection" | "document";
  const ROW_KINDS: RowKind[] = ["memory", "skill", "tool", "context-source", "fact", "integration", "mcp-connection", "document"];

  /** A copy of a real demo row of that kind, re-homed inside the demo workspace. */
  function addRow(dataset: HubDataset, kind: RowKind, id: string, projectId: string | undefined, label?: string): void {
    const collections = {
      memory: dataset.memories,
      skill: dataset.skills,
      tool: dataset.tools,
      "context-source": dataset.contextSources,
      fact: dataset.facts,
      integration: dataset.integrations,
      "mcp-connection": dataset.mcpConnections,
      document: dataset.documents
    } as const;
    const rows = collections[kind] as unknown as Array<Record<string, unknown>>;
    // The demo dataset seeds no document, so that one row is minted through the real store.
    const template = rows.find((row) => row.workspaceId === WS) ?? (kind === "document"
      ? new InMemoryHubStore(createDemoDataset()).upsertDocument({
          workspaceId: WS,
          projectId: PROJECT,
          actorId: "agent_codex",
          surface: "codex",
          path: "notes/goal-link-scope-target.md",
          title: "Goal link scope target",
          content: "A document that will be re-homed to another project."
        }).document as unknown as Record<string, unknown>
      : undefined);
    expect(template, `demo dataset has no ${kind} row to copy`).toBeDefined();
    const labelled: Record<string, unknown> = {};
    if (label) {
      for (const field of ["name", "subject", "title", "displayName", "label"]) {
        if (typeof template![field] === "string") labelled[field] = label;
      }
    }
    rows.push({
      ...structuredClone(template),
      ...labelled,
      id,
      workspaceId: WS,
      scope: projectId ? "project" : "global",
      projectId
    });
  }

  function globalGoalStore(prepare: (dataset: HubDataset) => void): InMemoryHubStore {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset, { scope: "global", projectId: undefined });
    prepare(dataset);
    return new InMemoryHubStore(dataset);
  }

  function linkAttempt(store: InMemoryHubStore, projectId: string | undefined, resourceKind: string, resourceId: string) {
    return () => store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId,
      actorId: "agent_codex",
      goalId: "goal_marketing",
      resourceKind,
      resourceId
    });
  }

  function message(run: () => unknown): string {
    try {
      run();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error("expected the link to be refused, but it was stored");
  }

  describe.each([
    ["a call in another project", PROJECT],
    ["a workspace-level call", undefined]
  ] as const)("global goal, %s", (_label, callProjectId) => {
    it.each(ROW_KINDS)("refuses a sibling project's %s as an unknown resource and stores nothing", (kind) => {
      const store = globalGoalStore((dataset) => addRow(dataset, kind, SIBLING_ID, SIBLING_PROJECT, SECRET_LABEL));
      const before = store.snapshot().goalResourceLinks.length;

      const refused = message(linkAttempt(store, callProjectId, kind, SIBLING_ID));
      const missing = message(linkAttempt(store, callProjectId, kind, "goal_link_target_that_does_not_exist"));

      expect(refused).toBe(`Cannot link unknown resource to goal: ${kind}/${SIBLING_ID}`);
      // No existence oracle: the sentence a truly missing id gets, with only the id swapped.
      expect(refused.replace(SIBLING_ID, "goal_link_target_that_does_not_exist")).toBe(missing);
      expect(refused).not.toContain(SECRET_LABEL);
      expect(refused).not.toContain(SIBLING_PROJECT);
      expect(store.snapshot().goalResourceLinks).toHaveLength(before);
    });
  });

  it.each(ROW_KINDS)("refuses a project %s from a workspace-level call, since that call is in no project", (kind) => {
    const store = globalGoalStore((dataset) => addRow(dataset, kind, OWN_ID, PROJECT));

    expect(message(linkAttempt(store, undefined, kind, OWN_ID))).toBe(`Cannot link unknown resource to goal: ${kind}/${OWN_ID}`);
  });

  // Allowed cells: these linked before the calling-scope check and must keep linking.
  it.each(ROW_KINDS)("still links the calling project's own %s to a global goal", (kind) => {
    const store = globalGoalStore((dataset) => addRow(dataset, kind, OWN_ID, PROJECT));

    const linked = linkAttempt(store, PROJECT, kind, OWN_ID)();

    expect(linked.link).toMatchObject({ goalId: "goal_marketing", resourceKind: kind, resourceId: OWN_ID, status: "active", projectId: PROJECT });
  });

  describe.each([
    ["a project call", PROJECT],
    ["a workspace-level call", undefined]
  ] as const)("global goal, %s", (_label, callProjectId) => {
    it.each(ROW_KINDS)("still links a workspace-global %s", (kind) => {
      const store = globalGoalStore((dataset) => addRow(dataset, kind, GLOBAL_ID, undefined));

      const linked = linkAttempt(store, callProjectId, kind, GLOBAL_ID)();

      expect(linked.link).toMatchObject({ goalId: "goal_marketing", resourceKind: kind, resourceId: GLOBAL_ID, status: "active" });
      expect(linked.link.projectId).toBe(callProjectId);
    });
  });

  it.each(ROW_KINDS)("answers a sibling project's %s on a project goal exactly like an id that does not exist", (kind) => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset);
    addRow(dataset, kind, SIBLING_ID, SIBLING_PROJECT, SECRET_LABEL);
    const store = new InMemoryHubStore(dataset);

    const refused = message(linkAttempt(store, PROJECT, kind, SIBLING_ID));

    expect(refused).toBe(`Cannot link unknown resource to goal: ${kind}/${SIBLING_ID}`);
    expect(refused).not.toContain(SECRET_LABEL);
    // No existence signal inside the workspace: only the id the caller sent differs.
    const missing = message(linkAttempt(store, PROJECT, kind, "goal_link_target_that_does_not_exist"));
    expect(refused.replace(SIBLING_ID, "<id>")).toBe(missing.replace("goal_link_target_that_does_not_exist", "<id>"));
    expect(store.snapshot().goalResourceLinks.some((link) => link.resourceId === SIBLING_ID)).toBe(false);
  });

  it.each(ROW_KINDS)("still links the goal project's own %s and a workspace-global one to a project goal", (kind) => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset);
    addRow(dataset, kind, OWN_ID, PROJECT);
    addRow(dataset, kind, GLOBAL_ID, undefined);
    const store = new InMemoryHubStore(dataset);

    expect(linkAttempt(store, PROJECT, kind, OWN_ID)().link.resourceId).toBe(OWN_ID);
    expect(linkAttempt(store, PROJECT, kind, GLOBAL_ID)().link.resourceId).toBe(GLOBAL_ID);
  });

  describe("receipt targets (already sliced to the calling scope)", () => {
    function receiptStore(): InMemoryHubStore {
      return globalGoalStore((dataset) => {
        const template = dataset.receipts.find((receipt) => receipt.workspaceId === WS && receipt.projectId === PROJECT);
        expect(template, "demo dataset has no project receipt to copy").toBeDefined();
        dataset.receipts.push(
          { ...structuredClone(template!), id: "receipt_goal_link_own_project", projectId: PROJECT },
          { ...structuredClone(template!), id: "receipt_goal_link_sibling_project", projectId: SIBLING_PROJECT },
          { ...structuredClone(template!), id: "receipt_goal_link_workspace", projectId: undefined }
        );
      });
    }

    it.each([
      ["a project call", PROJECT, "receipt_goal_link_own_project"],
      ["a project call", PROJECT, "receipt_goal_link_workspace"],
      ["a workspace-level call", undefined, "receipt_goal_link_workspace"]
    ] as const)("still links from %s (project %s) to %s", (_label, callProjectId, receiptId) => {
      const store = receiptStore();

      expect(linkAttempt(store, callProjectId, "receipt", receiptId)().link.resourceId).toBe(receiptId);
    });

    it.each([
      ["a project call", PROJECT, "receipt_goal_link_sibling_project"],
      ["a workspace-level call", undefined, "receipt_goal_link_sibling_project"],
      ["a workspace-level call", undefined, "receipt_goal_link_own_project"]
    ] as const)("answers %s (project %s) for %s as unknown", (_label, callProjectId, receiptId) => {
      const store = receiptStore();

      expect(message(linkAttempt(store, callProjectId, "receipt", receiptId))).toBe(`Cannot link unknown resource to goal: receipt/${receiptId}`);
    });
  });

  it("leaves what a sibling project reads unchanged: a refused link never reaches its goal context", () => {
    const store = globalGoalStore((dataset) => addRow(dataset, "integration", SIBLING_ID, SIBLING_PROJECT, SECRET_LABEL));

    expect(linkAttempt(store, PROJECT, "integration", SIBLING_ID)).toThrow();

    expect(listReadableGoalResourceLinksForScope(store.snapshot(), {
      workspaceId: WS,
      projectId: SIBLING_PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing"
    }).filter((link) => link.resourceId === SIBLING_ID)).toEqual([]);
  });
});

describe("goal links refuse a resource kind outside the shareable set", () => {
  it.each(["bogus", "workflow-task", "Memory", ""])("refuses to link kind %j and stores nothing", (kind) => {
    const dataset = createDemoDataset();
    addMarketingGoal(dataset, { scope: "global", projectId: undefined });
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());

    expect(() => store.linkResourceToGoal({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_codex",
      goalId: "goal_marketing",
      resourceKind: kind,
      resourceId: "anything"
    })).toThrow(new RegExp(`^Cannot link unknown resource to goal: ${kind}/anything$`));
    expect(store.snapshot()).toEqual(before);
  });
});
