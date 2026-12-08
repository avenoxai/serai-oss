import { createDemoDataset, createSkillCandidate } from "@serai/core";
import { describe, expect, it } from "vitest";
import {
  HERMES_CURATOR_TRANSITION_TOOL,
  decideHermesCuratorTransition
} from "../src/hermes-curator-governance.js";

function datasetWithHermesSkill(status: "candidate" | "active" | "deprecated" | "archived" = "active") {
  const dataset = createDemoDataset();
  dataset.skills = [createSkillCandidate({
    id: "skill_hermes_curator",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: "curator-owned",
    description: "Hermes curator integration fixture",
    triggerReason: "Exercise native lifecycle governance",
    status,
    origin: "background-review",
    draftContent: "---\nname: curator-owned\ndescription: fixture\n---\n# Fixture\n",
    evidence: { lifecycleAuthority: "hermes-native" }
  })];
  return dataset;
}

const archiveTransition = {
  transition_id: "transition-archive-1",
  skill_name: "curator-owned",
  action: "archive",
  from_state: "active",
  to_state: "archived",
  reason: "inactive past archive cutoff"
};

describe("Hermes curator lifecycle governance", () => {
  it("uses a stable synthetic native operation name", () => {
    expect(HERMES_CURATOR_TRANSITION_TOOL).toBe("hermes.curator.transition");
  });

  it("defers archive until the existing Serai lifecycle reaches archived", () => {
    const decision = decideHermesCuratorTransition({
      dataset: datasetWithHermesSkill("active"),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      transition: archiveTransition
    });

    expect(decision).toMatchObject({
      permission: "ask",
      category: "governed-needs-approval",
      candidateId: "skill_hermes_curator",
      transitionId: "transition-archive-1",
      action: "archive"
    });
  });

  it.each(["archived", "deprecated"] as const)(
    "allows Hermes to apply after Serai records the reversible %s decision",
    (status) => {
      expect(decideHermesCuratorTransition({
        dataset: datasetWithHermesSkill(status),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        transition: archiveTransition
      })).toMatchObject({ permission: "allow", category: "governed-allow" });
    }
  );

  it("fails closed when archive has no exact Hermes-native canonical skill", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const decision = decideHermesCuratorTransition({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      transition: archiveTransition
    });
    expect(decision.permission).toBe("ask");
    expect(decision.candidateId).toBeUndefined();
  });

  it("denies an ambiguous or non-Hermes custody match", () => {
    const dataset = datasetWithHermesSkill();
    dataset.skills.push({ ...dataset.skills[0]!, id: "skill_hermes_curator_duplicate" });
    expect(decideHermesCuratorTransition({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      transition: archiveTransition
    }).permission).toBe("deny");

    const foreign = datasetWithHermesSkill();
    foreign.skills[0]!.evidence = { lifecycleAuthority: "serai-native" };
    expect(decideHermesCuratorTransition({
      dataset: foreign,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      transition: archiveTransition
    }).permission).toBe("deny");
  });

  it.each([
    ["mark-stale", "active", "stale"],
    ["reactivate", "stale", "active"]
  ] as const)("allows receipted local %s telemetry without a second lifecycle mutator", (action, fromState, toState) => {
    expect(decideHermesCuratorTransition({
      dataset: datasetWithHermesSkill("active"),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      transition: {
        transition_id: `transition-${action}`,
        skill_name: "curator-owned",
        action,
        from_state: fromState,
        to_state: toState
      }
    })).toMatchObject({ permission: "allow", category: "governed-allow", action });
  });

  it("denies malformed or unsupported transition input", () => {
    expect(decideHermesCuratorTransition({
      dataset: datasetWithHermesSkill(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      transition: { skill_name: "../../escape", action: "delete" }
    }).permission).toBe("deny");
  });
});
