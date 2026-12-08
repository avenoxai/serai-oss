import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const planJanitorOnStore = vi.hoisted(() => vi.fn(async (
  _store: unknown,
  input: Record<string, unknown>
) => ({ forwardedBenchPurge: input.benchPurge })));

vi.mock("@serai/core", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...(actual as object), planJanitorOnStore };
});

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { toolLoader } from "../src/server-context.js";
import { registerLifecycleTools } from "../src/tools/lifecycle.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp" as const
};

registerLifecycleTools();

async function invokePlan(input: Record<string, unknown>): Promise<void> {
  const entry = toolLoader.getEntry("hub_lifecycle_plan");
  expect(entry).toBeDefined();
  const store = new InMemoryHubStore(createDemoDataset());
  await entry!.handler(input, {
    dataset: store.snapshot(),
    store,
    scopedInput: input
  });
}

beforeEach(() => {
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  planJanitorOnStore.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("hub_lifecycle_plan bench purge passthrough", () => {
  it("forwards an explicit coverage-gated posture to the core planner", async () => {
    await invokePlan({
      ...SCOPE,
      benchPurge: "coverage-gated",
      idempotencyKey: "mcp-bench-purge-forwarded"
    });

    expect(planJanitorOnStore).toHaveBeenCalledOnce();
    expect(planJanitorOnStore.mock.calls[0]?.[1]).toMatchObject({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      benchPurge: "coverage-gated"
    });
  });

  it("preserves an omitted posture so core retains ownership of the blocked default", async () => {
    await invokePlan({
      ...SCOPE,
      idempotencyKey: "mcp-bench-purge-default"
    });

    expect(planJanitorOnStore).toHaveBeenCalledOnce();
    expect(planJanitorOnStore.mock.calls[0]?.[1]).toHaveProperty("benchPurge", undefined);
  });
});
