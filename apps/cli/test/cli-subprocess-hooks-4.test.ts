import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, createEmptyDataset, JsonlHubStore } from "@serai/core";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("hook commands", () => {

    it("hook-stop rejects malformed --skillOutcomes", async () => {
      const result = await runHub([
        "hook-stop",
        "--json",
        "--skillOutcomes",
        JSON.stringify([{ slug: "serai-skill-forge", outcome: "great" }])
      ]);
      expect(result.code).not.toBe(0);
      const parsed = parseJson(result.stdout) as { error?: { code: string; message: string } };
      expect(parsed.error?.code).toBe("command_error");
      expect(parsed.error?.message).toMatch(/Invalid skillOutcomes\[0\]\.outcome "great"\. Expected one of: helped, neutral, misled, stale\./);
    });

    it("hook-stop persists observations and auto-aggregates repeated evidence without minting a one-session skill", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-hook-skill-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const env = { SERAI_STORE_PATH: storePath };
        for (const [session, content] of [
          ["session_cli_hook_skill_a", '{"step":1}'],
          ["session_cli_hook_skill_a", '{"step":2}'],
          ["session_cli_hook_skill_b", '{"step":3}']
        ] as const) {
          const postTool = await runHub([
            "hook-posttool",
            "--json",
            "--session",
            session,
            "--tool",
            "hub.get_context",
            "--content",
            content
          ], env);
          expect(postTool.code).toBe(0);
        }

        const result = await runHub([
          "hook-stop",
          "--json",
          "--session",
          "session_cli_hook_skill_a",
          "--task",
          "capture repeated hook workflow"
        ], env);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          skillCandidate?: Record<string, unknown>;
        };
        expect(parsed.skillCandidate).toBeUndefined();

        const lines = readFileSync(storePath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string });
        expect(lines.some((line) => line.type === "receipt")).toBe(true);
        expect(lines.some((line) => line.type === "hook_event")).toBe(true);
        expect(lines.some((line) => line.type === "skill")).toBe(false);
        expect(lines.some((line) => line.type === "skill_forge_observation")).toBe(true);
        expect(lines.some((line) => line.type === "skill_forge_cluster")).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("hook-stop opportunistically aggregates only after six fresh observations and degrades on aggregation errors", async () => {
      const seedHookScope = (root: string, storePath: string) => {
        mkdirSync(join(root, ".git"), { recursive: true });
        mkdirSync(join(root, ".serai"), { recursive: true });
        writeFileSync(
          join(root, ".serai", "config.json"),
          `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`
        );
        const seed = createDemoDataset();
        const workspace = seed.workspaces.find((item) => item.id === "ws_demo");
        const project = seed.projects.find((item) => item.id === "proj_serai");
        const actor = seed.actors.find((item) => item.id === "agent_codex");
        const member = seed.members.find(
          (item) => item.workspaceId === "ws_demo" && item.userId === actor?.ownerId && item.status === "active"
        );
        if (!workspace || !project || !actor || !member) throw new Error("Demo hook identity fixture is incomplete.");
        const store = new JsonlHubStore(createEmptyDataset(), storePath);
        store.appendWorkspace(workspace);
        store.appendWorkspaceMember(member);
        store.appendProject(project);
        store.appendActor(actor);
      };
      const hookStopScope = (projectRoot: string) => [
        "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex",
        "--surface", "codex", "--projectRoot", projectRoot, "--homeDir", projectRoot
      ];
      const belowDir = mkdtempSync(join(tmpdir(), "serai-cli-hook-cadence-below-"));
      const belowStorePath = join(belowDir, "store.jsonl");
      seedHookScope(belowDir, belowStorePath);
      try {
        const below = await runHub(["hook-stop", "--json", ...hookStopScope(belowDir)], {
          SERAI_STORE_PATH: belowStorePath,
          SERAI_RUNTIME_MODE: ""
        });
        expect(below.code, below.stderr || below.stdout).toBe(0);
        const belowParsed = parseJson(below.stdout) as { opportunisticSkillForgeAggregation?: Record<string, unknown> };
        expect(belowParsed.opportunisticSkillForgeAggregation).toEqual(expect.objectContaining({
          triggered: false,
          reason: "below-threshold",
          observationCount: 0,
          threshold: 6
        }));
      } finally {
        rmSync(belowDir, { recursive: true, force: true });
      }

      const freshDir = mkdtempSync(join(tmpdir(), "serai-cli-hook-cadence-fresh-"));
      try {
        const storePath = join(freshDir, "store.jsonl");
        seedHookScope(freshDir, storePath);
        writeFileSync(storePath, readFileSync(storePath, "utf8") + Array.from({ length: 6 }, (_unused, index) => JSON.stringify({
          type: "skill_forge_observation",
          record: {
            id: `obs_cadence_${index}`,
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            scope: "project",
            actorId: "agent_codex",
            sessionId: index < 3 ? "session_cadence_a" : "session_cadence_b",
            surface: "codex",
            eventName: "PostToolUse",
            workflowFingerprint: "wf_cadence",
            summary: "Repeated feedback loop cadence workflow",
            signalKinds: ["loaded-skill-used"],
            sourceReceiptIds: [],
            embedding: [1, 0, 0],
            createdAt: `2026-06-12T00:0${index}:00.000Z`
          }
        })).join("\n") + "\n");

        const fresh = await runHub(["hook-stop", "--json", ...hookStopScope(freshDir)], {
          SERAI_STORE_PATH: storePath,
          SERAI_RUNTIME_MODE: ""
        });
        expect(fresh.code).toBe(0);
        const freshParsed = parseJson(fresh.stdout) as { opportunisticSkillForgeAggregation?: Record<string, unknown> };
        expect(freshParsed.opportunisticSkillForgeAggregation).toEqual(expect.objectContaining({
          triggered: true,
          persisted: 1,
          observationCount: 6
        }));
      } finally {
        rmSync(freshDir, { recursive: true, force: true });
      }

      const degradeDir = mkdtempSync(join(tmpdir(), "serai-cli-hook-cadence-degrade-"));
      try {
        const storePath = join(degradeDir, "store.jsonl");
        seedHookScope(degradeDir, storePath);
        writeFileSync(storePath, readFileSync(storePath, "utf8") + Array.from({ length: 6 }, (_unused, index) => JSON.stringify({
          type: "skill_forge_observation",
          record: {
            id: `obs_cadence_degrade_${index}`,
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            scope: "project",
            actorId: "agent_codex",
            sessionId: index < 3 ? "session_cadence_degrade_a" : "session_cadence_degrade_b",
            surface: "codex",
            eventName: "PostToolUse",
            workflowFingerprint: "wf_cadence_degrade",
            summary: "Repeated feedback loop cadence degrade workflow",
            signalKinds: ["loaded-skill-used"],
            sourceReceiptIds: [],
            embedding: [1, 0, 0],
            createdAt: `2026-06-12T01:0${index}:00.000Z`
          }
        })).join("\n") + "\n");

        const degraded = await runHub(["hook-stop", "--json", ...hookStopScope(degradeDir)], {
          SERAI_STORE_PATH: storePath,
          SERAI_RUNTIME_MODE: "",
          SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE: "1"
        });
        expect(degraded.code).toBe(0);
        const degradedParsed = parseJson(degraded.stdout) as { opportunisticSkillForgeAggregation?: Record<string, unknown> };
        expect(degradedParsed.opportunisticSkillForgeAggregation).toEqual(expect.objectContaining({
          triggered: false,
          degraded: true,
          reason: "aggregation-error"
        }));
      } finally {
        rmSync(degradeDir, { recursive: true, force: true });
      }
    });
});
});
