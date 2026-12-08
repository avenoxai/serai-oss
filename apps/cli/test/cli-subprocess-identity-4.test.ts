import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { createDemoDataset, createHubToken, JsonlHubStore } from "@serai/core";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("scoped CLI actor authorization", () => {
    it("a bypassed repo rejects context/goals before auth, hydration, or private-scope output", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-bypassed-scope-"));
      const storePath = join(root, "store.jsonl");
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".serai-bypass"), "never\n", "utf8");
      grantCodebaseBypass(root, root);
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        const now = new Date().toISOString();
        store.appendGoalProfile({
          id: "goal_bypass_private",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          ownerId: "user_avenox",
          name: "BYPASS_PRIVATE_GOAL",
          description: "must never leave the bypassed store",
          anchors: [],
          sourceWeightOverrides: {},
          toolBoosts: {},
          skillBoosts: {},
          status: "active",
          sourceReceiptIds: [],
          createdAt: now,
          updatedAt: now
        });
        const persistedBefore = readFileSync(storePath, "utf8");
        const token = createHubToken({
          secret: "bypass-scope-jwt-secret-xxxxxxxx",
          userId: "user_avenox",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          expiresInSeconds: 900
        }).token;

        for (const command of ["context", "goals"] as const) {
          const result = await runHub([
            command,
            "--json",
            "--homeDir",
            root,
            "--projectRoot",
            root,
            "--workspace",
            "ws_demo",
            "--project",
            "proj_serai",
            "--surface",
            "codex",
            "--actor",
            "agent_codex",
            "--hubToken",
            token
          ], {
            HOME: root,
            SERAI_HUB_TOKEN_SECRET: "bypass-scope-jwt-secret-xxxxxxxx",
            SERAI_REQUIRE_HUB_TOKEN: "1",
            SERAI_STORE_PATH: storePath
          });
          expect(result.code).not.toBe(0);
          expect(result.stdout).not.toContain("BYPASS_PRIVATE_GOAL");
          expect(result.stdout).not.toContain("goal_bypass_private");
          const payload = parseJson(result.stdout) as {
            error?: { code?: string; reason?: string };
            workspace?: unknown;
            project?: unknown;
            goals?: unknown;
            retrievalReceipt?: unknown;
          };
          expect(payload.error).toMatchObject({ code: "repo_unbound", reason: "bypass-marker" });
          expect(payload.workspace).toBeUndefined();
          expect(payload.project).toBeUndefined();
          expect(payload.goals).toBeUndefined();
          expect(payload.retrievalReceipt).toBeUndefined();
          expect(readFileSync(storePath, "utf8")).toBe(persistedBefore);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("unenrolled roleless hub-JWT actor cannot read project or global goals", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-roleless-goals-"));
      const storePath = join(root, "store.jsonl");
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        const now = new Date().toISOString();
        store.appendActor({
          id: "agent_f3_roleless",
          workspaceId: "ws_demo",
          ownerId: "user_f3_roleless",
          surface: "cursor",
          label: "F3 roleless actor",
          displayName: "F3 roleless actor",
          runtimeFamily: "coding-agent",
          connectionMode: "cli",
          capabilities: ["context-read"]
        });
        for (const [id, scope, projectId] of [
          ["goal_roleless_project", "project", "proj_serai"],
          ["goal_roleless_global", "global", undefined]
        ] as const) {
          store.appendGoalProfile({
            id,
            workspaceId: "ws_demo",
            projectId,
            scope,
            ownerId: "user_f3_roleless",
            name: `ROLELESS_PRIVATE_${scope.toUpperCase()}`,
            description: "must require an active seat",
            anchors: [],
            sourceWeightOverrides: {},
            toolBoosts: {},
            skillBoosts: {},
            status: "active",
            sourceReceiptIds: [],
            createdAt: now,
            updatedAt: now
          });
        }
        const persistedBefore = readFileSync(storePath, "utf8");
        const token = createHubToken({
          secret: "roleless-goals-jwt-secret-xxxxxxxx",
          userId: "user_f3_roleless",
          workspaceId: "ws_demo",
          actorId: "agent_f3_roleless",
          expiresInSeconds: 900
        }).token;

        for (const global of [false, true]) {
          const result = await runHub([
            "goals",
            "--json",
            "--homeDir",
            root,
            "--projectRoot",
            root,
            "--workspace",
            "ws_demo",
            ...(global ? ["--global"] : ["--project", "proj_serai"]),
            "--surface",
            "cursor",
            "--actor",
            "agent_f3_roleless",
            "--hubToken",
            token
          ], {
            SERAI_HUB_TOKEN_SECRET: "roleless-goals-jwt-secret-xxxxxxxx",
            SERAI_REQUIRE_HUB_TOKEN: "1",
            SERAI_STORE_PATH: storePath
          });
          expect(result.code).not.toBe(0);
          expect(result.stdout).not.toContain("ROLELESS_PRIVATE_");
          const payload = parseJson(result.stdout) as { error?: { message?: string }; goals?: unknown };
          // Missing durable authority is rejected before the later active-seat check.
          expect(payload.error?.message).toBe("Hub token durable enrollment was not found.");
          expect(payload.goals).toBeUndefined();
          expect(readFileSync(storePath, "utf8")).toBe(persistedBefore);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("actorless workspace JWT cannot inherit another user's sole project/global actor", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-cross-user-jwt-"));
      const storePath = join(root, "store.jsonl");
      const scope = {
        workspaceId: "ws_f3_cross_user",
        projectId: "proj_f3_cross_user",
        actorId: "agent_f3_user_b"
      };
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        const now = new Date().toISOString();
        store.appendWorkspace({
          id: scope.workspaceId,
          ownerId: "user_f3_a",
          slug: "f3-cross-user",
          name: "F3 cross-user workspace",
          defaultSharingMode: "private",
          createdAt: now
        });
        store.appendWorkspaceMember({
          id: "member_f3_user_b",
          workspaceId: scope.workspaceId,
          userId: "user_f3_b",
          role: "editor",
          status: "active",
          createdAt: now
        });
        store.appendProject({
          id: scope.projectId,
          workspaceId: scope.workspaceId,
          ownerId: "user_f3_a",
          slug: "f3-cross-user-project",
          name: "F3 cross-user project",
          createdAt: now
        });
        store.appendActor({
          id: scope.actorId,
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          ownerId: "user_f3_b",
          surface: "cursor",
          label: "F3 user B actor",
          displayName: "F3 user B actor",
          runtimeFamily: "coding-agent",
          connectionMode: "cli",
          capabilities: ["context-read"]
        });
        for (const [id, goalScope, projectId] of [
          ["goal_cross_user_project", "project", scope.projectId],
          ["goal_cross_user_global", "global", undefined]
        ] as const) {
          store.appendGoalProfile({
            id,
            workspaceId: scope.workspaceId,
            projectId,
            scope: goalScope,
            ownerId: "user_f3_b",
            name: `USER_B_PRIVATE_${goalScope.toUpperCase()}`,
            description: "must not be inherited by user A's actorless token",
            anchors: [],
            sourceWeightOverrides: {},
            toolBoosts: {},
            skillBoosts: {},
            status: "active",
            sourceReceiptIds: [],
            createdAt: now,
            updatedAt: now
          });
        }
        const persistedBefore = readFileSync(storePath, "utf8");
        const token = createHubToken({
          secret: "cross-user-goals-jwt-secret-xxxxxxxx",
          userId: "user_f3_a",
          workspaceId: scope.workspaceId,
          expiresInSeconds: 900
        }).token;

        for (const global of [false, true]) {
          const result = await runHub([
            "goals",
            "--json",
            "--homeDir",
            root,
            "--projectRoot",
            root,
            "--workspace",
            scope.workspaceId,
            ...(global ? ["--global"] : ["--project", scope.projectId]),
            "--surface",
            "cursor",
            "--hubToken",
            token
          ], {
            SERAI_HUB_TOKEN_SECRET: "cross-user-goals-jwt-secret-xxxxxxxx",
            SERAI_REQUIRE_HUB_TOKEN: "1",
            SERAI_STORE_PATH: storePath
          });
          expect(result.code).not.toBe(0);
          expect(result.stdout).not.toContain("USER_B_PRIVATE_");
          const payload = parseJson(result.stdout) as { error?: { message?: string }; goals?: unknown };
          expect(payload.error?.message).toMatch(/requires a registered actor|does not own resolved actor/i);
          expect(payload.goals).toBeUndefined();
          expect(readFileSync(storePath, "utf8")).toBe(persistedBefore);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
describe("agents command", () => {
    it("returns the demo agent directory", async () => {
      const result = await runHub(["agents", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { agents: unknown[] };
      expect(Array.isArray(parsed.agents)).toBe(true);
      expect(parsed.agents.length).toBeGreaterThanOrEqual(5);
      const first = parsed.agents[0] as Record<string, unknown>;
      expect(first).toHaveProperty("actorId");
      expect(first).toHaveProperty("label");
      expect(first).toHaveProperty("surface");
    });
  });
describe("identify-agent command", () => {
    it("returns the actor, access summary, and connection contract", async () => {
      const result = await runHub(["identify-agent", "--json", "--actor", "agent_codex"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        actor: Record<string, unknown> | undefined;
        actorAccess: Record<string, unknown>;
        contract: Record<string, unknown>;
      };
      expect(parsed.actor).toBeDefined();
      expect(parsed.actorAccess).toBeDefined();
      expect(parsed.contract).toBeDefined();
      expect((parsed.actor as Record<string, unknown>).id).toBe("agent_codex");
      expect((parsed.actorAccess as Record<string, unknown>).role).toBe("owner");
      expect((parsed.contract as Record<string, unknown>).label).toBe("Codex");
    });
  });
describe("sync-status failure path", () => {
    it.each([[true], [false]])("an unwritable --homeDir exits 1 with the standard problem (json=%s)", async (json) => {
      const root = mkdtempSync(join(tmpdir(), "serai-sync-status-home-"));
      try {
        // A regular file where the home directory should be: the status-signal write cannot mkdir under it.
        const homeFile = join(root, "home-is-a-file");
        writeFileSync(homeFile, "x", "utf8");
        const result = await runHub(["sync-status", "--homeDir", homeFile, ...(json ? ["--json"] : [])], { HOME: root }, "", root);
        expect(result.code).toBe(1);
        if (json) {
          const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean } };
          expect(typeof parsed.error.code).toBe("string");
          expect(parsed.error.retryable).toBe(false);
          expect(parsed.error.message).toContain("ENOTDIR");
        } else {
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("ENOTDIR");
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);
  });
});
