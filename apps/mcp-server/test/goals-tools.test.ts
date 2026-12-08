import { createHubToken } from "@serai/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { RuntimeStoreExtras } from "../src/server-context.js";

type RuntimeRefresh = NonNullable<RuntimeStoreExtras["refresh"]>;

const SECRET = "test-mcp-goal-link-secret-not-real";
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = SECRET;
process.env.SUPABASE_JWT_SECRET = "";
process.env.SERAI_HUB_TOKEN = "";
process.env.SERAI_REPO_ROOT = "";
process.env.SERAI_MCP_SURFACE = "claude-desktop";

const {
  executeToolEntry,
  getRuntimeStore,
  getRuntimeStoreExtras,
  toolLoader
} = await import("../src/server-context.js");
const runtimeStoreExtras = getRuntimeStoreExtras();
const runtimeStore = getRuntimeStore();
const { registerGoalsTools } = await import("../src/tools/goals.js");
registerGoalsTools();

const originalRefresh = runtimeStoreExtras.refresh;

afterAll(() => {
  runtimeStoreExtras.refresh = originalRefresh;
});

function responsePayload(result: unknown): Record<string, any> {
  if (!result || typeof result !== "object" || !("content" in result)) {
    throw new Error("expected MCP response object");
  }
  const content = (result as { content: Array<{ text?: unknown }> }).content;
  const text = content[0]?.text;
  if (typeof text !== "string") throw new Error("expected MCP text response");
  return JSON.parse(text) as Record<string, any>;
}

function mintToken(): string {
  return createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId: SCOPE.workspaceId,
    actorId: SCOPE.actorId,
    expiresInSeconds: 900
  }).token;
}

describe("goals MCP tools", () => {
  it("hydrates documents before linking one from a cold process snapshot", async () => {
    const document = runtimeStore.upsertDocument({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: "codex",
      path: "notes/mcp-goal-link-target.md",
      title: "MCP goal link target",
      content: "A document that must be hydrated before the MCP goal-link handler snapshots its store."
    }).document;
    const goal = runtimeStore.createGoalProfile({
      dataset: runtimeStore.snapshot(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "Cold MCP document link"
    }).profile;
    const durableDocuments = structuredClone(runtimeStore.snapshot().documents);
    runtimeStore.snapshot().documents = [];

    const refresh = vi.fn<RuntimeRefresh>(async (_scope, options) => {
      if (options?.sections?.includes("documents")) {
        runtimeStore.snapshot().documents = structuredClone(durableDocuments);
      } else if (options?.sections?.every((section) => section === "kernel")) {
        runtimeStore.snapshot().documents = [];
      }
    });
    runtimeStoreExtras.refresh = refresh;

    const entry = toolLoader.getEntry("hub_link_resource_to_goal");
    expect(entry).toBeDefined();
    const input = {
      surface: "claude-desktop",
      projectId: SCOPE.projectId,
      hubToken: mintToken(),
      goalId: goal.id,
      resourceKind: "document",
      resourceId: document.id,
      boost: 2
    };

    const gated = responsePayload(await executeToolEntry(
      "hub_link_resource_to_goal",
      entry!,
      input
    ));
    expect(gated.decision).toBe("needs_approval");
    expect(gated.approval?.id).toBeDefined();

    runtimeStore.decideApproval({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      approvalId: gated.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "exercise the approved MCP document-link path",
      ownerOverride: true
    });

    const executed = responsePayload(await executeToolEntry(
      "hub_link_resource_to_goal",
      entry!,
      { ...input, approvalId: gated.approval.id }
    ));
    expect(executed.decision, executed.reason).toBe("executed");
    expect(executed.link).toMatchObject({
      goalId: goal.id,
      resourceKind: "document",
      resourceId: document.id
    });
    expect(refresh.mock.calls.some(([, options]) =>
      options?.sections?.includes("documents")
    )).toBe(true);
  });
});
