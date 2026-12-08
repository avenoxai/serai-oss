import { describe, expect, it } from "vitest";

import { runHub } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("multi-seat sharing commands", () => {
    it("promotes a memory for the owner and writes a receipt", async () => {
      const result = await runHub([
        "promote-resource",
        "--json",
        "--resourceKind",
        "memory",
        "--resourceId",
        "memory_surfaces",
        "--toAudience",
        "workspace-shared",
        "--actor",
        "agent_codex"
      ]);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.promotion.policyDecision).toBe("allow");
      expect(parsed.receipt.toolName).toBe("hub_promote_resource");
    });

    it("blocks promotion for a read-only seat", async () => {
      const result = await runHub([
        "promote-resource",
        "--json",
        "--resourceKind",
        "memory",
        "--resourceId",
        "memory_surfaces",
        "--toAudience",
        "workspace-shared",
        "--actor",
        "agent_readonly"
      ]);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.promotion.policyDecision).toBe("block");
    });

    it("grants a write share with a receipt", async () => {
      // Demo documents are intentionally empty; grant against an existing, marked
      // memory. resolveShareTarget is kind-agnostic, so this covers the same
      // write-share path (admin gate, receipt) end-to-end through the CLI.
      const result = await runHub([
        "grant-share",
        "--json",
        "--resourceKind",
        "memory",
        "--resourceId",
        "memory_surfaces",
        "--granteeWorkspace",
        "ws_partner",
        "--permission",
        "write",
        "--actor",
        "agent_codex"
      ]);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.grant.resourceKind).toBe("memory");
      expect(parsed.grant.permission).toBe("write");
      expect(parsed.receipt.toolName).toBe("hub_grant_resource_share");
    });

    it.each([["abc"], ["-5"], ["0"], ["Infinity"]])(
      "rejects grant-share --ttlMinutes %s before touching the store",
      async (ttlMinutes) => {
        const result = await runHub([
          "grant-share",
          "--json",
          "--resourceKind",
          "memory",
          "--resourceId",
          "memory_surfaces",
          "--granteeWorkspace",
          "ws_partner",
          "--permission",
          "read",
          "--actor",
          "agent_codex",
          "--ttlMinutes",
          ttlMinutes
        ]);
        expect(result.code).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toMatch(/--ttlMinutes must be a positive, finite number of minutes/);
      }
    );

    it("records an evidence-first skill contribution", async () => {
      const result = await runHub([
        "record-contribution",
        "--json",
        "--name",
        "shared workflow skill",
        "--content",
        "procedure body",
        "--triggerReason",
        "repeated workflow",
        "--tools",
        "hub_get_context,hub_record_receipt",
        "--actor",
        "agent_codex"
      ]);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.resolution.action).toBe("new-umbrella");
      expect(parsed.receipt.toolName).toBe("hub_record_skill_contribution");
    });
  });
});
