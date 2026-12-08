import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cliDispatchHydrationOptions } from "@serai/core";

import { activeRoleKernelHydrationOptions } from "../src/dispatch/helpers.js";
import {
  createBudgetStore, DB_NOW, DB_SCOPE, pinDbBudgetEnv, reportDbBaseline
} from "../../../packages/core/test/helpers/db-request-recorder.js";

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = pinDbBudgetEnv("schema-v2-off");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(DB_NOW));
});
afterEach(() => { vi.useRealTimers(); restoreEnv(); });

describe("task note keyed hydration diet", () => {
  it("keeps authority rows while omitting the unused sessions window", () => {
    const options = cliDispatchHydrationOptions("task:note", { taskScoped: true });

    expect(options).toMatchObject({
      sections: ["kernel"],
      requiredSections: ["kernel"],
      skipSessionWindow: true
    });
    expect(activeRoleKernelHydrationOptions(options)).toEqual({
      sections: ["kernel"],
      requiredSections: ["kernel"],
      skipSessionWindow: true
    });
  });

  it("removes the bulk sessions request from the real PostgREST hydration while retaining scope filters", async () => {
    const sessions = Array.from({ length: 1000 }, (_, index) => ({
      id: `fixture-session-${index}`, workspace_id: DB_SCOPE.workspaceId,
      project_id: DB_SCOPE.projectId, owner_id: "fixture-owner", agent_id: "fixture-actor",
      scope: "project", title: "Unused session", state: {}, created_at: DB_NOW, updated_at: DB_NOW
    }));
    const fixture = createBudgetStore((request) => request.table === "sessions"
      ? { body: sessions } : undefined);
    await fixture.store.refresh(DB_SCOPE, cliDispatchHydrationOptions("task:note", { taskScoped: true }));
    reportDbBaseline("c3-task-note", fixture.requests);
    expect(fixture.requests.filter((request) => request.table === "sessions")).toEqual([]);
    expect(fixture.requests.filter((request) => request.table === "workspace_members")).toHaveLength(1);
    expect(fixture.requests.filter((request) => request.table === "agent_identities")).toHaveLength(1);
    for (const table of ["workspace_members", "agent_identities", "projects", "resource_permissions"]) {
      expect(fixture.requests.find((request) => request.table === table)?.filters)
        .toContainEqual(["workspace_id", `eq.${DB_SCOPE.workspaceId}`]);
    }
    expect(fixture.requests.find((request) => request.table === "agent_identities")?.filters)
      .toContainEqual(["or", `(project_id.is.null,project_id.eq.${DB_SCOPE.projectId})`]);
  });

  it("still verifies explicit sessions by key when the sessions snapshot is empty", async () => {
    const actorId = "10000000-0000-4000-8000-000000000004";
    const sessionId = "10000000-0000-4000-8000-000000000005";
    const ownerId = "10000000-0000-4000-8000-000000000003";
    const fixture = createBudgetStore((request) => request.table === "sessions" ? { body: {
      id: sessionId, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
      owner_id: ownerId, agent_id: actorId, scope: "project", title: "Bound session",
      state: {}, created_at: DB_NOW, updated_at: DB_NOW
    } } : undefined);
    const resolver = fixture.store as unknown as {
      resolveSessionId(scope: { workspaceId: string; projectId?: string; ownerId: string }, actorId: string, sessionId: string): Promise<string>;
    };
    expect(fixture.store.snapshot().sessions).toEqual([]);
    await expect(resolver.resolveSessionId({ ...DB_SCOPE, ownerId }, actorId, sessionId)).resolves.toBe(sessionId);
    await expect(resolver.resolveSessionId({ ...DB_SCOPE, projectId: "foreign-project", ownerId }, actorId, sessionId))
      .rejects.toThrow(/different workspace\/actor\/project scope/);
    expect(fixture.requests.filter((request) => request.table === "sessions")
      .every((request) => request.filters.some(([key, value]) => key === "id" && value === `eq.${sessionId}`))).toBe(true);
  });
});
