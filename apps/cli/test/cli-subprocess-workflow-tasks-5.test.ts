import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, JsonlHubStore } from "@serai/core";
import { MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("workflow task commands", () => {

    it("accepts --proposedDefault for task ask and names --defaultAnswer when a TTL lacks it", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-ask-default-"));
      try {
        const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
        const store = new JsonlHubStore(createDemoDataset(), env.SERAI_STORE_PATH);
        const delegated = store.delegateTask({
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code",
          surface: "claude-code", instructions: "Answer a question", source: "cli-test",
          assignedActorId: "agent_codex", assignedSurface: "codex"
        });
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
        const base = ["task", "ask", "--json", ...scope, "--taskId", delegated.task.id, "--question", "Proceed?", "--ttlMinutes", "30"];
        const missing = await runHub(base, env);
        expect(missing.code).toBe(1);
        expect((parseJson(missing.stdout) as { error: { message: string } }).error.message).toContain("--defaultAnswer");
        const accepted = await runHub([...base, "--proposedDefault", "yes"], env);
        expect(accepted.code).toBe(0);
        expect((parseJson(accepted.stdout) as { message: { proposedDefault: string } }).message.proposedDefault).toBe("yes");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("delegation bridge: advise → ack (assigned delegate only) → progress note rides the run timeline", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bridge-advise-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const orchestrator = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_claude_code", "--surface", "claude-code"];
        const delegate = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const delegated = await runHub(["delegate", "--json", ...orchestrator, "--content", "guided lane", "--assignedActor", "agent_codex"], env);
        expect(delegated.code).toBe(0);
        const { task } = parseJson(delegated.stdout) as { task: { id: string; runId: string } };

        const advised = await runHub(["task", "advise", "--json", ...orchestrator, "--taskId", task.id, "--guidance", "Reuse the existing backoff util."], env);
        expect(advised.code).toBe(0);
        const advicePayload = parseJson(advised.stdout) as { message: { id: string; kind: string; status: string }; runEvent: { eventType: string } };
        expect(advicePayload.message.kind).toBe("guidance");
        expect(advicePayload.message.status).toBe("pending");
        expect(advicePayload.runEvent.eventType).toBe("DelegationGuidanceIssued");

        // Only the assigned delegate may acknowledge — the creator is rejected.
        const wrongAck = await runHub(["task", "ack", "--json", ...orchestrator, "--messageId", advicePayload.message.id], env);
        expect(wrongAck.code).toBe(1);
        expect((parseJson(wrongAck.stdout) as { error: { message: string } }).error.message).toMatch(/assigned to agent_codex/);

        const acked = await runHub(["task", "ack", "--json", ...delegate, "--messageId", advicePayload.message.id, "--note", "Will do at the next checkpoint."], env);
        expect(acked.code).toBe(0);
        const ackPayload = parseJson(acked.stdout) as { message: { status: string; metadata?: { ackNote?: string } }; runEvent?: { eventType: string } };
        expect(ackPayload.message.status).toBe("acknowledged");
        expect(ackPayload.message.metadata?.ackNote).toBe("Will do at the next checkpoint.");
        expect(ackPayload.runEvent?.eventType).toBe("DelegationGuidanceAcknowledged");

        const noted = await runHub(["task", "note", "--json", ...delegate, "--taskId", task.id, "--note", "queue port compiles"], env);
        expect(noted.code).toBe(0);
        const notePayload = parseJson(noted.stdout) as {
          state: string;
          committed?: boolean;
          value?: { runEvent?: { eventType: string; runId: string } };
        };
        expect(notePayload.state).toBe("found");
        expect(notePayload.committed).toBe(true);
        expect(notePayload.value?.runEvent?.eventType).toBe("DelegationProgressNoted");
        expect(notePayload.value?.runEvent?.runId).toBe(task.runId);

        // The resolved guidance shows up in the non-default status filter.
        const resolved = await runHub(["task", "messages", "--json", ...orchestrator, "--taskId", task.id, "--status", "acknowledged"], env);
        expect(resolved.code).toBe(0);
        const resolvedMessages = (parseJson(resolved.stdout) as { messages: Array<{ id: string }> }).messages;
        expect(resolvedMessages.map((message) => message.id)).toEqual([advicePayload.message.id]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("task messages treats --limit as opt-in instead of inheriting the shared default", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bridge-limit-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        const delegated = store.delegateTask({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_claude_code",
          surface: "claude-code",
          instructions: "Collect every pending question.",
          source: "cli-limit-test",
          assignedActorId: "agent_codex",
          assignedSurface: "codex",
          now: "2026-06-10T12:00:00.000Z"
        });
        for (let index = 0; index < 18; index += 1) {
          store.askDelegationQuestion({
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            surface: "codex",
            taskId: delegated.task.id,
            body: `Question ${index}?`,
            now: `2026-06-10T12:${index.toString().padStart(2, "0")}:00.000Z`
          });
        }

        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_claude_code", "--surface", "claude-code"];
        const unbounded = await runHub(["task", "messages", "--json", ...scope, "--taskId", delegated.task.id], env);
        expect(unbounded.code).toBe(0);
        expect((parseJson(unbounded.stdout) as { messages: unknown[] }).messages).toHaveLength(18);

        const limited = await runHub(["task", "messages", "--json", ...scope, "--taskId", delegated.task.id, "--limit", "5"], env);
        expect(limited.code).toBe(0);
        expect((parseJson(limited.stdout) as { messages: unknown[] }).messages).toHaveLength(5);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("delegation bridge verb guards fail loudly on missing flags", async () => {
      const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
      const [bare, askNoQuestion, answerNoMessage, badKind] = await Promise.all([
        runHub(["task", "--json", ...scope]),
        runHub(["task", "ask", "--json", ...scope, "--taskId", "task_x"]),
        runHub(["task", "answer", "--json", ...scope, "--answer", "yes"]),
        runHub(["task", "messages", "--json", ...scope, "--messageKind", "bogus"])
      ]);
      expect(bare.code).toBe(1);
      expect((parseJson(bare.stdout) as { error: { message: string } }).error.message).toMatch(/requires a subcommand/);
      expect(askNoQuestion.code).toBe(1);
      expect((parseJson(askNoQuestion.stdout) as { error: { message: string } }).error.message).toMatch(/task ask requires --question/);
      expect(answerNoMessage.code).toBe(1);
      expect((parseJson(answerNoMessage.stdout) as { error: { message: string } }).error.message).toMatch(/task answer requires --messageId/);
      expect(badKind.code).toBe(1);
      expect((parseJson(badKind.stdout) as { error: { message: string } }).error.message).toMatch(/--messageKind must be question or guidance/);
    });
});
});
