import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, createEmptyDataset, drainOutbox, InMemoryHubStore, MirrorSnapshotStore, persistMirrorSnapshot } from "@serai/core";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("hook commands", () => {

    it.each([
      ["hook-subagent-start"],
      ["hook-subagent-stop"],
      ["hook-postcompact"]
    ])("%s (--json) records the automation-runtime lifecycle event for a CLI-driven Hermes", async (command) => {
      // These lifecycle events were first-class only over MCP; the CLI verbs let a
      // CLI-driven Hermes runtime emit them so subagent/post-compaction land in the audit trail.
      const result = await runHub([command, "--surface", "hermes", "--json", "--subagentSessionId", "sub_1", "--fanOutGroupId", "grp_1"]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const parsed = parseJson(result.stdout) as { decision: string };
      expect(parsed.decision).toBe("record");
    });

    it("hook-subagent-start does NOT require --tool (it is a lifecycle event, not a tool event)", async () => {
      const result = await runHub(["hook-subagent-start", "--surface", "hermes", "--json"]);
      expect(result.code).toBe(0);
      expect((parseJson(result.stdout) as { decision: string }).decision).toBe("record");
    });

    it("hook-stop returns a bounded closeout summary by default and full evidence on --verbose", async () => {
      const compactResult = await runHub(["hook-stop", "--json"]);
      expect(compactResult.code).toBe(0);
      const compact = parseJson(compactResult.stdout) as {
        decision: string;
        closeout?: { action?: string; noSkillReason?: string };
        receipt?: { id?: string };
        skillForge?: Record<string, unknown>;
        skillForgeRecommendation?: { verdict?: unknown };
      };
      expect(compact.decision).toBe("record");
      expect(compact.closeout?.action).toBeDefined();
      expect(compact.receipt?.id).toBeDefined();
      expect(compact.skillForge).toBeUndefined();
      expect(compact.skillForgeRecommendation?.verdict).toBeNull();
      expect(Buffer.byteLength(compactResult.stdout, "utf8")).toBeLessThan(16 * 1024);

      const verboseResult = await runHub(["hook-stop", "--json", "--verbose"]);
      expect(verboseResult.code).toBe(0);
      const verbose = parseJson(verboseResult.stdout) as {
        skillForge?: Record<string, unknown>;
        skillForgeRecommendation?: { verdict?: unknown };
        skillCandidate?: Record<string, unknown>;
      };
      expect(verbose.skillForge).toBeDefined();
      expect(verbose.skillForgeRecommendation?.verdict).toBeNull();
      expect(verbose.skillCandidate).toBeUndefined();
      expect(Buffer.byteLength(verboseResult.stdout, "utf8")).toBeGreaterThan(Buffer.byteLength(compactResult.stdout, "utf8"));
    });

    it("hook-stop returns skill outcome counts in compact mode", async () => {
      const result = await runHub([
        "hook-stop",
        "--json",
        "--session",
        "session_cli_compact_outcomes",
        "--loadedSkill",
        "serai-skill-forge",
        "--skillOutcomes",
        JSON.stringify([{ slug: "serai-skill-forge", outcome: "helped" }])
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        skillOutcomeCounts?: {
          applied: number;
          ignored: number;
          records: number;
          events: number;
          attributionEvents: number;
        };
        skillOutcomesRecorded?: { count: number; skillIds: string[] };
        skillOutcomeSummary?: unknown;
      };
      expect(parsed.skillOutcomeCounts).toMatchObject({
        applied: 1,
        ignored: 0,
        records: 1,
        events: 1,
      });
      expect(parsed.skillOutcomeCounts?.attributionEvents).toBeGreaterThan(0);
      expect(parsed.skillOutcomesRecorded).toEqual({
        count: 1,
        skillIds: ["skill_serai_skill_forge"]
      });
      expect(parsed.skillOutcomeSummary).toBeUndefined();
    });

    it("hook-stop names ignored skill outcomes in compact mode", async () => {
      const result = await runHub([
        "hook-stop",
        "--json",
        "--session",
        "session_cli_ignored_outcome",
        "--skillOutcomes",
        JSON.stringify([{ slug: "not-a-real-skill", outcome: "misled" }])
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        skillOutcomeCounts?: { ignored: number };
        ignoredSkills?: Array<{ slug: string; note: string }>;
      };
      expect(parsed.skillOutcomeCounts?.ignored).toBe(1);
      expect(parsed.ignoredSkills).toEqual([
        { slug: "not-a-real-skill", note: 'Unknown skill slug "not-a-real-skill" ignored.' }
      ]);
    });

    // autoskill-0912 D11: the hub records the closeout it observed, so the reminder REPORTS the
    // session's loaded skills and offers one correction verb — it no longer hands back a prefilled
    // `--skillOutcomes '[{"slug":…,"outcome":"helped|…"}]'` array for the agent to fill in.
    it("hook-stop reports the loaded skills it observed instead of demanding ratings", async () => {
      const result = await runHub([
        "hook-stop",
        "--json",
        "--loadedSkill",
        "serai-agent-bootstrap,serai-skill-forge"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        skillOutcomesReminder?: { loadedSkills: string[]; howTo: string; lines?: string[] };
      };
      expect(parsed.skillOutcomesReminder?.loadedSkills).toEqual(["serai-agent-bootstrap", "serai-skill-forge"]);
      expect(parsed.skillOutcomesReminder?.howTo).toContain("skills: serai-agent-bootstrap loaded");
      expect(parsed.skillOutcomesReminder?.howTo).toContain("hub skill rate <slug> misled|stale");
      expect(parsed.skillOutcomesReminder?.howTo).toBe(parsed.skillOutcomesReminder?.lines?.join("\n"));
      for (const ceremony of ["--skillOutcomes", "helped", "--session", "--workspace"]) {
        expect(parsed.skillOutcomesReminder?.howTo).not.toContain(ceremony);
      }
    });

    it("hook-stop --json uses the mirror point read when its snapshot lags a drained closeout", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-hook-stop-point-read-"));
      const cacheDir = join(root, "cache");
      const sessionId = "session_cli_hook_stop_point_read";
      try {
        mkdirSync(join(root, ".git"), { recursive: true });
        mkdirSync(join(root, ".serai"), { recursive: true });
        writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({
          schemaVersion: 1,
          workspace: "ws_demo",
          project: "proj_serai"
        }));
        persistMirrorSnapshot(cacheDir, createDemoDataset(), {
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        });
        const writer = new MirrorSnapshotStore(createEmptyDataset(), cacheDir);
        writer.appendSkillOutcomeEvent({
          id: "skill_outcome_cli_hook_stop_point_read",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          skillId: "skill_serai_skill_forge",
          outcome: "helped",
          recordedAt: "2026-08-14T12:00:00.000Z",
          sessionId,
          inferred: false,
          createdAt: "2026-08-14T12:00:00.000Z"
        });
        const drained = await drainOutbox(cacheDir, new InMemoryHubStore(createDemoDataset()));
        expect(drained.deferred).toBe(false);
        // Keep the published snapshot stale: the only positive now lives in the
        // HWM-safe mirror point-read sidecar created by the drain.
        await expect(new MirrorSnapshotStore(createEmptyDataset(), cacheDir).readSessionCloseoutSignals({
          workspaceId: "ws_demo",
          sessionId
        })).resolves.toMatchObject({ authoritative: true, ratedOutcomesPresent: true });

        const result = await runHub([
          "hook-stop",
          "--json",
          "--surface",
          "claude-code",
          "--session",
          sessionId,
          "--loadedSkill",
          "serai-skill-forge"
        ], {
          SERAI_CONTEXT_CACHE_PATH: "",
          SERAI_CACHE_DIR: cacheDir,
          SERAI_RUNTIME_MODE: "",
          SERAI_STORE_MODE: "mirror"
        }, "", root);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          skillOutcomesReminder?: unknown;
        };
        expect(parsed.skillOutcomesReminder).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("hook-stop accepts --skillOutcomes and persists updated skill usage", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-outcomes-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const result = await runHub([
          "hook-stop",
          "--json",
          "--session",
          "session_cli_skill_outcomes_run",
          "--runId",
          "run_approval_demo",
          "--loadedSkill",
          "serai-skill-forge",
          "--skillOutcomes",
          JSON.stringify([{ slug: "serai-skill-forge", outcome: "helped", note: "cli closeout" }]),
          "--verbose"
        ], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          skillOutcomeSummary?: { applied: unknown[]; ignored: unknown[]; attributionEvents?: Array<{ runId?: string }> };
          skillOutcomesReminder?: unknown;
        };
        expect(parsed.skillOutcomeSummary?.applied).toHaveLength(1);
        expect(parsed.skillOutcomeSummary?.ignored).toEqual([]);
        expect(parsed.skillOutcomeSummary?.attributionEvents).not.toHaveLength(0);
        expect(parsed.skillOutcomeSummary?.attributionEvents?.every((event) => event.runId === "run_approval_demo")).toBe(true);
        expect(parsed.skillOutcomesReminder).toBeUndefined();

        const lines = readFileSync(storePath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; record: any });
        const usage = lines.find((line) => line.type === "skill_usage" && line.record.skillId === "skill_serai_skill_forge");
        expect(usage?.record.outcomes.helped).toBe(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("hook-stop applies on-disk-only skill outcomes without minting phantom hub records", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-local-skill-outcomes-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const skillDir = join(tempDir, ".agents", "skills", "local-closeout-skill");
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, "SKILL.md"), [
          "---",
          "name: local-closeout-skill",
          "description: Local closeout skill",
          "---",
          "",
          "# Local Closeout Skill"
        ].join("\n"), "utf8");

        const result = await runHub([
          "hook-stop",
          "--json",
          "--session",
          "session_cli_local_skill_outcomes",
          "--homeDir",
          tempDir,
          "--loadedSkill",
          "local-closeout-skill",
          "--skillOutcomes",
          JSON.stringify([{ slug: "local-closeout-skill", outcome: "helped", note: "local closeout" }]),
          "--verbose"
        ], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          skillOutcomeSummary?: { applied: Array<{ slug: string }>; ignored: unknown[]; records: unknown[]; events: unknown[] };
        };
        expect(parsed.skillOutcomeSummary?.applied).toEqual([
          expect.objectContaining({ slug: "local-closeout-skill" })
        ]);
        expect(parsed.skillOutcomeSummary?.ignored).toEqual([]);
        expect(parsed.skillOutcomeSummary?.records).toEqual([]);
        expect(parsed.skillOutcomeSummary?.events).toEqual([]);

        const lines = readFileSync(storePath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; record: any });
        expect(lines.some((line) => line.type === "skill_candidate" && line.record.name === "local-closeout-skill")).toBe(false);
        expect(lines.some((line) => line.type === "skill_usage" && line.record.skillId.includes("local_outcome_"))).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    // Session-unscoped ratings are invisible to once-per-session closeout checks (the checkpoint
    // re-fires forever); the CLI now rejects instead of persisting into the void.
    it.each(["hook-stop", "hook-precompact"] as const)(
      "%s (--json) rejects --skillOutcomes without --session with exact remediation",
      async (command) => {
        const result = await runHub([
          command,
          "--json",
          "--skillOutcomes",
          JSON.stringify([{ slug: "serai-skill-forge", outcome: "helped" }])
        ]);
        expect(result.code).not.toBe(0);
        const parsed = parseJson(result.stdout) as { error?: { code: string; message: string } };
        expect(parsed.error?.code).toBe("command_error");
        expect(parsed.error?.message).toMatch(
          new RegExp(`${command} with --skillOutcomes requires --session <sessionId>`)
        );
        expect(parsed.error?.message).toMatch(/--harness hook, which reads session_id from the hook payload/);
      }
    );

    it("hook-stop without --skillOutcomes still closes out sessionless (rating-free closeout unaffected)", async () => {
      const result = await runHub(["hook-stop", "--json"]);
      expect(result.code).toBe(0);
    });
});
});
