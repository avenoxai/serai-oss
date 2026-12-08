import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson, approveGeneratedApproval } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("version + checkpoint + rollback-plan commands", () => {
    it("version returns version + receipt after approval", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-version-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const versionArgs = [
        "version",
        "--json",
        "--operation",
        "create",
        "--resourceKind",
        "memory",
        "--name",
        "test",
        "--content",
        '{"k":"v"}'
        ];
        const approvalRequest = await runHub(versionArgs, env);
        // No version was recorded yet: the approval request exits 1 like invoke-tool.
        expect(approvalRequest.code).toBe(1);
        const requested = parseJson(approvalRequest.stdout) as {
          decision: string;
          version?: Record<string, unknown>;
          approval: { id: string };
        };
        expect(requested.decision).toBe("needs_approval");
        expect(requested.version).toBeUndefined();
        await approveGeneratedApproval(requested.approval.id, env);

        const result = await runHub([...versionArgs, "--approvalId", requested.approval.id], env);
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          decision: string;
          version: Record<string, unknown>;
          receipt: Record<string, unknown>;
        };
        expect(parsed.decision).toBe("executed");
        expect(parsed.version).toBeDefined();
        expect(parsed.receipt).toBeDefined();
        expect(parsed.version.resourceKind).toBe("memory");
        expect(parsed.version.resourceName).toBe("test");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("checkpoint returns checkpoint + receipt", async () => {
      const result = await runHub([
        "checkpoint",
        "--json",
        "--name",
        "test checkpoint"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        checkpoint: Record<string, unknown>;
        receipt: Record<string, unknown>;
      };
      expect(parsed.checkpoint).toBeDefined();
      expect(parsed.receipt).toBeDefined();
      expect(parsed.checkpoint.name).toBe("test checkpoint");
      expect(parsed.checkpoint.status).toBe("sealed");
    });

    it("rollback-plan returns plan + receipt when --checkpointId is provided", async () => {
      const result = await runHub([
        "rollback-plan",
        "--json",
        "--checkpointId",
        "checkpoint_v0_skeleton"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        plan: Record<string, unknown>;
        receipt: Record<string, unknown>;
      };
      expect(parsed.plan).toBeDefined();
      expect(parsed.receipt).toBeDefined();
      expect(Array.isArray((parsed.plan as { actions: unknown[] }).actions)).toBe(true);
    });

    it("rollback-plan errors when --checkpointId is missing", async () => {
      const result = await runHub(["rollback-plan", "--json"]);
      expect(result.code).not.toBe(0);
      // --json failures carry the message in the stdout error envelope (finding #15).
      const parsed = JSON.parse(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toContain("--checkpointId");
    });
  });
describe("unknown command", () => {
    it("returns the typed problem envelope without hydrating command discovery", async () => {
      const result = await runHub(["zzz", "--json"]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        error: { code: string; message: string; hint?: string; retryable: boolean };
      };
      expect(parsed.error).toEqual({
        code: "unknown_command",
        message: 'Unknown command "zzz".',
        hint: "Run 'hub commands' to list commands.",
        retryable: false
      });
    });
  });
});
