import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson, approveGeneratedApproval } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("workflow task commands", () => {

    it("tool register rejects manual/local executable catalog writes", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-tool-register-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const registered = await runHub([
          "tool",
          "register",
          "--json",
          ...scope,
          "--name",
          "ops.deploy_contabo",
          "--risk",
          "write",
          "--description",
          "Deploy Serai on Contabo.",
          "--requiresApproval",
          "--executorBackend",
          "local",
          "--allowedSurfaces",
          "codex,cli"
        ], env);
        expect(registered.code).toBe(1);
        // The invariant is the rejection + message, not the stream: --json renders the
        // structured error envelope on stdout since the error-honesty pass.
        expect(`${registered.stdout}${registered.stderr}`).toMatch(/manual tools are reference-only/i);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("inbound-event --dispatch materializes a claimable triggered-run task without executing the tool (P4.R1)", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-dispatch-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        // trigger-register is one governed hub.register_trigger call: request, approve, re-run.
        const regArgs = ["trigger-register", "--json", ...scope, "--sourceProvider", "github", "--sourceEvent", "pull_request.opened", "--name", "pr-opened", "--targetToolName", "my_governed_tool"];
        const regRequest = await runHub(regArgs, env);
        expect(regRequest.code).toBe(1);
        const regApproval = (parseJson(regRequest.stdout) as { approval: { id: string } }).approval;
        await approveGeneratedApproval(regApproval.id, env);
        const reg = await runHub([...regArgs, "--approvalId", regApproval.id], env);
        expect(reg.code).toBe(0);
        const trigger = (parseJson(reg.stdout) as { registration: { id: string } }).registration;

        const fired = await runHub(["inbound-event", "--json", ...scope, "--dispatch", "--triggerId", trigger.id, "--sourceProvider", "github", "--sourceEvent", "pull_request.opened", "--externalEventId", "evt_cli_dispatch"], env);
        expect(fired.code).toBe(0);
        const dispatch = parseJson(fired.stdout) as {
          dispatched: boolean;
          task?: { id: string; kind: string; status: string; targetToolName: string; assignedActorId: string };
          event: { status: string };
        };
        expect(dispatch.dispatched).toBe(true);
        expect(dispatch.task?.kind).toBe("triggered-run");
        expect(dispatch.task?.status).toBe("waiting_agent");
        expect(dispatch.task?.targetToolName).toBe("my_governed_tool");
        expect(dispatch.task?.assignedActorId).toBe("agent_codex");
        expect(dispatch.event.status).toBe("dispatched");

        // The materialized task is now claimable by its assignee via the pull-queue.
        const listed = await runHub(["tasks-list", "--json", "--workspace", "ws_demo", "--project", "proj_serai", "--assignedActor", "agent_codex"], env);
        expect(listed.code).toBe(0);
        const tasks = (parseJson(listed.stdout) as { tasks: Array<{ id: string }> }).tasks;
        expect(tasks.map((task) => task.id)).toContain(dispatch.task!.id);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("delegation bridge: delegate --laneClaims → brief → ask → answer with SoD + ownerOverride (ADR delegation-bridge.v1)", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bridge-ask-"));
      const storePath = join(tempDir, "store.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const orchestrator = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_claude_code", "--surface", "claude-code"];
        const delegate = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

        const delegated = await runHub(
          ["delegate", "--json", ...orchestrator, "--content", "port the retry helper", "--assignedActor", "agent_codex", "--assignedSurface", "codex", "--laneClaims", "packages/core/src/queue/**,packages/core/test/queue/**"],
          env
        );
        expect(delegated.code).toBe(0);
        const { task } = parseJson(delegated.stdout) as { task: { id: string; laneClaims?: string[] } };
        expect(task.laneClaims).toEqual(["packages/core/src/queue/**", "packages/core/test/queue/**"]);

        // The brief is the protocol text the orchestrator hands the spawned delegate.
        const brief = await runHub(["task", "brief", task.id, "--json", ...orchestrator], env);
        expect(brief.code).toBe(0);
        const briefPayload = parseJson(brief.stdout) as { taskId: string; brief: string };
        expect(briefPayload.taskId).toBe(task.id);
        expect(briefPayload.brief).toContain(`hub task ask --taskId ${task.id}`);
        expect(briefPayload.brief).toContain("--defaultAnswer");
        expect(briefPayload.brief).toContain("packages/core/src/queue/**");

        const asked = await runHub(
          ["task", "ask", "--json", ...delegate, "--taskId", task.id, "--question", "exponential or fixed backoff?", "--options", "exponential,fixed", "--defaultAnswer", "exponential", "--ttlMinutes", "30"],
          env
        );
        expect(asked.code).toBe(0);
        const askPayload = parseJson(asked.stdout) as { message: { id: string; status: string; kind: string; expiresAt?: string }; receipt: { toolName: string }; runEvent: { eventType: string } };
        expect(askPayload.message.kind).toBe("question");
        expect(askPayload.message.status).toBe("pending");
        expect(askPayload.message.expiresAt).toBeTruthy();
        expect(askPayload.receipt.toolName).toBe("hub_ask_delegation");
        expect(askPayload.runEvent.eventType).toBe("DelegationQuestionAsked");

        const pending = await runHub(["task", "messages", "--json", ...orchestrator, "--taskId", task.id], env);
        expect(pending.code).toBe(0);
        const pendingMessages = (parseJson(pending.stdout) as { messages: Array<{ id: string; status: string }> }).messages;
        expect(pendingMessages.map((message) => message.id)).toEqual([askPayload.message.id]);

        // agent_claude_code and agent_codex share user_avenox: SoD blocks the answer…
        const blocked = await runHub(["task", "answer", "--json", ...orchestrator, "--messageId", askPayload.message.id, "--answer", "exponential"], env);
        expect(blocked.code).toBe(1);
        expect((parseJson(blocked.stdout) as { error: { message: string } }).error.message).toMatch(/Separation of duties/);

        // …and the solo-owner escape hatch records the override on the resolution receipt.
        const answered = await runHub(["task", "answer", "--json", ...orchestrator, "--messageId", askPayload.message.id, "--answer", "exponential", "--ownerOverride"], env);
        expect(answered.code).toBe(0);
        const answerPayload = parseJson(answered.stdout) as { message: { status: string; answer: string; resolution: string }; receipt: { metadata?: { ownerOverride?: boolean } } };
        expect(answerPayload.message.status).toBe("answered");
        expect(answerPayload.message.answer).toBe("exponential");
        expect(answerPayload.message.resolution).toBe("answered");
        expect(answerPayload.receipt.metadata?.ownerOverride).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
});
});
