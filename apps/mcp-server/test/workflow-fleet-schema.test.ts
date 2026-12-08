import { describe, expect, it } from "vitest";
import { FLEET_LANE_CATEGORIES, FLEET_LANE_ROLES } from "@serai/core";
import { z, type ZodRawShape } from "zod";
import { describePublishedInputSchema, publishToolSchema } from "../src/published-schema.js";

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { getRuntimeStore, toolLoader } = await import("../src/server-context.js");
const runtimeStore = getRuntimeStore();
const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
registerWorkflowsTools();

function inputSchema(name: "hub_delegate_task" | "hub_delegate_batch") {
  const entry = toolLoader.getEntry(name);
  expect(entry, `${name} must be registered`).toBeDefined();
  return entry!.inputSchema as ZodRawShape;
}

async function invoke(name: string, input: Record<string, unknown>): Promise<any> {
  const entry = toolLoader.getEntry(name);
  expect(entry, `${name} must be registered`).toBeDefined();
  const response = await entry!.handler(input);
  return JSON.parse(response.content[0].text);
}

describe("workflow fleet MCP schemas", () => {
  it("preserves optional declared join and verification inputs through schema parsing", () => {
    const schema = z.object(inputSchema("hub_delegate_batch")).strict();
    expect(schema.parse({ items: [{ instructions: "Verified group" }], joinPolicy: "all", requireFleetVerification: true }))
      .toMatchObject({ joinPolicy: "all", requireFleetVerification: true });
    expect(schema.parse({ items: [{ instructions: "Legacy group" }] }).joinPolicy).toBeUndefined();
  });

  it("publishes the core role and category vocabularies for a delegated task", () => {
    const raw = inputSchema("hub_delegate_task");
    const described = describePublishedInputSchema(
      publishToolSchema("hub_delegate_task", raw, { stripScope: true })
    );

    expect(described.laneRole).toMatchObject({
      type: "enum",
      required: false,
      values: [...FLEET_LANE_ROLES]
    });
    expect(described.fleetCategory).toMatchObject({
      type: "enum",
      required: false,
      values: [...FLEET_LANE_CATEGORIES]
    });
  });

  it("accepts every canonical role/category and rejects schema drift before dispatch", () => {
    const taskSchema = z.object(inputSchema("hub_delegate_task")).strict();
    expect(taskSchema.parse({ instructions: "inspect", dependsOn: ["task-a"] }).dependsOn).toEqual(["task-a"]);
    for (const laneRole of FLEET_LANE_ROLES) {
      expect(taskSchema.parse({ instructions: "inspect", laneRole }).laneRole).toBe(laneRole);
    }
    for (const fleetCategory of FLEET_LANE_CATEGORIES) {
      expect(taskSchema.parse({ instructions: "inspect", fleetCategory }).fleetCategory).toBe(fleetCategory);
    }

    expect(() => taskSchema.parse({ instructions: "inspect", laneRole: "security-reviewer" }))
      .toThrow(/Invalid enum value/);
    expect(() => taskSchema.parse({ instructions: "inspect", fleetCategory: "implementation" }))
      .toThrow(/Invalid enum value/);
  });

  it("applies the same closed vocabularies to every delegate-batch item", () => {
    const batchSchema = z.object(inputSchema("hub_delegate_batch")).strict();
    const parsed = batchSchema.parse({
      items: [
        { instructions: "implement", laneRole: "executor", fleetCategory: "standard", dependsOn: ["task-a"] },
        { instructions: "review", laneRole: "code-reviewer", fleetCategory: "gate" }
      ]
    });

    expect(parsed.items.map((item: { laneRole?: string }) => item.laneRole))
      .toEqual(["executor", "code-reviewer"]);
    expect(parsed.items[0]!.dependsOn).toEqual(["task-a"]);
    expect(() => batchSchema.parse({
      items: [{ instructions: "implement", laneRole: "executor", fleetCategory: "implementation" }]
    })).toThrow(/Invalid enum value/);
    expect(() => batchSchema.parse({
      items: [{ instructions: "review", laneRole: "security-reviewer", fleetCategory: "gate" }]
    })).toThrow(/Invalid enum value/);
  });

  it("filters a relevant skill whose execution requirements conflict with the assigned MCP lane", async () => {
    const dataset = runtimeStore.snapshot();
    const priorSkills = dataset.skills;
    const baseSkill = priorSkills[0]!;
    dataset.skills = [{
      ...baseSkill,
      id: "skill_mcp_incompatible_browser_queue",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Browser Queue Retry",
      description: "Repair browser queue retry automation.",
      triggerReason: "browser queue retry automation",
      status: "active",
      metadata: {
        providers: ["claude"],
        surfaces: ["web"],
        taskKinds: ["reviewer"]
      },
      evidence: {},
      draftManifest: {}
    }];
    try {
      const delegated = runtimeStore.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "claude-code",
        instructions: "Repair browser queue retry automation in the assigned lane.",
        assignedActorId: "agent_codex",
        assignedSurface: "codex",
        providerAdapter: "codex/gpt-5.6-sol/xhigh",
        laneRole: "executor",
        laneClaims: ["apps/mcp-server/src/tools/workflows.ts"],
        idempotencyKey: "mcp-brief-execution-context"
      });

      const result = await invoke("hub_build_delegation_brief", {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        taskId: delegated.task.id
      });

      expect(result.brief).not.toContain("Browser Queue Retry");
    } finally {
      dataset.skills = priorSkills;
    }
  });
});
