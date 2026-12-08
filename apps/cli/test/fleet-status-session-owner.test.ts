import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

// Compact `hub fleet status` ownership fields (CD-17). The owned-session happy path is pinned in
// fleet-supervisor.test.ts; this file covers the manifests that have no owner to report.
describe("fleet status session owner", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-status-owner-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const compactStatus = async (ownership: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      createdAt: "2026-07-16T10:00:00.000Z",
      updatedAt: "2026-07-16T10:00:00.000Z",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      profile: "laptop_safe",
      resourceBudget: {},
      plan: { kind: "fleet-supervisor-plan.v1", generatedAt: "2026-07-16T10:00:00.000Z", laneCount: 1, waves: [], warnings: [] },
      lanes: [{
        index: 0,
        laneId: "lane-a",
        baseCommit: "abc123",
        worktreePath: tempDir,
        setupCommands: [],
        spawnCommand: "SPAWN COMMAND MUST NOT APPEAR",
        prompt: "PROMPT MUST NOT APPEAR",
        model: "gpt-5.6-sol",
        tier: "high",
        staggerOffsetMs: 0,
        title: "lane-a",
        laneClaims: [],
        env: { SERAI_FLEET_MANIFEST: manifestPath, LANE_ENV_VALUE: "LANE ENV MUST NOT APPEAR" },
        status: "planned",
        respawnCount: 0
      }],
      ...ownership
    }), "utf8");
    return await handleDelegationCommand({
      command: "fleet:status",
      flags: { manifest: manifestPath, surface: "codex" },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["node", "hub", "fleet", "status"],
      flushRuntimeStore: async () => {},
      refreshRuntimeStoreForPoll: async () => {}
    }) as Record<string, unknown>;
  };

  it.each<[string, Record<string, unknown>]>([
    ["a sessionless launch (no sessionId key)", {}],
    ["an empty sessionId", { sessionId: "" }],
    ["a whitespace-only sessionId", { sessionId: "   " }],
    ["a non-string sessionId", { sessionId: 42 }],
    ["a null sessionId", { sessionId: null }]
  ])("reports no session owner for %s", async (_name, ownership) => {
    const compact = await compactStatus({ actorId: "agent_machine_enrollment", ...ownership });
    expect(compact).toHaveProperty("sessionOwner", null);
    expect(compact.enrollmentActorId).toBe("agent_machine_enrollment");
  });

  it.each<[string, Record<string, unknown>]>([
    ["no actorId key", {}],
    ["a blank actorId", { actorId: " " }],
    ["a non-string actorId", { actorId: 7 }]
  ])("reports no enrollment actor for %s without inventing a session owner", async (_name, ownership) => {
    const compact = await compactStatus(ownership);
    expect(compact).toHaveProperty("enrollmentActorId", null);
    expect(compact).toHaveProperty("sessionOwner", null);
  });

  it("trims the session id and exposes exactly the id and the launch surface", async () => {
    const compact = await compactStatus({ actorId: "agent_machine_enrollment", sessionId: "  sess_owner_padded \n" });
    expect(compact.sessionOwner).toEqual({ sessionId: "sess_owner_padded", surface: "codex" });
    expect(compact.sessionOwner).not.toEqual(expect.objectContaining({ sessionId: compact.enrollmentActorId }));
  });

  it("adds no lane command, prompt or environment to the compact output", async () => {
    const serialized = JSON.stringify(await compactStatus({ actorId: "agent_machine_enrollment", sessionId: "sess_owner" }));
    expect(serialized).toContain("sess_owner");
    for (const withheld of ["SPAWN COMMAND MUST NOT APPEAR", "PROMPT MUST NOT APPEAR", "LANE ENV MUST NOT APPEAR"]) {
      expect(serialized).not.toContain(withheld);
    }
  });
});
