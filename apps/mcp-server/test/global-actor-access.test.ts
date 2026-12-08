import { createDemoDataset, createHubToken } from "@serai/core";
import type { AgentEnrollment, WorkspaceMember } from "@serai/core";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeferredToolEntry } from "../src/tool-loader.js";
import type { RuntimeStoreExtras } from "../src/server-context.js";

type RuntimeRefresh = NonNullable<RuntimeStoreExtras["refresh"]>;

const SECRET = "test-global-actor-access-secret-not-real";
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_readonly";
const ENROLLMENT_ID = "enroll_readonly_sec02";
const OWNER_ID = "user_reader";
const CROSS_WORKSPACE_ID = "ws_cross_owner_global";
const CROSS_ACTOR_ID = "agent_surface_b";
const CROSS_ENROLLMENT_ID = "enroll_surface_b_sec02";
const CROSS_USER_A = "user_cross_a";
const CROSS_USER_B = "user_cross_b";
const CROSS_PRIVATE_CONTEXT = "actor-b-seat-private-global-context";
const ENV_KEYS = [
  "SERAI_RUNTIME_MODE",
  "SERAI_STORE_PATH",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_HUB_TOKEN_SECRET",
  "SUPABASE_JWT_SECRET",
  "SERAI_HUB_TOKEN",
  "SERAI_ALLOW_UNAUTHENTICATED_HUB",
  "SERAI_MCP_SURFACE",
  "SERAI_REPO_ROOT"
] as const;
type EnvKey = (typeof ENV_KEYS)[number];
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]])) as Record<EnvKey, string | undefined>;

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = SECRET;
process.env.SUPABASE_JWT_SECRET = "";
process.env.SERAI_HUB_TOKEN = "";
process.env.SERAI_ALLOW_UNAUTHENTICATED_HUB = "";
process.env.SERAI_REPO_ROOT = "";
process.env.SERAI_MCP_SURFACE = "claude-desktop";

// Intentional test module-boundary import: the runtime backend and auth posture are
// selected from environment variables when server-context is first evaluated.
const { executeToolEntry, jsonResponse, getRuntimeStore, getRuntimeStoreExtras } = await import("../src/server-context.js");
const runtimeStoreExtras = getRuntimeStoreExtras();
const runtimeStore = getRuntimeStore();

const seed = createDemoDataset();
const observerMember = seed.members.find((member) => member.id === "member_observer");
if (!observerMember) throw new Error("demo dataset is missing member_observer");
const activeObserverMember: WorkspaceMember = observerMember;
const demoWorkspace = seed.workspaces.find((workspace) => workspace.id === WORKSPACE_ID);
const ownerMember = seed.members.find((member) => member.id === "member_owner");
const readonlyActor = seed.actors.find((actor) => actor.id === ACTOR_ID);
const enrollmentTemplate = seed.agentEnrollments[0];
if (!demoWorkspace || !ownerMember || !readonlyActor || !enrollmentTemplate) {
  throw new Error("demo dataset is missing cross-owner fixture templates");
}
const enrollmentFixture: AgentEnrollment = enrollmentTemplate;
const crossWorkspace = {
  ...demoWorkspace,
  id: CROSS_WORKSPACE_ID,
  ownerId: CROSS_USER_A,
  slug: "cross-owner-global",
  name: "Cross Owner Global"
};
const crossOwnerMember = {
  ...ownerMember,
  id: "member_cross_a",
  workspaceId: CROSS_WORKSPACE_ID,
  userId: CROSS_USER_A
};
const crossActorMember = {
  ...observerMember,
  id: "member_cross_b",
  workspaceId: CROSS_WORKSPACE_ID,
  userId: CROSS_USER_B,
  status: "active" as const
};
const crossActor = {
  ...readonlyActor,
  id: CROSS_ACTOR_ID,
  workspaceId: CROSS_WORKSPACE_ID,
  projectId: undefined,
  ownerId: CROSS_USER_B,
  surface: "claude-desktop" as const,
  label: "Surface B",
  displayName: "Surface B",
  capabilities: [...readonlyActor.capabilities]
};
const originalRefresh = runtimeStoreExtras.refresh;

function ensureEnrollment(input: {
  id: string;
  agentId: string;
  workspaceId: string;
  claimedBy: string;
  surface: string;
}): void {
  const enrollments = runtimeStore.snapshot().agentEnrollments;
  const existing = enrollments.find((item) => item.id === input.id);
  const next: AgentEnrollment = {
    ...enrollmentFixture,
    id: input.id,
    agentId: input.agentId,
    tokenHash: `${input.id}_durable_token_hash`,
    tokenPreview: "…sec02",
    status: "claimed" as const,
    claimedBy: input.claimedBy,
    claimedWorkspaceId: input.workspaceId,
    claimExpiresAt: enrollmentFixture.claimExpiresAt,
    createdAt: enrollmentFixture.createdAt,
    metadata: { surface: input.surface }
  };
  if (existing) Object.assign(existing, next);
  else enrollments.push(next);
}

function entry(handler: DeferredToolEntry["handler"]): DeferredToolEntry {
  return { description: "focused actor access boundary", inputSchema: {}, handler, options: {} };
}

function mintToken(actorId?: string, scopeMode: "project" | "workspace-global" = "project"): string {
  return createHubToken({
    secret: SECRET,
    userId: OWNER_ID,
    workspaceId: WORKSPACE_ID,
    actorId,
    enrollmentId: actorId === ACTOR_ID ? ENROLLMENT_ID : undefined,
    scopeMode,
    expiresInSeconds: 900
  }).token;
}

function setObserverStatus(status: WorkspaceMember["status"]): void {
  runtimeStore.updateWorkspaceMember({ ...activeObserverMember, status });
}

function removeCrossWorkspaceFixture(): void {
  const dataset = runtimeStore.snapshot();
  dataset.actors.splice(0, dataset.actors.length, ...dataset.actors.filter((actor) => actor.workspaceId !== CROSS_WORKSPACE_ID));
  dataset.members.splice(0, dataset.members.length, ...dataset.members.filter((member) => member.workspaceId !== CROSS_WORKSPACE_ID));
  dataset.workspaces.splice(0, dataset.workspaces.length, ...dataset.workspaces.filter((workspace) => workspace.id !== CROSS_WORKSPACE_ID));
  dataset.agentEnrollments.splice(
    0,
    dataset.agentEnrollments.length,
    ...dataset.agentEnrollments.filter((enrollment) => enrollment.claimedWorkspaceId !== CROSS_WORKSPACE_ID)
  );
}

function resetCrossWorkspaceFixture(includeActor: boolean): void {
  removeCrossWorkspaceFixture();
  runtimeStore.appendWorkspace(crossWorkspace);
  runtimeStore.appendWorkspaceMember(crossOwnerMember);
  runtimeStore.appendWorkspaceMember(crossActorMember);
  if (includeActor) {
    runtimeStore.appendActor(crossActor);
    ensureEnrollment({
      id: CROSS_ENROLLMENT_ID,
      agentId: CROSS_ACTOR_ID,
      workspaceId: CROSS_WORKSPACE_ID,
      claimedBy: CROSS_USER_B,
      surface: "claude-desktop"
    });
  }
}

function mintCrossToken(actorId?: string): string {
  return createHubToken({
    secret: SECRET,
    userId: CROSS_USER_A,
    workspaceId: CROSS_WORKSPACE_ID,
    actorId,
    enrollmentId: actorId === CROSS_ACTOR_ID ? CROSS_ENROLLMENT_ID : undefined,
    expiresInSeconds: 900
  }).token;
}

function responsePayload(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== "object" || Array.isArray(result) || !("content" in result)) {
    throw new Error("expected MCP response object");
  }
  const content = result.content;
  if (!Array.isArray(content) || !content[0] || typeof content[0] !== "object" || !("text" in content[0])) {
    throw new Error("expected MCP text content");
  }
  const text = content[0].text;
  if (typeof text !== "string") throw new Error("expected MCP text string");
  return JSON.parse(text) as Record<string, unknown>;
}

beforeEach(() => {
  process.env.SERAI_HUB_TOKEN_SECRET = SECRET;
  process.env.SUPABASE_JWT_SECRET = "";
  process.env.SERAI_HUB_TOKEN = "";
  process.env.SERAI_ALLOW_UNAUTHENTICATED_HUB = "";
  process.env.SERAI_REPO_ROOT = "";
  process.env.SERAI_MCP_SURFACE = "claude-desktop";
  setObserverStatus("active");
  const liveReadonlyActor = runtimeStore.snapshot().actors.find((actor) => actor.id === ACTOR_ID);
  if (liveReadonlyActor) liveReadonlyActor.capabilities = [...readonlyActor.capabilities];
  ensureEnrollment({
    id: ENROLLMENT_ID,
    agentId: ACTOR_ID,
    workspaceId: WORKSPACE_ID,
    claimedBy: OWNER_ID,
    surface: "cli"
  });
  resetCrossWorkspaceFixture(false);
  runtimeStoreExtras.refresh = vi.fn(async () => undefined) as unknown as RuntimeRefresh;
  vi.clearAllMocks();
});

afterAll(() => {
  setObserverStatus("active");
  removeCrossWorkspaceFixture();
  runtimeStoreExtras.refresh = originalRefresh;
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("scoped MCP actor access gate", () => {
  it("rejects an actorless workspace-global JWT before hydration or handler execution", async () => {
    const handler = vi.fn(async () => jsonResponse({ goals: [{ id: "must_not_render" }] }));
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);
    const receiptCount = runtimeStore.snapshot().receipts.length;

    await expect(executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: mintToken()
    })).rejects.toThrow("An authenticated actor is required for scoped MCP tools.");

    expect(refresh).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStore.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("rejects an actorless project-bound JWT before hydration or handler execution", async () => {
    const token = createHubToken({
      secret: SECRET,
      userId: OWNER_ID,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      expiresInSeconds: 900
    }).token;
    const handler = vi.fn(async () => jsonResponse({ goals: [{ id: "must_not_render" }] }));
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);
    const receiptCount = runtimeStore.snapshot().receipts.length;

    await expect(executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: token
    })).rejects.toThrow("An authenticated actor is required for scoped MCP tools.");

    expect(refresh).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(runtimeStore.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("does not derive a sole actor B by surface for an actorless user A token", async () => {
    resetCrossWorkspaceFixture(true);
    let deliveredContext: string | undefined;
    const handler = vi.fn(async (input: Record<string, unknown>) => {
      const derivedActor = runtimeStore.snapshot().actors.find((actor) =>
        actor.workspaceId === input.workspaceId && actor.surface === input.surface
      );
      deliveredContext = derivedActor ? CROSS_PRIVATE_CONTEXT : undefined;
      return jsonResponse({ context: deliveredContext });
    });
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);

    await expect(executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: mintCrossToken()
    })).rejects.toThrow("An authenticated actor is required for scoped MCP tools.");

    expect(refresh).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(deliveredContext).toBeUndefined();
  });

  it("rejects an actor-owner mismatch before hydration", async () => {
    resetCrossWorkspaceFixture(true);
    const order: string[] = [];
    const refresh = vi.fn(async (
      _scopeInput: Record<string, unknown> = {},
      options?: { sections?: readonly string[] }
    ) => {
      order.push(options?.sections?.join(",") ?? "all");
    });
    runtimeStoreExtras.refresh = refresh as unknown as RuntimeRefresh;
    let deliveredContext: string | undefined;
    const handler = vi.fn(async () => {
      order.push("handler");
      deliveredContext = CROSS_PRIVATE_CONTEXT;
      return jsonResponse({ context: deliveredContext });
    });
    const receiptCount = runtimeStore.snapshot().receipts.length;

    await expect(executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: mintCrossToken(CROSS_ACTOR_ID)
    })).rejects.toThrow(`Hub token user does not own actor ${CROSS_ACTOR_ID}.`);

    expect(refresh).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
    expect(deliveredContext).toBeUndefined();
    expect(runtimeStore.snapshot().receipts).toHaveLength(receiptCount);
  });

  it.each([
    ["omitted-project", undefined],
    ["project-scoped", PROJECT_ID]
  ] as const)("rejects a roleless %s goals read after kernel hydration but before full hydration", async (_scope, projectId) => {
    const order: string[] = [];
    const refresh = vi.fn(async (
      _scopeInput: Record<string, unknown> = {},
      options?: { sections?: readonly string[] }
    ) => {
      order.push(options?.sections?.join(",") ?? "all");
      if (options?.sections?.every((section) => section === "kernel")) {
        // Simulate the authoritative kernel refresh revealing that a previously
        // hydrated sibling membership row is now disabled.
        setObserverStatus("disabled");
      }
    });
    runtimeStoreExtras.refresh = refresh as unknown as RuntimeRefresh;
    let outputProduced = false;
    const handler = vi.fn(async () => {
      order.push("handler");
      outputProduced = true;
      return jsonResponse({ goals: [{ id: "must_not_render" }] });
    });
    const receiptCount = runtimeStore.snapshot().receipts.length;
    const input: Record<string, unknown> = {
      surface: "claude-desktop",
      hubToken: mintToken(ACTOR_ID)
    };
    if (projectId) input.projectId = projectId;

    await expect(executeToolEntry("hub_list_goals", entry(handler), input))
      .rejects.toThrow(`MCP actor ${ACTOR_ID} has no active access to workspace ${WORKSPACE_ID}.`);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      expect.objectContaining({ sections: ["kernel"] })
    );
    expect(refresh.mock.calls.map(([, refreshOptions]) => refreshOptions?.sections)).toEqual([["kernel"]]);
    expect(order).toEqual(["kernel"]);
    expect(handler).not.toHaveBeenCalled();
    expect(outputProduced).toBe(false);
    expect(runtimeStore.snapshot().receipts).toHaveLength(receiptCount);
  });

  it("allows an active-role workspace-global goals read after kernel then the tool's hydration diet", async () => {
    const liveReadonlyActor = runtimeStore.snapshot().actors.find((actor) => actor.id === ACTOR_ID)!;
    liveReadonlyActor.capabilities = [...liveReadonlyActor.capabilities, "workspace-global"];
    const order: string[] = [];
    const refresh = vi.fn(async (
      _scopeInput: Record<string, unknown> = {},
      options?: { sections?: readonly string[] }
    ) => {
      order.push(options?.sections?.join(",") ?? "all");
    });
    runtimeStoreExtras.refresh = refresh as unknown as RuntimeRefresh;
    const handler = vi.fn(async (input: Record<string, unknown>) => {
      order.push("handler");
      return jsonResponse({ goals: [], workspaceId: input.workspaceId, actorId: input.actorId });
    });

    const result = await executeToolEntry("hub_list_goals", entry(handler), {
      surface: "claude-desktop",
      hubToken: mintToken(ACTOR_ID, "workspace-global")
    });

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenNthCalledWith(1,
      { workspaceId: WORKSPACE_ID, projectId: undefined },
      expect.objectContaining({ sections: ["kernel"] })
    );
    const secondCall = refresh.mock.calls[1]!;
    expect(secondCall[0]).toEqual({ workspaceId: WORKSPACE_ID, projectId: undefined });
    // The knowledge hydration honors the tool's configured diet; the invariant is
    // that it runs AFTER the kernel identity gate and carries the goals facet.
    expect(secondCall[1]?.sections ?? []).toEqual(expect.arrayContaining(["goals"]));
    expect(order).toEqual(["kernel", secondCall[1]?.sections?.join(",") ?? "all", "handler"]);
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID
      }),
      expect.objectContaining({
        scopedInput: expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          actorId: ACTOR_ID
        })
      })
    );
    expect(handler.mock.calls[0]![0].projectId).toBeUndefined();
    expect(responsePayload(result)).toEqual({ goals: [], workspaceId: WORKSPACE_ID, actorId: ACTOR_ID });
  });

  it("rejects hub_identify_agent when the durable actor role is inactive", async () => {
    setObserverStatus("disabled");
    const handler = vi.fn(async (input: Record<string, unknown>) => jsonResponse({ actorId: input.actorId }));
    const refresh = vi.mocked(runtimeStoreExtras.refresh!);

    await expect(executeToolEntry("hub_identify_agent", entry(handler), {
      hubToken: mintToken(ACTOR_ID)
    })).rejects.toThrow("Hub token actor has no active workspace role.");

    expect(refresh).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});
