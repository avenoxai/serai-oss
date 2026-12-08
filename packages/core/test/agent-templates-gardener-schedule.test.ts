import { describe, expect, it } from "vitest";
import { validateAgentTemplateManifest } from "../src/agent-templates.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { AgentTemplateManifest } from "../src/types.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
const now = "2026-06-21T19:00:00.000Z";

function gardenerTemplate(): AgentTemplateManifest {
  return {
    version: "serai.template.v1",
    id: "skill-gardener-template",
    templateVersion: "1.0.0",
    displayName: "Skill Gardener Template",
    description: "Provisions an explicit slow-loop skill gardener schedule.",
    targetSurfaces: ["codex"],
    schedules: [
      {
        name: "Weekly skill gardener",
        targetKind: "gardener",
        intervalMinutes: 1440
      }
    ]
  };
}

describe("agent template gardener schedules", () => {
  it("validates, plans, and installs explicit gardener schedules without a targetRef", () => {
    const manifest = gardenerTemplate();
    expect(validateAgentTemplateManifest(manifest)).toMatchObject({ valid: true, errors: [] });

    const store = new InMemoryHubStore(createDemoDataset());
    store.importAgentTemplate({ ...scope, manifest, publish: true, now });

    const plan = store.planAgentTemplateInstall({
      ...scope,
      surface: "codex",
      slug: manifest.id,
      now
    });
    expect(plan.steps).toContainEqual(expect.objectContaining({
      kind: "schedule",
      ref: "Weekly skill gardener",
      action: "create"
    }));

    store.installAgentTemplate({
      ...scope,
      surface: "codex",
      slug: manifest.id,
      now
    });
    const schedule = store.snapshot().workflowSchedules.find((item) => item.name === "Weekly skill gardener");

    expect(schedule).toMatchObject({
      targetKind: "gardener",
      intervalMinutes: 1440
    });
    expect(schedule?.targetRecipeSlug).toBeUndefined();
    expect(schedule?.targetToolName).toBeUndefined();
    expect(schedule?.targetWorkflowId).toBeUndefined();
  });
});
