import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import type { PreparedSkillForgeEmbeddings } from "../src/skill-forge.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  actorOwnerIdForNativeMutation,
  cachePreparedSkillEmbeddings,
  dedupDecisionField,
  getNativeStore,
  nativeContextInput,
  requireProjectId,
  skillForgeFeedbackVerdictField,
  skillSignalKindField,
  skillsForForgeDedup
} from "../src/tool-executors/native-context.js";
import type { ToolExecutionInput } from "../src/tool-executors.js";
import type { HubDataset, SkillCandidate, ToolCatalogEntry } from "../src/types.js";

function nativeTool(overrides: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry {
  return {
    id: "tool_native_context_test",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    name: "native.context.test",
    namespace: "native",
    description: "Native context test tool",
    riskLevel: "write",
    requiresApproval: false,
    inputSchema: {},
    executorBackend: "direct",
    ...overrides
  };
}

function executionInput(overrides: Partial<ToolExecutionInput> = {}): ToolExecutionInput {
  const dataset = overrides.dataset ?? createDemoDataset();
  const store = overrides.store ?? new InMemoryHubStore(dataset);
  return {
    dataset,
    store,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    tool: nativeTool(),
    executorBackend: "direct",
    ...overrides
  };
}

function cloneSkill(skill: SkillCandidate, overrides: Partial<SkillCandidate>): SkillCandidate {
  return { ...skill, ...overrides, updatedAt: overrides.updatedAt ?? skill.updatedAt };
}

describe("native executor context helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("guards native mutations that require project scope and a mutable store", () => {
    const input = executionInput();
    expect(requireProjectId(input)).toBe("proj_serai");
    expect(getNativeStore(input)).toBe(input.store);

    expect(() => requireProjectId(executionInput({ projectId: undefined, tool: nativeTool({ name: "skills.create" }) }))).toThrow(
      "skills.create requires projectId."
    );
    expect(() => getNativeStore(executionInput({ store: undefined, tool: nativeTool({ name: "memory.record" }) }))).toThrow(
      "memory.record requires a mutable hub store executor."
    );
  });

  it("projects governed tool input into context bundle input without widening invalid toggles", () => {
    const input = executionInput({
      toolInput: {
        task: "Harden the core loop",
        taskHint: "night-loop",
        goalId: null,
        sessionIntent: null,
        eventName: "UserPromptSubmit",
        budget: { maxTokens: 4096 },
        forceRefresh: true,
        limit: 7,
        collectionLimits: { skills: 2, memories: 3 }
      }
    });

    expect(nativeContextInput(input)).toEqual({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      goalId: null,
      sessionIntent: null,
      task: "Harden the core loop",
      taskHint: "night-loop",
      eventName: "UserPromptSubmit",
      budget: { maxTokens: 4096 },
      forceRefresh: true,
      limit: 7,
      collectionLimits: { skills: 2, memories: 3 }
    });

    const invalidToggle = nativeContextInput(executionInput({ toolInput: { task: "Plan", forceRefresh: "true" } }));
    expect(invalidToggle.task).toBe("Plan");
    expect(invalidToggle.forceRefresh).toBeUndefined();
  });

  it("filters Skill Forge dedup candidates by workspace, scope, project, and archive status", () => {
    const dataset = createDemoDataset();
    const base = dataset.skills[0]!;
    dataset.skills = [
      cloneSkill(base, { id: "skill_project_active", scope: "project", projectId: "proj_serai", status: "active" }),
      cloneSkill(base, { id: "skill_global_active", scope: "global", projectId: undefined, status: "active" }),
      cloneSkill(base, { id: "skill_archived", scope: "project", projectId: "proj_serai", status: "archived" }),
      cloneSkill(base, { id: "skill_other_project", scope: "project", projectId: "proj_avenoxos", status: "active" }),
      cloneSkill(base, { id: "skill_foreign_workspace", workspaceId: "ws_other", scope: "global", projectId: undefined, status: "active" })
    ];

    expect(skillsForForgeDedup(dataset, "ws_demo", "proj_serai").map((skill) => skill.id)).toEqual([
      "skill_project_active",
      "skill_global_active",
      "skill_archived"
    ]);
    expect(skillsForForgeDedup(dataset, "ws_demo", "proj_serai", false).map((skill) => skill.id)).toEqual([
      "skill_project_active",
      "skill_global_active"
    ]);
  });

  it("defaults and validates native Skill Forge enum fields with exact errors", () => {
    expect(dedupDecisionField({})).toBeUndefined();
    expect(dedupDecisionField({ dedupDecision: "update-existing" })).toBe("update-existing");
    expect(() => dedupDecisionField({ dedupDecision: "merge" })).toThrow(
      "dedupDecision must be one of create-new, update-existing, abandon."
    );

    expect(skillSignalKindField({})).toBe("tool-sequence");
    expect(skillSignalKindField({ signalKind: "repo-convention" })).toBe("repo-convention");
    expect(() => skillSignalKindField({ signalKind: "brainstorm" })).toThrow(
      "signalKind must be a supported Skill Forge signal kind."
    );

    expect(skillForgeFeedbackVerdictField({})).toBe("approved");
    expect(skillForgeFeedbackVerdictField({ verdict: "rejected_duplicate" })).toBe("rejected_duplicate");
    expect(() => skillForgeFeedbackVerdictField({ verdict: "duplicate" })).toThrow(
      "verdict must be one of approved, rejected, rejected_duplicate, patched, ignored."
    );
  });

  it("caches prepared Skill Forge embeddings through the mutable store projection", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-05T02:45:00.000Z"));

    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const skill = store.snapshot().skills[0]!;
    const prepared: PreparedSkillForgeEmbeddings = {
      lowConfidence: false,
      skillEmbeddings: new Map([
        [
          skill.id,
          {
            vector: [0.1, 0.2, 0.3],
            metadata: {
              provider: "deterministic",
              model: "test-model",
              inputVersion: "skill-forge-test-v1",
              dims: 3
            }
          }
        ]
      ])
    };

    cachePreparedSkillEmbeddings(store, [skill], prepared);

    const cached = store.snapshot().skills.find((item) => item.id === skill.id);
    expect(cached?.embedding).toEqual([0.1, 0.2, 0.3]);
    expect(cached?.embeddingMetadata).toEqual({
      provider: "deterministic",
      model: "test-model",
      inputVersion: "skill-forge-test-v1",
      dims: 3
    });
    expect(cached?.updatedAt).toBe("2026-07-05T02:45:00.000Z");
  });

  it("resolves the actor owner for native mutations and fails closed when no active member maps", () => {
    const input = executionInput();
    expect(actorOwnerIdForNativeMutation(input.store!, input, "memory.record")).toBe("user_avenox");

    const dataset: HubDataset = {
      ...createDemoDataset(),
      actors: [
        ...createDemoDataset().actors,
        {
          id: "agent_orphan",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          ownerId: "user_orphan",
          surface: "codex",
          label: "Orphan",
          runtimeFamily: "coding-agent",
          connectionMode: "cli",
          capabilities: ["context-read"],
          displayName: "Orphan"
        }
      ]
    };
    const orphanStore = new InMemoryHubStore(dataset);
    const orphanInput = executionInput({ dataset, store: orphanStore, actorId: "agent_orphan" });

    expect(() => actorOwnerIdForNativeMutation(orphanStore, orphanInput, "memory.record")).toThrow(
      "memory.record requires an actor bound to a workspace member."
    );
  });
});
