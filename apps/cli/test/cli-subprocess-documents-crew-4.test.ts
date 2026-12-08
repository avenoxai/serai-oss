import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approveGeneratedApproval, MULTI_COMMAND_TEST_TIMEOUT_MS, runHub, parseJson } from "./cli-subprocess-helpers.js";

// `seat-profile`, `bind-agent` and `revoke-binding` are one governed tool call each
// (`hub.create_seat_profile`, `hub.bind_agent_to_seat`, `hub.revoke_agent_registration`): request (exit 1, needs_approval, nothing written), approve,
// re-run with --approvalId. Approvals live in the store, so every write case uses a persisted one.
async function runApproved(args: string[], env: Record<string, string>, toolName: string) {
  const request = await runHub(args, env);
  expect(request.code).toBe(1);
  const requested = parseJson(request.stdout) as { decision: string; registration?: unknown; profile?: unknown; approval?: { id: string; toolName: string } };
  expect(requested.decision).toBe("needs_approval");
  expect(requested.registration).toBeUndefined();
  expect(requested.profile).toBeUndefined();
  expect(requested.approval?.toolName).toBe(toolName);
  await approveGeneratedApproval(requested.approval!.id, env);
  return await runHub([...args, "--approvalId", requested.approval!.id], env);
}

function withStore<T>(prefix: string, body: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const tempDir = mkdtempSync(join(tmpdir(), prefix));
  return body({ SERAI_STORE_PATH: join(tempDir, "events.jsonl") }).finally(() => rmSync(tempDir, { recursive: true, force: true }));
}

describe("hub CLI", () => {
describe("crew commands", () => {

    it("crew returns the resolved operator, profiles list, registrations, and a context stack", async () => {
      const result = await runHub(["crew", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        operator: { profile?: { id: string }; injection: { enabled: boolean } };
        profiles: Array<{ id: string }>;
        registrations: Array<{ id: string }>;
        stack: { layers: Array<{ kind: string; enabled: boolean }> };
      };
      expect(parsed.operator.profile?.id).toBe("seat_avenox");
      expect(parsed.profiles.map((p) => p.id)).toContain("seat_avenox");
      expect(parsed.registrations.map((r) => r.id)).toContain("reg_codex_for_avenox");
      expect(parsed.stack.layers.map((l) => l.kind)).toContain("seat-profile");
    });

    it("seat-profiles lists seat profiles in scope", async () => {
      const result = await runHub(["seat-profiles", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { profiles: Array<{ id: string }> };
      const ids = parsed.profiles.map((profile) => profile.id);
      expect(ids).toContain("seat_avenox");
      expect(ids).toContain("seat_ayse");
    });

    it("seat-profile creates a new profile + receipt anchored to a workspace member", async () => {
      await withStore("serai-cli-crew-seat-profile-", async (env) => {
        const result = await runApproved([
          "seat-profile",
          "--json",
          "--memberId",
          "member_ayse",
          "--name",
          "Ayşe (extra)",
          "--role",
          "Test product role",
          "--seatStatus",
          "draft"
        ], env, "hub.create_seat_profile");
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          profile: { preferredName: string; ownerId: string; memberId: string; roleSummary?: string };
          receipt: { toolName: string; riskLevel: string; status: string; metadata?: { targetToolName?: string } };
        };
        expect(parsed.profile.preferredName).toBe("Ayşe (extra)");
        expect(parsed.profile.memberId).toBe("member_ayse");
        expect(parsed.profile.ownerId).toBe("user_ayse");
        expect(parsed.profile.roleSummary).toBe("Test product role");
        // The envelope's receipt is the router's; the tool that ran is named in its metadata.
        expect(parsed.receipt.toolName).toBe("hub_invoke_tool");
        expect(parsed.receipt.metadata?.targetToolName).toBe("hub.create_seat_profile");
        expect(parsed.receipt.status).toBe("executed");
        expect(parsed.receipt.riskLevel).toBe("write");
      });
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it.each([
      {
        command: ["seat-profile", "--json", "--actor", "agent_readonly", "--memberId", "member_ayse", "--name", "Viewer Created Seat"],
        message: /Creating seat profiles requires a write-capable agent identity/
      },
      {
        command: ["seat-profile-event", "--json", "--actor", "agent_readonly", "--resourceId", "seat_avenox", "--subject", "viewer edit"],
        message: /Recording seat profile events requires a write-capable agent\s+identity/
      },
      {
        command: ["bind-agent", "--json", "--actor", "agent_readonly", "--resourceId", "seat_avenox"],
        message: /Binding agents to seats requires a write-capable agent identity/
      },
      {
        command: ["revoke-binding", "--json", "--actor", "agent_readonly", "--resourceId", "reg_claude_for_ayse"],
        message: /Revoking agent registrations requires a write-capable agent\s+identity/
      }
    ])("blocks read-only crew write command $command.0", async ({ command, message }) => {
      const result = await runHub(command);
      expect(result.code).not.toBe(0);
      expect(`${result.stderr}\n${result.stdout}`).toMatch(message);
    });

    it("crew --global does not resolve a project-scoped registration or owner fallback in a multi-member workspace", async () => {
      const result = await runHub([
        "crew",
        "--json",
        "--global",
        "--actor",
        "agent_claude_code",
        "--surface",
        "claude-code"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        operator: { profile?: { id: string }; registration?: { id: string } };
        registrations: Array<{ id: string }>;
      };
      expect(parsed.operator.registration).toBeUndefined();
      expect(parsed.operator.profile).toBeUndefined();
      expect(parsed.registrations.map((item) => item.id)).not.toContain("reg_claude_for_ayse");
    });

    it("bind-agent returns an active registration + write-risk receipt", async () => {
      await withStore("serai-cli-crew-bind-", async (env) => {
        const bound = await runApproved([
          "bind-agent",
          "--json",
          "--actor",
          "agent_hermes",
          "--resourceId",
          "seat_avenox"
        ], env, "hub.bind_agent_to_seat");
        expect(bound.code).toBe(0);
        const boundParsed = parseJson(bound.stdout) as {
          decision: string;
          registration: { id: string; status: string; actorId: string; seatProfileId: string };
          receipt: { toolName: string; riskLevel: string; status: string; actorId: string; metadata?: { targetToolName?: string } };
        };
        expect(boundParsed.decision).toBe("executed");
        expect(boundParsed.registration.status).toBe("active");
        expect(boundParsed.registration.actorId).toBe("agent_hermes");
        expect(boundParsed.registration.seatProfileId).toBe("seat_avenox");
        // The receipt on the envelope is now the router's: the governed entry point, the tool
        // that ran, who ran it and that it ran. Still write-risk.
        expect(boundParsed.receipt.toolName).toBe("hub_invoke_tool");
        expect(boundParsed.receipt.metadata?.targetToolName).toBe("hub.bind_agent_to_seat");
        expect(boundParsed.receipt.actorId).toBe("agent_hermes");
        expect(boundParsed.receipt.status).toBe("executed");
        expect(boundParsed.receipt.riskLevel).toBe("write");
      });
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("bind-agent rejects project-scoped seat profiles in global scope", async () => {
      const bound = await runHub([
        "bind-agent",
        "--json",
        "--global",
        "--actor",
        "agent_codex",
        "--resourceId",
        "seat_ayse"
      ]);
      expect(bound.code).not.toBe(0);
      expect(`${bound.stderr}\n${bound.stdout}`).toMatch(/Seat profile project scope does not match registration scope/);
    });

    it("revoke-binding flips a fixture registration to revoked with a write-risk receipt", async () => {
      await withStore("serai-cli-crew-revoke-", async (env) => {
        const revoked = await runApproved([
          "revoke-binding",
          "--json",
          "--resourceId",
          "reg_claude_for_ayse"
        ], env, "hub.revoke_agent_registration");
        expect(revoked.code).toBe(0);
        const revokedParsed = parseJson(revoked.stdout) as {
          registration: { status: string; revokedBy: string };
          receipt: { toolName: string; riskLevel: string; status: string; metadata?: { targetToolName?: string } };
        };
        expect(revokedParsed.registration.status).toBe("revoked");
        expect(revokedParsed.receipt.toolName).toBe("hub_invoke_tool");
        expect(revokedParsed.receipt.metadata?.targetToolName).toBe("hub.revoke_agent_registration");
        expect(revokedParsed.receipt.status).toBe("executed");
        expect(revokedParsed.receipt.riskLevel).toBe("write");
      });
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("bind + revoke survives a process boundary when SERAI_STORE_PATH is set", async () => {
      await withStore("serai-cli-crew-", async (env) => {
        const bound = await runApproved([
          "bind-agent",
          "--json",
          "--actor",
          "agent_hermes",
          "--resourceId",
          "seat_avenox"
        ], env, "hub.bind_agent_to_seat");
        expect(bound.code).toBe(0);
        const boundParsed = parseJson(bound.stdout) as {
          registration: { id: string; status: string };
        };
        expect(boundParsed.registration.status).toBe("active");

        const revoked = await runApproved([
          "revoke-binding",
          "--json",
          "--resourceId",
          boundParsed.registration.id
        ], env, "hub.revoke_agent_registration");
        expect(revoked.code).toBe(0);
        const revokedParsed = parseJson(revoked.stdout) as {
          registration: { status: string };
        };
        expect(revokedParsed.registration.status).toBe("revoked");
      });
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("blocks duplicate active registrations across persisted CLI processes", async () => {
      await withStore("serai-cli-crew-dup-", async (env) => {
        const args = [
          "bind-agent",
          "--json",
          "--actor",
          "agent_hermes",
          "--resourceId",
          "seat_avenox"
        ];
        const first = await runApproved(args, env, "hub.bind_agent_to_seat");
        expect(first.code).toBe(0);

        // Refused by core's rule before the governed call: no second approval request is opened.
        const second = await runHub(args, env);
        expect(second.code).not.toBe(0);
        expect(`${second.stderr}\n${second.stdout}`).toMatch(/Active agent registration already exists/);
        expect(`${second.stdout}`).not.toMatch(/needs_approval/);
      });
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
});
