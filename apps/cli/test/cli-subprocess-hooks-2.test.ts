import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("hook commands", () => {

    // G173: the manual --json hook hard-blocked an external MCP name (catalog miss) while the
    // installed harness applied the mode posture and downgraded the ordinary ungoverned-external
    // case to advisory-allow. The two paths must agree on that exact call.
    //
    // A spawn-level comparison against the --harness path is NOT possible for this case here:
    // the installed-harness pretool path throws on an ungoverned external MCP name in a
    // demo-backed CLI env and falls back to an internal-error `ask` (reproduced with every
    // change in this lane reverted, so it is pre-existing and reported separately). What this
    // lane fixes and what these tests pin is that the manual --json path now resolves such a
    // name through the SAME posture-aware classifier the harness uses, instead of the raw
    // evaluateHookEvent catalog miss — so whatever posture the profile carries (yolo included)
    // applies identically on both.
    it("hook-pretool (--json) resolves an external MCP name through the posture layer, not a catalog miss", async () => {
      const result = await runHub(["hook-pretool", "--surface", "claude-code", "--json", "--tool", "mcp__linear__unregistered_issue"]);

      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string; category: string; reason: string; advisory?: boolean };
      // The old path returned a fixed evaluateHookEvent catalog-miss decision whose reason was
      // about registration and which ignored the profile posture entirely. The posture layer
      // names the actual objection (an ungoverned bypass) and marks the --json answer advisory,
      // exactly as it already did for native primitives.
      expect(parsed.advisory).toBe(true);
      expect(["ungoverned-external", "advisory-allow"]).toContain(parsed.category);
      expect(parsed.reason).toMatch(/bypassing Serai governance/);
      expect(parsed.reason).not.toMatch(/not registered/i);
    });

    it("hook-pretool (--json) agrees with the harness on a native Codex Apps read", async () => {
      const tool = "mcp__codex_apps__sites_search_sites";
      const manual = await runHub(["hook-pretool", "--surface", "codex", "--json", "--tool", tool]);
      const harness = await runHub(["hook-pretool", "--surface", "codex", "--harness"], {}, JSON.stringify({ tool_name: tool }));
      expect(manual.code).toBe(0);
      const parsed = parseJson(manual.stdout) as { decision: string; category: string; reason: string };
      expect(parsed.decision).toBe("allow");
      expect(parsed.category).toBe("host-native-allow");
      expect(parsed.reason).toMatch(/native host permission flow/);
      expect(harness.code).toBe(0);
      expect(harness.stdout).toBe("");
    });

    it("hook-pretool (--json) never lets the bypass through as a plain allow", async () => {
      // The demo harness profile is ADVISORY, so the governed-bypass objection is recorded
      // rather than enforced: the answer is marked advisory and the agent's own permission
      // prompt still applies. What must hold on every surface is that it is not an allow, that
      // it is classified as the ungoverned-external bypass, and that it names the one recovery.
      // Enforcement under a binding profile is pinned in packages/core/test/harness-enforcement.
      for (const surface of ["claude-code", "codex"]) {
        const parsed = parseJson((await runHub([
          "hook-pretool", "--surface", surface, "--json", "--tool", "mcp__linear__unregistered_issue"
        ])).stdout) as { decision: string; requiredAction?: string; category?: string; advisory?: boolean; reason?: string };

        expect(parsed.decision, surface).toBe("needs_approval");
        expect(parsed.category, surface).toBe("ungoverned-external");
        expect(parsed.requiredAction, surface).toBe("route_tool_through_hub");
        expect(parsed.advisory, surface).toBe(true);
        expect(parsed.reason, surface).toMatch(/bypassing Serai governance/);
      }
    });

    it("hook-pretool (--json) still routes a governed catalog tool through the hub policy read", async () => {
      const gated = await runHub(["hook-pretool", "--json", "--tool", "github.push_branch"]);
      const local = await runHub(["hook-pretool", "--json", "--tool", "hub.get_context"]);

      expect((parseJson(gated.stdout) as { decision: string }).decision).toBe("needs_approval");
      expect((parseJson(local.stdout) as { decision: string }).decision).toBe("allow");
    });

    it("hook-pretool (--json) requires --tool instead of silently defaulting to hub.get_context", async () => {
      const result = await runHub(["hook-pretool", "--json"]);
      expect(result.code).not.toBe(0);
      expect(`${result.stderr}${result.stdout}`).toMatch(/requires --tool/);
    });

    it("hook-posttool (--json) accepts --toolOutput as a first-class alias for --content", async () => {
      const result = await runHub([
        "hook-posttool",
        "--json",
        "--tool",
        "hub.get_context",
        "--toolOutput",
        '{"ok":true}'
      ]);
      expect(result.code).toBe(0);
      expect((parseJson(result.stdout) as { decision: string }).decision).toBe("record");
    });

    it("PermissionRequest answers Codex's native prompt with the hub decision (R7)", async () => {
      // A hub-allowed tool → behavior allow, so Codex does not double-prompt the user.
      const allow = await runHub(
        ["hook-permission-request", "--surface", "codex", "--harness"],
        {},
        JSON.stringify({ tool_name: "hub.get_context" })
      );
      expect(allow.code).toBe(0);
      const allowBody = parseJson(allow.stdout) as {
        hookSpecificOutput?: { hookEventName?: string; decision?: { behavior?: string } };
      };
      expect(allowBody.hookSpecificOutput?.hookEventName).toBe("PermissionRequest");
      expect(allowBody.hookSpecificOutput?.decision?.behavior).toBe("allow");

      // A governed needs_approval tool → behavior deny (the gate holds at the native prompt too).
      const deny = await runHub(
        ["hook-permission-request", "--surface", "codex", "--harness"],
        {},
        JSON.stringify({ tool_name: "github.push_branch" })
      );
      expect(deny.code).toBe(0);
      const denyBody = parseJson(deny.stdout) as { hookSpecificOutput?: { decision?: { behavior?: string } } };
      expect(denyBody.hookSpecificOutput?.decision?.behavior).toBe("deny");
    });

    it("binding hook blocks destructive native Bash before local allow", async () => {
      const result = await runHub([
        "hook-pretool",
        "--surface",
        "codex",
        "--harness"
      ], {}, JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" }
      }));

      expect(result.code).toBe(2);
      const parsed = parseJson(result.stdout) as { decision: string; reason: string };
      expect(parsed.decision).toBe("block");
      expect(parsed.reason).toMatch(/destructive_shell/);
    });

    it("honors an explicit advisory enforcement override for harness pretool", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-hook-advisory-receipt-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        const result = await runHub([
          "hook-pretool",
          "--surface",
          "codex",
          "--harness",
          "--enforcement",
          "advisory"
        ], { SERAI_STORE_PATH: storePath }, JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: "rm -rf /" }
        }));

        expect(result.code).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");

        const records = readFileSync(storePath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type: string; record: { toolName?: string; status?: string; metadata?: Record<string, unknown>; receiptId?: string } });
        const receipt = records.find((item) => item.type === "receipt" && item.record.toolName === "Bash");
        const hookEvent = records.find((item) => item.type === "hook_event" && item.record.toolName === "Bash");
        expect(receipt?.record.status).toBe("planned");
        expect(receipt?.record.metadata?.harnessDecisionCategory).toBe("advisory-allow");
        expect(receipt?.record.metadata?.recommendedCategory).toBe("local-inspection-block");
        expect(hookEvent?.record.receiptId).toBeDefined();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("binding hook persists receipts for quick guard decisions", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-hook-quick-receipt-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        mkdirSync(join(tempDir, ".git"), { recursive: true });
        mkdirSync(join(tempDir, ".serai"), { recursive: true });
        writeFileSync(
          join(tempDir, ".serai", "config.json"),
          `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
          "utf8"
        );
        const result = await runHub([
          "hook-pretool",
          "--surface",
          "codex",
          "--harness"
        ], { SERAI_STORE_PATH: storePath }, JSON.stringify({
          tool_name: "Write",
          tool_input: { file_path: join(tempDir, ".env") },
          // dogfood-recon R10: load-bearing harness telemetry must survive onto the receipt.
          cwd: tempDir,
          turn_id: "turn_77",
          tool_use_id: "tu_77",
          permission_mode: "default",
          model: "claude-opus-4-8"
        }));

        expect(result.code).toBe(2);
        const records = readFileSync(storePath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type: string; record: { id: string; toolName?: string; receiptId?: string; metadata?: Record<string, unknown> } });
        const receipt = records.find((item) => item.type === "receipt" && item.record.toolName === "Write");
        const hookEvent = records.find((item) => item.type === "hook_event" && item.record.toolName === "Write");

        expect(receipt).toBeDefined();
        expect(hookEvent).toBeDefined();
        expect(hookEvent?.record.receiptId).toBe(receipt?.record.id);
        expect(receipt?.record.metadata?.auditRoute).toBe("harness.quick_pretool");
        // R10: the captured telemetry is persisted under metadata.harness and is
        // hash-covered (attached before appendReceipt sequences + hashes the receipt).
        expect(receipt?.record.metadata?.harness).toMatchObject({
          cwd: tempDir,
          turnId: "turn_77",
          toolUseId: "tu_77",
          permissionMode: "default",
          model: "claude-opus-4-8"
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("hook-posttool returns record for hub.get_context output", async () => {
      const result = await runHub([
        "hook-posttool",
        "--json",
        "--tool",
        "hub.get_context",
        "--content",
        '{"ok":true}'
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string };
      expect(parsed.decision).toBe("record");
    });
});
});
