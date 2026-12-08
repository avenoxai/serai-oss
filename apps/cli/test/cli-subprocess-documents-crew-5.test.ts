import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("crew commands", () => {

    it("emits a human-readable crew summary without --json", async () => {
      const result = await runHub(["crew"]);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/Serai crew/);
      expect(result.stdout).toMatch(/active operator: Avenox/);
      expect(result.stdout).toMatch(/Context stack/);
    });
});
describe("member lifecycle commands", () => {
    it("invites, activates, changes role, and disables a member through the JSONL runtime store", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-members-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const invite = await runHub([
          "invite-member",
          "--json",
          "--email",
          "cli-member@example.invalid",
          "--role",
          "operator"
        ], env);
        expect(invite.code).toBe(0);
        const invited = parseJson(invite.stdout) as { member: Record<string, unknown>; receipt: Record<string, unknown> };
        expect(invited.member.status).toBe("invited");
        expect(invited.receipt.toolName).toBe("hub_invite_member");

        const activate = await runHub([
          "activate-member",
          "--json",
          "--memberId",
          String(invited.member.id),
          "--userId",
          "user_cli_member"
        ], env);
        expect(activate.code).toBe(0);

        const role = await runHub([
          "change-role",
          "--json",
          "--memberId",
          String(invited.member.id),
          "--role",
          "editor"
        ], env);
        expect(role.code).toBe(0);

        const disable = await runHub([
          "disable-member",
          "--json",
          "--memberId",
          String(invited.member.id),
          "--reason",
          "test cleanup"
        ], env);
        expect(disable.code).toBe(0);

        const list = await runHub(["members", "--json", "--limit", "50"], env);
        expect(list.code).toBe(0);
        const listed = parseJson(list.stdout) as { members: Array<Record<string, unknown>> };
        const member = listed.members.find((item) => item.id === invited.member.id);
        expect(member?.status).toBe("disabled");
        expect(member?.role).toBe("editor");
        expect(member?.userId).toBe("user_cli_member");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
describe("seat template (position) commands", () => {
    it("lists built-in and seeded positions with resolved member policies", async () => {
      const result = await runHub(["seat-templates", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        templates: Array<{ key: string; source: string; baseRole: string }>;
        memberPolicies: Array<{ role: string }>;
      };
      const keys = parsed.templates.map((template) => template.key);
      expect(keys).toEqual(expect.arrayContaining(["administrator", "operator", "observer", "support-agent"]));
      expect(Array.isArray(parsed.memberPolicies)).toBe(true);
    });

    it("creates a position, clamping risk + capabilities to the base role", async () => {
      const result = await runHub([
        "seat-template",
        "create",
        "--json",
        "--label",
        "CLI Reviewer",
        "--baseRole",
        "operator",
        "--riskCeiling",
        "destructive"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        template: { key: string; source: string; baseRole: string; riskCeiling: string };
        receipt: { toolName: string };
      };
      expect(parsed.template.key).toBe("cli-reviewer");
      expect(parsed.template.source).toBe("workspace");
      // operator's ceiling is "write" — the requested "destructive" is clamped down.
      expect(parsed.template.riskCeiling).toBe("write");
      expect(parsed.receipt.toolName).toBe("hub_create_seat_template");
    });

    it("onboards a seat under a position across a JSONL store and materialises tool presets", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-positions-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      try {
        const onboard = await runHub([
          "seat-onboard",
          "--json",
          "--template",
          "operator",
          "--email",
          "cli-onboard@example.invalid"
        ], env);
        expect(onboard.code).toBe(0);
        const parsed = parseJson(onboard.stdout) as {
          member: { role: string; seatTemplateKey: string; status: string };
          appliedRole: string;
          toolPresets: Array<{ preset: { roleScope: string } }>;
        };
        expect(parsed.member.role).toBe("operator");
        expect(parsed.member.seatTemplateKey).toBe("operator");
        expect(parsed.member.status).toBe("invited");
        expect(parsed.toolPresets.length).toBeGreaterThan(0);
        expect(parsed.toolPresets.every((plan) => plan.preset.roleScope === "operator")).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each(["7", "\"x\"", "{}", "[null]", "[7]", "[[]]"])("rejects --toolDefaults %s with the flag's own validation error", async (toolDefaults) => {
      for (const action of ["create", "update"]) {
        const result = await runHub([
          "seat-template",
          action,
          "--json",
          "--template",
          "operator",
          "--label",
          "Tool Defaults Probe",
          "--baseRole",
          "operator",
          "--toolDefaults",
          toolDefaults
        ]);
        expect(result.code).toBe(1);
        const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
        expect(parsed.error.code).toBe("command_error");
        expect(parsed.error.message).toBe("--toolDefaults must be a JSON array of objects.");
      }
    });

    it.each([
      "[{}]",
      "[{\"toolPattern\":7,\"decision\":\"ask_before\",\"riskLevel\":\"write\"}]",
      "[{\"toolPattern\":\"github.*\"}]",
      "[{\"toolPattern\":\"github.*\",\"decision\":\"banana\"}]",
      "[{\"toolPattern\":\"github.*\",\"decision\":\"never_allow\",\"riskLevel\":\"bogus\"}]",
      "[{\"toolPattern\":\"github.*\",\"decision\":\"never_allow\",\"reason\":7}]"
    ])("rejects a malformed --toolDefaults entry %s before it reaches the store", async (toolDefaults) => {
      for (const action of ["create", "update"]) {
        const result = await runHub([
          "seat-template",
          action,
          "--json",
          "--template",
          "operator",
          "--label",
          "Tool Defaults Entry Probe",
          "--baseRole",
          "operator",
          "--toolDefaults",
          toolDefaults
        ]);
        expect(result.code).toBe(1);
        const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
        expect(parsed.error.code).toBe("command_error");
        expect(parsed.error.message).toBe(
          "--toolDefaults entries must be {toolPattern: string, decision: always_allow|ask_before|never_allow, riskLevel?: read|write|external|destructive, reason?: string}."
        );
      }
    });

    it("accepts a well-formed --toolDefaults array and stores it unchanged", async () => {
      const toolDefaults = [
        { toolPattern: "github.*", riskLevel: "write", decision: "ask_before", reason: "review first" },
        { toolPattern: "slack.post_message", decision: "never_allow" }
      ];
      const result = await runHub([
        "seat-template",
        "create",
        "--json",
        "--label",
        "Tool Defaults Valid Probe",
        "--baseRole",
        "operator",
        "--toolDefaults",
        JSON.stringify(toolDefaults)
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { template: { toolDefaults: unknown[] } };
      expect(parsed.template.toolDefaults).toEqual(toolDefaults);

      // JSON null still means "flag not provided": the position gets its ceiling's defaults.
      const viaNull = await runHub([
        "seat-template",
        "create",
        "--json",
        "--label",
        "Tool Defaults Null Probe",
        "--baseRole",
        "operator",
        "--toolDefaults",
        "null"
      ]);
      expect(viaNull.code).toBe(0);
      expect(Array.isArray((parseJson(viaNull.stdout) as { template: { toolDefaults: unknown[] } }).template.toolDefaults)).toBe(true);
    });

    it("rejects position management from a viewer-capable identity", async () => {
      const result = await runHub([
        "seat-template",
        "create",
        "--json",
        "--actor",
        "agent_readonly",
        "--label",
        "Sneaky",
        "--baseRole",
        "editor"
      ]);
      expect(result.code).not.toBe(0);
      expect(`${result.stderr}\n${result.stdout}`).toMatch(/admin-capable/i);
    });
  });
describe("soul-event command", () => {
    it("requests approval before recording an event", async () => {
      const result = await runHub([
        "soul-event",
        "--json",
        "--resourceId",
        "soul_echo",
        "--eventType",
        "human-note",
        "--subject",
        "Prefer short closeouts"
      ]);
      // The governed tool did not run: the envelope prints, and the verb exits 1 like invoke-tool.
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        requiredAction: string;
        event?: Record<string, unknown>;
        approval: Record<string, unknown>;
        receipt: Record<string, unknown>;
      };
      expect(parsed.decision).toBe("needs_approval");
      expect(parsed.requiredAction).toBe("request_approval");
      expect(parsed.event).toBeUndefined();
      expect(parsed.approval).toBeDefined();
      expect(parsed.receipt.toolName).toBe("hub_invoke_tool");
    });
  });
});
