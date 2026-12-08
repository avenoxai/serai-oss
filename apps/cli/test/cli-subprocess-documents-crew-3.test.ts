import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runHub, parseJson, approveGeneratedApproval } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("souls command", () => {
    it("returns active Soul context and rendered markdown", async () => {
      const result = await runHub(["souls", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        soul: { profile?: Record<string, unknown>; injection: Record<string, unknown> };
        markdown: string;
      };
      expect(parsed.soul.profile?.id).toBe("soul_echo");
      expect(parsed.soul.injection.enabled).toBe(true);
      expect(parsed.markdown).toContain("# Soul: Echo");
    });

    it("resolves the always-on Echo persona for the claude-code surface (P0.R4)", async () => {
      const result = await runHub(["souls", "--json", "--surface", "claude-code"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        soul: { profile?: Record<string, unknown>; injection: Record<string, unknown> };
        markdown: string;
      };
      expect(parsed.soul.profile?.id).toBe("soul_echo");
      expect(parsed.soul.injection.enabled).toBe(true);
      expect(parsed.markdown).toContain("# Soul: Echo");
    });
  });
describe("soul command", () => {
    it("requests approval before creating a profile", async () => {
      const result = await runHub([
        "soul",
        "--json",
        "--name",
        "Test Soul",
        "--description",
        "A test persona.",
        "--body",
        "Keep it short.",
        "--soulStatus",
        "draft"
      ]);
      // The governed tool did not run: the envelope prints, and the verb exits 1 like invoke-tool.
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        requiredAction: string;
        profile?: Record<string, unknown>;
        approval: Record<string, unknown>;
        receipt: Record<string, unknown>;
      };
      expect(parsed.decision).toBe("needs_approval");
      expect(parsed.requiredAction).toBe("request_approval");
      expect(parsed.profile).toBeUndefined();
      expect(parsed.approval).toBeDefined();
      expect(parsed.receipt.toolName).toBe("hub_invoke_tool");
    });

    it("persists Soul profile and events across CLI processes when SERAI_STORE_PATH is set", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-soul-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const createArgs = [
          "soul",
          "--json",
          "--name",
          "JSONL CLI Soul",
          "--description",
          "A persisted profile.",
          "--body",
          "Replay this profile into later CLI reads.",
          "--soulStatus",
          "active"
        ];
        const approvalRequest = await runHub(createArgs, env);
        // Nothing was written yet: the approval request exits 1 like invoke-tool.
        expect(approvalRequest.code).toBe(1);
        const requested = parseJson(approvalRequest.stdout) as { approval: { id: string } };
        await approveGeneratedApproval(requested.approval.id, env);

        const create = await runHub([...createArgs, "--approvalId", requested.approval.id], env);
        expect(create.code).toBe(0);
        const created = parseJson(create.stdout) as { profile: Record<string, unknown>; decision: string };
        expect(created.decision).toBe("executed");

        const eventArgs = [
          "soul-event",
          "--json",
          "--resourceId",
          String(created.profile.id),
          "--eventType",
          "human-note",
          "--subject",
          "CLI Soul events replay"
        ];
        const eventApprovalRequest = await runHub(eventArgs, env);
        // Nothing was written yet: the approval request exits 1 like invoke-tool.
        expect(eventApprovalRequest.code).toBe(1);
        const requestedEvent = parseJson(eventApprovalRequest.stdout) as { approval: { id: string } };
        await approveGeneratedApproval(requestedEvent.approval.id, env);

        const event = await runHub([...eventArgs, "--approvalId", requestedEvent.approval.id], env);
        expect(event.code).toBe(0);

        const read = await runHub(["souls", "--json", "--limit", "50"], env);
        expect(read.code).toBe(0);
        const parsed = parseJson(read.stdout) as {
          soul: { profile?: Record<string, unknown> };
          events: Array<Record<string, unknown>>;
        };
        expect(parsed.soul.profile?.name).toBe("JSONL CLI Soul");
        expect(parsed.events.some((item) => item.summary === "CLI Soul events replay")).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
