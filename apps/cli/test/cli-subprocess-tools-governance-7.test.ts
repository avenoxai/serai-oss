import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson, approveGeneratedApproval } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("memory command", () => {
    it("requests approval before recording memory", async () => {
      const result = await runHub([
        "memory",
        "--json",
        "--sourceReceipt", "receipt_context",
        "--idempotencyKey", "cli-memory-approval",
        "--subject",
        "x",
        "--content",
        "y"
      ]);
      // The governed tool did not run: the envelope prints, and the verb exits 1 like invoke-tool.
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        requiredAction: string;
        memory?: Record<string, unknown>;
        approval: Record<string, unknown>;
        receipt: Record<string, unknown>;
      };
      expect(parsed.decision).toBe("needs_approval");
      expect(parsed.requiredAction).toBe("request_approval");
      expect(parsed.memory).toBeUndefined();
      expect(parsed.approval).toBeDefined();
      expect(parsed.receipt.toolName).toBe("hub_invoke_tool");
    });

    it("persists memory across CLI processes when SERAI_STORE_PATH is set", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-store-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const memoryArgs = [
          "memory",
          "--json",
          "--sourceReceipt", "receipt_context",
          "--idempotencyKey", "cli-jsonl-memory-replay",
          "--subject",
          "JSONL CLI spine",
          "--content",
          "CLI writes replay into later context reads."
        ];
        const approvalRequest = await runHub(memoryArgs, env);
        // Nothing was written yet: the approval request exits 1 like invoke-tool.
        expect(approvalRequest.code).toBe(1);
        const requested = parseJson(approvalRequest.stdout) as { approval: { id: string } };
        await approveGeneratedApproval(requested.approval.id, env);

        const write = await runHub([...memoryArgs, "--approvalId", requested.approval.id], env);
        expect(write.code).toBe(0);
        const written = parseJson(write.stdout) as { decision: string; result: { memory: Record<string, unknown> } };
        expect(written.decision).toBe("executed");
        expect(written.result.memory.subject).toBe("JSONL CLI spine");

        const read = await runHub(["context", "--json", "--verbose", "--limit", "50"], env);
        expect(read.code).toBe(0);
        const parsed = parseJson(read.stdout) as { memories: Array<Record<string, unknown>> };
        expect(parsed.memories.some((item) => item.subject === "JSONL CLI spine")).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
describe("invoke-tool command", () => {
    it("returns needs_approval for a gated provider tool without approval, exiting 1", async () => {
      const result = await runHub([
        "invoke-tool",
        "--json",
        "--tool",
        "github.push_branch",
        "--input",
        "{\"repo\":\"avenox/serai\",\"branch\":\"main\"}"
      ]);
      // The tool did not run, so a `hub invoke-tool ... && next` chain must stop here.
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as Record<string, unknown>;
      expect(parsed.decision).toBe("needs_approval");
      expect(parsed.requiredAction).toBe("request_approval");
      expect(parsed.receipt).toBeDefined();
    });

    it("exits 1 on a blocked decision and still prints the full envelope", async () => {
      const result = await runHub([
        "invoke-tool",
        "--json",
        "--tool",
        "hub.get_context",
        "--executorBackend",
        "daytona",
        "--input",
        "{}"
      ]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as { decision: string; output: { code?: string }; receipt?: unknown };
      expect(parsed.decision).toBe("blocked");
      expect(parsed.output.code).toBe("executor_backend_not_implemented");
      expect(parsed.receipt).toBeDefined();
    });

    it("exits 1 from invoke-host-command when the host command did not run, printing the same envelope", async () => {
      const result = await runHub([
        "invoke-host-command",
        "--json",
        "--input",
        JSON.stringify({
          version: 0,
          command: "gh",
          argv: ["api", "repos/OWNER/REPO"],
          credentialRefs: { token: { kind: "host-env", name: "GH_TOKEN" } }
        })
      ], { SERAI_HOST_COMMAND_ENABLED: "" });
      // Nothing ran on the host, so a `hub invoke-host-command ... && next` chain must stop here.
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        decision: "blocked",
        status: "unavailable",
        code: "host_command_runtime_unavailable",
        gate: "process-env"
      });
      expect(parsed.error).toBeUndefined();
    });

    it("accepts an explicit direct executor backend for native tools", async () => {
      const result = await runHub([
        "invoke-tool",
        "--json",
        "--tool",
        "hub.get_context",
        "--executorBackend",
        "direct",
        "--input",
        "{\"task\":\"cli executor smoke\"}"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string; receipt: { metadata?: Record<string, unknown> } };
      expect(parsed.decision).toBe("executed");
      expect(parsed.receipt.metadata?.executorBackend).toBe("direct");
      expect(parsed.receipt.metadata?.executorOutcome).toBe("executed");
    });

    it("stamps a --usage cost report into the executed receipt's metadata.usage", async () => {
      const result = await runHub([
        "invoke-tool",
        "--json",
        "--tool",
        "hub.get_context",
        "--input",
        "{\"task\":\"cli usage stamp\"}",
        "--usage",
        // alias form + a junk negative field — the hub normalizes and scrubs before stamping.
        "{\"tokensIn\":1500,\"outputTokens\":260,\"usd\":0.021,\"inputTokens\":-1}"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string; receipt: { metadata?: { usage?: unknown } } };
      expect(parsed.decision).toBe("executed");
      expect(parsed.receipt.metadata?.usage).toEqual({ inputTokens: 1500, outputTokens: 260, costUsd: 0.021 });
    });

    it("includes inspection traces in governed invocation JSON", async () => {
      const result = await runHub([
        "invoke-tool",
        "--json",
        "--tool",
        "hub.get_context",
        "--input",
        "{\"task\":\"review https://unknown-egress.example/data\"}"
      ]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        inspection: { summary: { hasUnknownEgress: boolean; recommendedAction: string } };
      };
      expect(parsed.decision).toBe("needs_approval");
      expect(parsed.inspection.summary).toMatchObject({
        hasUnknownEgress: true,
        recommendedAction: "needs_approval"
      });
    });
  });
describe("handoff commands", () => {
    it("opens and loads a handoff across CLI processes with session-scoped receipts", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-handoff-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "store.jsonl") };
      try {
        const open = await runHub([
          "handoff-open",
          "--json",
          "--targetActor",
          "agent_claude_code",
          "--targetSurface",
          "claude-code",
          "--task",
          "handoff smoke",
          "--summary",
          "Transfer the active task to Claude Code.",
          "--fileRef",
          "docs/PRD.md",
          // The caller's session is supplied explicitly: P0.R1 dropped the
          // hardcoded session_skeleton flag default, so this pins the real
          // invariant (the caller's session propagates onto the receipt) rather
          // than a magic default literal.
          "--session",
          "sess_handoff"
        ], env);
        expect(open.code).toBe(0);
        const opened = parseJson(open.stdout) as {
          handoff: Record<string, unknown>;
          receipt: Record<string, unknown>;
          retrievalReceipt: Record<string, unknown>;
        };
        expect(opened.handoff.status).toBe("open");
        expect(opened.receipt.sessionId).toBe("sess_handoff");
        expect(opened.retrievalReceipt.id).toBe((opened.handoff.metadata as Record<string, unknown>).retrievalReceiptId);

        const load = await runHub([
          "handoff-load",
          "--json",
          "--actor",
          "agent_claude_code",
          "--surface",
          "claude-code",
          "--resourceId",
          String(opened.handoff.id),
          "--session",
          "sess_handoff"
        ], env);
        expect(load.code).toBe(0);
        const loaded = parseJson(load.stdout) as {
          handoff: Record<string, unknown>;
          receipt: Record<string, unknown>;
        };
        expect(loaded.handoff.status).toBe("loaded");
        expect(loaded.handoff.loadedByActorId).toBe("agent_claude_code");
        expect(loaded.receipt.sessionId).toBe("sess_handoff");
        expect(typeof loaded.receipt.sequence).toBe("number");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
