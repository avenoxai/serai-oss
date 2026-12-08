import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildContextBundle,
  evaluateSkillHintExecutionContextFit,
  evaluateSkillHintRoleFit,
  extractSkillHintExecutionRequirements,
  selectDelegationSkillPointers,
  selectSkillHintCandidatesDetailed,
  type SkillHintExecutionContext
} from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { SkillCandidate } from "../src/types.js";

const NOW = "2026-08-23T12:00:00.000Z";

function executionSkill(overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  const base = createDemoDataset().skills[0]!;
  return {
    ...base,
    id: overrides.id ?? "skill_execution_context",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: overrides.name ?? "Browser Queue Retry",
    description: overrides.description ?? "Inspect browser queue retries.",
    triggerReason: overrides.triggerReason ?? "browser queue retry automation",
    status: "active",
    ...overrides
  };
}

function selectPointers(skill: SkillCandidate, executionContext?: SkillHintExecutionContext) {
  const dataset = createDemoDataset();
  dataset.skills = [skill];
  return selectDelegationSkillPointers(dataset, {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    text: "Repair assigned browser retries and queue automation",
    executionContext
  });
}

describe("delegation skill-hint execution context", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops a lexically relevant pointer on positive provider, surface, task-kind, and MCP mismatches with reasons", () => {
    const skill = executionSkill({
      evidence: {
        origin: {
          raw: {
            providers: ["claude"],
            surfaces: ["web", "chatgpt-desktop"],
            taskKinds: ["reviewer"]
          }
        }
      },
      draftManifest: {
        activation: {
          requirements: [{
            id: "browser-mcp",
            strength: "required",
            expression: { allOf: [{ kind: "mcp-server", server: "browser" }] }
          }]
        }
      }
    });

    const evaluation = evaluateSkillHintExecutionContextFit(skill, {
      provider: "codex/gpt-5.6-sol/high",
      surface: "codex",
      taskKind: "executor",
      mcpAvailable: false
    });

    expect(evaluation).toMatchObject({
      fit: "mismatch",
      requirements: {
        providers: ["claude"],
        surfaces: ["web", "chatgpt-desktop"],
        taskKinds: ["reviewer"],
        mcpRequired: true
      },
      mismatchDimensions: ["provider", "surface", "task-kind", "mcp-availability"]
    });
    expect(evaluation.reason).toMatch(/lane provider .*codex\/gpt-5\.6-sol\/high.*required providers \[claude\]/);
    expect(evaluation.reason).toMatch(/lane surface .*codex.*required surfaces \[web, chatgpt-desktop\]/);
    expect(evaluation.reason).toMatch(/lane task kind .*executor.*required task kinds \[reviewer\]/);
    expect(evaluation.reason).toMatch(/requires MCP.*unavailable/);
    expect(selectPointers(skill, {
      provider: "codex/gpt-5.6-sol/high",
      surface: "codex",
      taskKind: "executor",
      mcpAvailable: false
    })).toEqual([]);
  });

  it("fails open for every unknown context dimension and keeps the pointer", () => {
    const skill = executionSkill({
      metadata: {
        providers: ["claude"],
        surfaces: ["web"],
        taskKinds: ["reviewer"]
      },
      draftManifest: { requiredTools: ["mcp__browser__open"] }
    });

    expect(evaluateSkillHintExecutionContextFit(skill, {})).toMatchObject({
      fit: "compatible",
      mismatchDimensions: [],
      requirements: { mcpRequired: true }
    });
    expect(selectPointers(skill)).toEqual([{
      name: "Browser Queue Retry",
      slug: "browser-queue-retry",
      loadPath: ".agents/skills/browser-queue-retry"
    }]);
  });

  it("keeps a pointer when provider families, surface, delegate task kind, and MCP capability match", () => {
    const skill = executionSkill({
      metadata: {
        providers: ["codex"],
        surfaces: ["codex"],
        laneRoles: ["delegate"]
      },
      draftManifest: { requiredTools: ["mcp__browser__open"] }
    });

    expect(evaluateSkillHintExecutionContextFit(skill, {
      provider: "codex/gpt-5.6-sol/xhigh",
      surface: "codex",
      taskKind: "executor",
      mcpAvailable: true
    })).toMatchObject({ fit: "compatible", mismatchDimensions: [] });
    expect(selectPointers(skill, {
      provider: "codex/gpt-5.6-sol/xhigh",
      surface: "codex",
      taskKind: "executor",
      mcpAvailable: true
    })).toHaveLength(1);
  });

  it("records an execution-context rejection reason in detailed hint telemetry", () => {
    const skill = executionSkill({
      metadata: { surfaces: ["web"] },
      draftManifest: {}
    });
    const dataset = createDemoDataset();
    dataset.skills = [skill];
    dataset.skillUsage = [];
    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "Repair browser queue retry automation"
    });

    expect(selectSkillHintCandidatesDetailed(bundle, {
      executionContext: { surface: "codex" }
    })[0]).toMatchObject({
      skillId: skill.id,
      roleFit: "compatible",
      executionContextFit: "mismatch",
      selected: false,
      rejectReason: "execution-context-mismatch",
      executionContextMismatchReason: expect.stringMatching(/lane surface .*codex.*required surfaces \[web\]/)
    });

    expect(selectSkillHintCandidatesDetailed(bundle, { executionContext: {} })[0]).toMatchObject({
      skillId: skill.id,
      executionContextFit: "compatible",
      selected: true
    });
  });

  it("does not treat a recommended MCP clause or a non-MCP anyOf alternative as an MCP requirement", () => {
    const recommended = executionSkill({
      draftManifest: {
        activation: {
          requirements: [{
            id: "recommended-browser",
            strength: "recommended",
            expression: { allOf: [{ kind: "mcp-server", server: "browser" }] }
          }]
        }
      }
    });
    const alternative = executionSkill({
      id: "skill_mcp_alternative",
      draftManifest: {
        activation: {
          requirements: [{
            id: "browser-or-hub",
            strength: "required",
            expression: {
              anyOf: [
                { kind: "mcp-server", server: "browser" },
                { kind: "hub-tool", name: "browser.open" }
              ]
            }
          }]
        }
      }
    });

    expect(extractSkillHintExecutionRequirements(recommended).mcpRequired).toBe(false);
    expect(extractSkillHintExecutionRequirements(alternative).mcpRequired).toBe(false);
    expect(evaluateSkillHintExecutionContextFit(alternative, { mcpAvailable: false }).fit).toBe("compatible");
  });

  it("ignores malformed requirement metadata instead of manufacturing a mismatch", () => {
    const skill = executionSkill({
      metadata: {
        providers: [42, null],
        surfaces: { only: "web" },
        taskKinds: false
      },
      draftManifest: {
        requiredTools: { name: "mcp__browser__open" },
        activation: { requirements: [{ strength: "required", expression: "mcp-server" }] }
      }
    });

    expect(extractSkillHintExecutionRequirements(skill)).toEqual({
      providers: [],
      surfaces: [],
      taskKinds: [],
      mcpRequired: false
    });
    expect(evaluateSkillHintExecutionContextFit(skill, {
      provider: "codex",
      surface: "codex",
      taskKind: "executor",
      mcpAvailable: false
    })).toMatchObject({ fit: "compatible", mismatchDimensions: [] });
  });

  it("leaves the existing orchestrator-only role-fit gate authoritative and unchanged", () => {
    const skill = executionSkill({
      description: "Operator runbook for spawning and steering browser retry fleets.",
      triggerReason: "orchestrating browser queue retry fleets",
      draftManifest: {
        skillHintRoles: ["orchestrator"],
        compatibility: ["codex"]
      }
    });

    expect(evaluateSkillHintRoleFit(skill, "Assigned executor task: repair browser queue retries")).toEqual({
      fit: "mismatch",
      taskRole: "delegate",
      skillRole: "orchestrator-only",
      explicitRequest: false
    });
    expect(evaluateSkillHintExecutionContextFit(skill, { surface: "codex" }).fit).toBe("compatible");
    expect(selectPointers(skill, { surface: "codex" })).toEqual([]);
  });
});
