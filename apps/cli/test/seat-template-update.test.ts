import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, type SeatTemplate } from "@serai/core";
import { handleIdentityCommand } from "../src/handlers/identity.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

describe("seat-template:update status flag handling", () => {
  const originalArgv = process.argv;
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-06-10T12:00:00.000Z"); });
  afterEach(() => { process.argv = originalArgv; vi.useRealTimers(); });
  it.each(["active", "archived"] as const)("preserves %s status when seatStatus has the parser default draft", async (status) => {
    const dataset = createDemoDataset();
    const runtimeStore = new InMemoryHubStore(dataset);
    const created = runtimeStore.createSeatTemplate({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      label: "Custom Unique Role A",
      baseRole: "operator"
    });

    runtimeStore.updateSeatTemplate({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, key: created.template.key, patch: { status }
    });
    expect(runtimeStore.snapshot().seatTemplates.find((template) => template.id === created.template.id)?.status).toBe(status);

    // In CLI execution, index.ts sets default: "draft" on Flags.string({ name: "seatStatus" }).
    // When the user runs `hub seat-template:update --template <key> --label "New Label"`,
    // oclif passes flags.seatStatus = "draft".
    const updated = await handleIdentityCommand({
      command: "seat-template:update",
      flags: {
        template: created.template.key,
        label: "Custom Unique Role A Updated",
        seatStatus: "draft"
      },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: async () => ({}),
      resolveInvitedBy: () => "user_avenox"
    }) as { template: { label: string; status: string } };

    expect(updated.template.label).toBe("Custom Unique Role A Updated");
    expect(updated.template.status).toBe(status);
  });

  it("allows explicitly updating status to archived or active", async () => {
    const dataset = createDemoDataset();
    const runtimeStore = new InMemoryHubStore(dataset);
    const created = runtimeStore.createSeatTemplate({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      label: "Custom Unique Role B",
      baseRole: "viewer"
    });

    const archived = await handleIdentityCommand({
      command: "seat-template:update",
      flags: {
        template: created.template.key,
        seatStatus: "archived"
      },
      runtimeStore,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: async () => ({}),
      resolveInvitedBy: () => "user_avenox"
    }) as { template: { status: string } };

    expect(archived.template.status).toBe("archived");
  });
  it.each(["--seatStatus", "--seatStatus=draft"])("refuses an explicitly requested draft status via %s without a mutation", async (flag) => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const created = runtimeStore.createSeatTemplate({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, label: "Explicit Draft Probe", baseRole: "viewer"
    });
    const before = structuredClone(runtimeStore.snapshot());
    process.argv = [originalArgv[0]!, originalArgv[1]!, "seat-template", "update", flag, ...(flag.includes("=") ? [] : ["draft"])];
    await expect(handleIdentityCommand({
      command: "seat-template:update", flags: { template: created.template.key, label: "Changed", seatStatus: "draft" },
      runtimeStore, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      invokeGovernedCliTool: async () => ({}), resolveInvitedBy: () => "user_avenox"
    })).rejects.toThrow('Unknown seat template status "draft"');
    expect(runtimeStore.snapshot()).toEqual(before);
  });

});


describe("seat-template:update description flag handling", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-06-10T12:00:00.000Z"); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["omitted aliases", {}, "Original description"],
    ["empty body", { body: "" }, undefined],
    ["empty content", { content: "" }, undefined],
    ["nonempty body", { body: "  New body  " }, "New body"],
    ["nonempty content", { content: "  New content  " }, "New content"],
    ["body precedence", { body: "Preferred", content: "Fallback" }, "Preferred"],
    ["empty body precedence", { body: "", content: "Fallback" }, undefined],
    ["empty content with body", { body: "Preferred", content: "" }, "Preferred"],
    ["both empty", { body: "", content: "" }, undefined],
    ["whitespace body", { body: " \t ", content: "Fallback" }, undefined],
    ["whitespace content", { content: " \t " }, undefined]
  ] as const)("honors %s", async (_label, flags, description) => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const { template } = runtimeStore.createSeatTemplate({
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      label: "Description Probe", description: "Original description", baseRole: "viewer"
    });
    const result = await handleIdentityCommand({
      command: "seat-template:update", flags: { template: template.key, ...flags },
      runtimeStore, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      invokeGovernedCliTool: async () => ({}), resolveInvitedBy: () => "user_avenox"
    }) as { template: SeatTemplate };

    expect(result.template.description).toBe(description);
    expect(runtimeStore.snapshot().seatTemplates.find((item) => item.id === template.id)?.description).toBe(description);
    expect(result.template).toMatchObject({
      id: template.id, key: template.key, label: template.label, status: template.status,
      baseRole: template.baseRole, riskCeiling: template.riskCeiling,
      defaultAudience: template.defaultAudience, capabilities: template.capabilities,
      toolDefaults: template.toolDefaults, isDefault: template.isDefault
    });
  });
});
