import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("mem0 commands", () => {
    it("mem0-status returns provider context and offload plan", async () => {
      const result = await runHub(["mem0-status", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        memoryProvider: Record<string, unknown>;
      };
      expect(parsed.memoryProvider.provider).toBe("mem0");
      expect(parsed.memoryProvider).toHaveProperty("offloadPlan");
      expect(JSON.stringify(parsed)).toContain("mem0 init --agent --agent-caller codex --json");
    });

    it("mem0-bootstrap captures a key into a redacted credential ref", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-mem0-"));
      const outputPath = join(tempDir, "mem0-output.json");
      writeFileSync(outputPath, JSON.stringify({ api_key: "mem0_test_123456789abcdef" }));
      // B4: target agent_claude_code, which has NO seeded mem0 connection in the demo
      // dataset (only agent_codex is seeded with mem0_conn_codex). agent_codex would now
      // hit the idempotent re-bootstrap short-circuit and return the seeded connection
      // (keyPreview "mem0_...demo", no freshly parsed key), masking the genuine key-minting
      // path this test pins. agent_claude_code exercises the real first-time bootstrap.
      const result = await runHub([
        "mem0-bootstrap",
        "--json",
        "--workspace",
        "ws_demo",
        "--project",
        "proj_serai",
        "--actor",
        "agent_claude_code",
        "--surface",
        "claude-code",
        "--mem0OutputPath",
        outputPath,
        "--ownerEmail",
        "owner@example.com",
        "--mem0UserId",
        "mem0_user_existing",
        "--mem0AgentId",
        "mem0_agent_codex"
      ]);
      rmSync(tempDir, { recursive: true, force: true });
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        connection: Record<string, unknown>;
        parsedKey: Record<string, unknown>;
        receipt: Record<string, unknown>;
        alreadyBootstrapped?: boolean;
      };
      expect(parsed.alreadyBootstrapped ?? false).toBe(false);
      expect(parsed.connection.credentialRef).toBe("vault://workspace-secret/SERAI_MEM0_API_KEY");
      expect(parsed.connection.keyPreview).toBe("mem0_t...cdef");
      expect(parsed.connection.status).toBe("owner-claimed");
      expect(parsed.connection.metadata).toMatchObject({
        accountMode: "existing-account",
        mem0UserId: "mem0_user_existing",
        mem0AgentId: "mem0_agent_codex",
        mem0AppId: "serai"
      });
      expect(parsed.parsedKey.found).toBe(true);
      expect(parsed.receipt.toolName).toBe("hub_bootstrap_mem0_agent");
      expect(result.stdout).not.toContain("mem0_test_123456789abcdef");
    });

    it("mem0-offload enters the governed approval path before staging provider work", async () => {
      const result = await runHub([
        "mem0-offload",
        "--json",
        "--workspace",
        "ws_demo",
        "--project",
        "proj_serai",
        "--actor",
        "agent_codex",
        "--surface",
        "codex",
        "--namespace",
        "project.fact",
        "--subject",
        "Memory MVP",
        "--content",
        "Serai uses mem0 for MVP recall quality.",
        "--confidence",
        "0.9"
      ], { MEM0_API_KEY: "", SERAI_MEM0_API_KEY: "" });
      // The governed tool did not run: the envelope prints, and the verb exits 1 like invoke-tool.
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        reason: string;
        receipt?: { safeSummary?: { argDigest?: string } };
      };
      expect(parsed.decision).toBe("needs_approval");
      expect(parsed.reason).toMatch(/approval/i);
      expect(parsed.receipt?.safeSummary?.argDigest).not.toContain("sourceReceiptIds");
      expect(parsed.receipt?.safeSummary?.argDigest).not.toContain("originPath");
    });
  });
describe("skill command", () => {
    // A14/D9 contract change: `hub skill` is a READ. It used to propose a candidate from defaulted
    // name/description/trigger, which is how `hub skill find deploy` minted a durable skill called
    // `agent-generated-skill` from a discovery call. The explicit proposal moved to `hub add-skill`,
    // which now requires all three fields. This case pins BOTH halves of that migration.
    it("reads instead of proposing, and leaves the explicit proposal to add-skill", async () => {
      const read = await runHub([
        "skill",
        "--json",
        "--name",
        "x",
        "--description",
        "y",
        "--reason",
        "z"
      ]);
      expect(read.code).toBe(0);
      const parsedRead = parseJson(read.stdout) as {
        verb: string;
        mode: string;
        decision?: string;
        candidate?: Record<string, unknown>;
      };
      expect(parsedRead.verb).toBe("skill");
      expect(parsedRead.mode).toBe("search");
      expect(parsedRead.decision).toBeUndefined();
      expect(parsedRead.candidate).toBeUndefined();

      const proposed = await runHub([
        "add-skill",
        "--json",
        "--name",
        "x",
        "--description",
        "y",
        "--reason",
        "z"
      ]);
      expect(proposed.code).toBe(0);
      const parsedProposal = parseJson(proposed.stdout) as {
        decision: string;
        candidate: Record<string, unknown> | undefined;
        skill: Record<string, unknown> | undefined;
      };
      expect(parsedProposal.decision).toBe("allow");
      expect(parsedProposal.candidate).toBeDefined();
      expect(parsedProposal.skill).toBeDefined();
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("sets autonomous skill activation mode on every enabled in-scope harness profile", async () => {
      const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
      const result = await runHub(["skill-activation-mode", "autonomous", "--json", ...scope]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        skillActivationMode: string;
        rules: { skillActivationMode?: string };
        profiles: Array<{ profileId: string; surface?: string }>;
      };
      expect(parsed.skillActivationMode).toBe("autonomous");
      expect(parsed.rules.skillActivationMode).toBe("autonomous");
      expect(parsed.profiles.length).toBeGreaterThanOrEqual(1);
    });
  });
describe("skill-forge command", () => {
    it("returns an evaluation with decision and policy", async () => {
      const result = await runHub(["skill-forge", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision: Record<string, unknown>;
        policy: Record<string, unknown>;
        generatedAt: string;
      };
      expect(parsed.decision).toBeDefined();
      expect(parsed.policy).toBeDefined();
      expect(typeof parsed.generatedAt).toBe("string");
    });

    it("persists the receipt, recommendation cluster, and usage telemetry across JSONL-backed CLI runs", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-forge-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const result = await runHub([
          "skill-forge",
          "--json",
          "--verbose",
          "--task",
          "skill forge runtime persistence",
          "--loadedSkill",
          "serai-skill-forge",
          "--reason",
          "update the loaded skill from runtime evidence",
          "--forceSkill"
        ], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          receipt: Record<string, unknown>;
          recommendation?: Record<string, unknown>;
          candidate?: Record<string, unknown>;
          candidateRef?: Record<string, unknown>;
        };
        expect(parsed.receipt.toolName).toBe("hub_evaluate_skill_forge");
        expect(parsed.recommendation?.verdict).toBeNull();
        expect(parsed.candidate).toBeUndefined();
        expect(parsed.candidateRef).toBeUndefined();

        const lines = readFileSync(storePath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string });
        expect(lines.some((line) => line.type === "receipt")).toBe(true);
        // Existing skills may be upserted to cache prepared embedding metadata; the
        // evaluation response itself still carries no newly minted candidate.
        expect(lines.some((line) => line.type === "skill_forge_cluster")).toBe(true);
        expect(lines.some((line) => line.type === "skill_usage")).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("exposes persisted aggregation and feedback commands without a hidden LLM loop", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-feedback-"));
      try {
        const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
        const aggregate = await runHub(["skill-forge-aggregate", "--json"], env);
        expect(aggregate.code).toBe(0);
        const aggregatePayload = parseJson(aggregate.stdout) as { policy: Record<string, unknown>; clusters: unknown[]; crossActorArtifacts: unknown[] };
        expect(aggregatePayload.policy.noGenerativeModel).toBe(true);
        expect(Array.isArray(aggregatePayload.clusters)).toBe(true);
        // P1.R6: the aggregation surfaces a (possibly empty) cross-actor materialization list.
        expect(Array.isArray(aggregatePayload.crossActorArtifacts)).toBe(true);

        const feedback = await runHub([
          "skill-forge-feedback",
          "--json",
          "--signalKind",
          "tool-sequence",
          "--verdict",
          "approved",
          "--observedLift",
          "0.6"
        ], env);
        expect(feedback.code).toBe(0);
        const feedbackPayload = parseJson(feedback.stdout) as { feedback: Record<string, unknown>; weights: Record<string, number> };
        expect(feedbackPayload.feedback.verdict).toBe("approved");
        expect(feedbackPayload.weights["tool-sequence"]).toBeGreaterThan(0);

        const dismiss = await runHub([
          "skill-forge-dismiss",
          "--json",
          "--clusterId",
          "cluster_forge_repeat",
          "--reason",
          "ignored-dashboard"
        ], env);
        expect(dismiss.code).toBe(0);
        const dismissPayload = parseJson(dismiss.stdout) as { dismissed: boolean; recommendationId: string; feedback: Record<string, unknown> };
        expect(dismissPayload.dismissed).toBe(true);
        expect(dismissPayload.recommendationId).toBe("cluster_forge_repeat");
        expect(dismissPayload.feedback.verdict).toBe("ignored");
        const persistedFeedback = readFileSync(env.SERAI_STORE_PATH, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type: string; record: any })
          .filter((line) => line.type === "skill_forge_feedback");
        expect(persistedFeedback.some((line) => line.record.clusterId === "cluster_forge_repeat" && line.record.verdict === "ignored")).toBe(true);

        const missingDismiss = await runHub([
          "skill-forge-dismiss",
          "--json",
          "--clusterId",
          "cluster_forge_missing",
          "--reason",
          "ignored-dashboard"
        ], env);
        expect(missingDismiss.code).not.toBe(0);
        // --json failures carry the message in the stdout error envelope (finding #15).
        const missingError = (JSON.parse(missingDismiss.stdout) as { error?: { message?: string } }).error;
        // The id the caller passed is not repeated back (w7-echo-followups).
        expect(missingError?.message).toContain("Recommendation was not found in this scope.");
        expect(missingDismiss.stdout).not.toContain("cluster_forge_missing");
        expect(missingDismiss.stderr).not.toContain("cluster_forge_missing");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
