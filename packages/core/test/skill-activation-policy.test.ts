import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveSkillActivationPolicy } from "../src/skill-activation-policy.js";
import type { HubDataset } from "../src/types.js";

function clearHarnessProfiles(dataset: HubDataset): void {
  dataset.harnessProfiles = [];
}

function setWorkspaceActivationMode(dataset: HubDataset, mode: "autonomous" | "manual-review"): void {
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("missing demo workspace");

  const currentSkillForge =
    workspace.settings?.skillForge && typeof workspace.settings.skillForge === "object" && !Array.isArray(workspace.settings.skillForge)
      ? workspace.settings.skillForge as Record<string, unknown>
      : {};

  workspace.settings = {
    ...(workspace.settings ?? {}),
    skillForge: {
      ...currentSkillForge,
      activationMode: mode
    }
  };
}

describe("resolveSkillActivationPolicy", () => {
  it("defaults to manual review when no harness profile or workspace setting applies", () => {
    const dataset = createDemoDataset();
    clearHarnessProfiles(dataset);

    const policy = resolveSkillActivationPolicy(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });

    expect(policy).toMatchObject({
      mode: "manual-review",
      source: "default"
    });
    expect(policy.reason).toContain("skillForge.activationMode=autonomous");
    expect(policy.reason).not.toContain("skillForge.autonomyMode");
    expect(policy.reason).not.toContain("auto_bounded");
  });

  it("uses the documented workspace setting key to enable autonomous activation", () => {
    const dataset = createDemoDataset();
    clearHarnessProfiles(dataset);
    setWorkspaceActivationMode(dataset, "autonomous");

    const policy = resolveSkillActivationPolicy(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });

    expect(policy).toMatchObject({
      mode: "autonomous",
      source: "workspace-settings"
    });
    expect(policy.reason).toContain("skillForge.activationMode=autonomous");
  });
});
