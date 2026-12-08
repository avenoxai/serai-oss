import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { approveGeneratedApproval, MULTI_COMMAND_TEST_TIMEOUT_MS, parseJson, runHub } from "./cli-subprocess-helpers.js";

// `hub trigger-register`, `bind-agent` and `revoke-binding` used to store a caller-supplied user
// id verbatim (`--ownerId`, `--boundBy`). Identity now comes from the acting actor's workspace
// member; a flag naming anyone else is refused and nothing is written.
//
// `hub trigger-register` is one governed `hub.register_trigger` call: the first run asks for
// approval and exits 1 with nothing written, and the approved re-run writes the row plus a receipt
// naming the acting actor. A refused registration never reaches the router, so it opens no approval.

const OWNER_USER = "user_avenox";
const EDITOR_USER = "user_ayse";
const OWNER_ACTOR = "agent_hermes"; // held by the workspace owner
const VIEWER_ACTOR = "agent_readonly"; // held by a viewer-seat member

interface TriggerRow {
  id: string;
  name: string;
  ownerId: string;
  actorId?: string;
  safeConfig?: Record<string, unknown>;
  targetToolName?: string;
  metadata?: Record<string, unknown>;
}

interface GovernedRegistration {
  decision: string;
  registration?: TriggerRow;
  idempotent?: boolean;
  approval?: { id: string; toolName: string; actorId: string; status: string };
  /** The router's receipt: `toolName` is the governed entry point, `metadata.targetToolName` the tool that ran. */
  receipt?: { id: string; toolName: string; actorId: string; status: string; approvalId?: string; metadata?: { targetToolName?: string } };
}

/** Exactly one JSON document on stdout: a second document makes JSON.parse throw. */
function soleJson<T>(stdout: string): T {
  return JSON.parse(stdout.trim()) as T;
}

describe("hub CLI caller-asserted identity", () => {
  let dir = "";
  let env: Record<string, string> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-cli-owner-claims-"));
    env = { SERAI_STORE_PATH: join(dir, "store.jsonl") };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function listTriggers(): Promise<TriggerRow[]> {
    const listed = await runHub(["triggers", "--json", "--actor", OWNER_ACTOR, "--limit", "200"], env);
    expect(listed.code).toBe(0);
    return (parseJson(listed.stdout) as { triggers: TriggerRow[] }).triggers;
  }

  async function pendingApprovalIds(): Promise<string[]> {
    const listed = await runHub(["approvals", "--json", "--actor", OWNER_ACTOR], env);
    expect(listed.code).toBe(0);
    const payload = parseJson(listed.stdout) as { approvals?: Array<{ id: string }> } | Array<{ id: string }>;
    const rows = Array.isArray(payload) ? payload : payload.approvals ?? [];
    return rows.map((approval) => approval.id).sort();
  }

  /** Request, approve, re-run: the only path that writes a trigger through the CLI. */
  async function registerApproved(args: string[]): Promise<{ requested: GovernedRegistration; executed: GovernedRegistration; code: number | null }> {
    const request = await runHub(args, env);
    expect(request.code).toBe(1);
    const requested = soleJson<GovernedRegistration>(request.stdout);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval?.id).toEqual(expect.any(String));
    await approveGeneratedApproval(requested.approval!.id, env);
    const run = await runHub([...args, "--approvalId", requested.approval!.id], env);
    return { requested, executed: soleJson<GovernedRegistration>(run.stdout), code: run.code };
  }

  function registerArgs(actor: string, name: string, extra: string[] = []): string[] {
    return [
      "trigger-register", "--json", "--actor", actor, "--surface", "cli",
      "--sourceProvider", "github", "--sourceEvent", "pull_request.opened", "--name", name, ...extra
    ];
  }

  describe("trigger-register", () => {
    it("refuses an --ownerId naming another member and writes nothing", async () => {
      const approvalsBefore = await pendingApprovalIds();
      const result = await runHub(registerArgs(OWNER_ACTOR, "foreign-owner-probe", ["--ownerId", EDITOR_USER]), env);

      expect(result.code).not.toBe(0);
      expect(`${result.stderr}\n${result.stdout}`).toMatch(/does not accept a caller-supplied owner \(--ownerId \/ ownerId\)/);
      expect((await listTriggers()).some((trigger) => trigger.name === "foreign-owner-probe")).toBe(false);
      // Refused before the governed call: a foreign owner claim cannot even queue for approval.
      expect(await pendingApprovalIds()).toEqual(approvalsBefore);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it.each([
      ["without an owner flag", [] as string[]],
      ["claiming the workspace owner", ["--ownerId", OWNER_USER]]
    ])("refuses a viewer-seat actor %s and writes nothing", async (_label, extra) => {
      const approvalsBefore = await pendingApprovalIds();
      const result = await runHub(registerArgs(VIEWER_ACTOR, "viewer-probe", extra), env);

      expect(result.code).not.toBe(0);
      expect(`${result.stderr}\n${result.stdout}`).toMatch(/Registering triggers requires a write-capable agent identity/);
      expect((await listTriggers()).some((trigger) => trigger.name === "viewer-probe")).toBe(false);
      expect(await pendingApprovalIds()).toEqual(approvalsBefore);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("refuses an actor that is not bound to a workspace member", async () => {
      const result = await runHub(registerArgs("agent_ghost_fixture", "ghost-probe"), env);

      expect(result.code).not.toBe(0);
      expect((await listTriggers()).some((trigger) => trigger.name === "ghost-probe")).toBe(false);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it.each([
      ["no owner flag", [] as string[]],
      ["an --ownerId equal to the actor's own member", ["--ownerId", OWNER_USER]]
    ])("asks for approval first, then stores the acting actor's member as owner with %s", async (_label, extra) => {
      const args = registerArgs(OWNER_ACTOR, "self-owner-probe", extra);
      const { requested, executed, code } = await registerApproved(args);

      // The approval request named the governed tool and the acting actor, and wrote no trigger.
      expect(requested.registration).toBeUndefined();
      expect(requested.approval).toMatchObject({ toolName: "hub.register_trigger", actorId: OWNER_ACTOR });

      expect(code).toBe(0);
      expect(executed.decision).toBe("executed");
      expect(executed.registration?.ownerId).toBe(OWNER_USER);
      expect(executed.registration?.actorId).toBe(OWNER_ACTOR);
      expect(executed.idempotent).toBe(false);
      // The governed receipt: the tool that ran and who ran it.
      expect(executed.receipt).toMatchObject({
        toolName: "hub_invoke_tool",
        actorId: OWNER_ACTOR,
        status: "executed",
        approvalId: requested.approval!.id,
        metadata: { targetToolName: "hub.register_trigger" }
      });
      const stored = (await listTriggers()).find((trigger) => trigger.name === "self-owner-probe");
      expect(stored?.ownerId).toBe(OWNER_USER);
      expect(stored?.id).toBe(executed.registration?.id);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("writes nothing while the approval is pending, even when re-run with the pending approval id", async () => {
      const args = registerArgs(OWNER_ACTOR, "pending-probe");
      const request = await runHub(args, env);

      expect(request.code).toBe(1);
      const requested = soleJson<GovernedRegistration>(request.stdout);
      expect(requested.decision).toBe("needs_approval");
      expect((await listTriggers()).some((trigger) => trigger.name === "pending-probe")).toBe(false);

      // Re-running with the still-pending approval id does not run the tool either.
      const early = await runHub([...args, "--approvalId", requested.approval!.id], env);
      expect(early.code).toBe(1);
      expect(soleJson<GovernedRegistration>(early.stdout).decision).not.toBe("executed");
      expect((await listTriggers()).some((trigger) => trigger.name === "pending-probe")).toBe(false);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("keeps the CLI defaults and flag aliases on the governed path", async () => {
      const args = [
        "trigger-register", "--json", "--actor", OWNER_ACTOR, "--surface", "cli",
        "--sourceProvider", "github", "--sourceEvent", "issues.opened",
        "--tool", "hub.record_memory", "--input", JSON.stringify({ branch: "main" })
      ];
      const { executed, code } = await registerApproved(args);

      expect(code).toBe(0);
      expect(executed.registration).toMatchObject({
        name: "github:issues.opened",
        targetToolName: "hub.record_memory",
        safeConfig: { branch: "main" },
        ownerId: OWNER_USER
      });
      expect(executed.registration?.metadata).toMatchObject({ source: "serai-cli" });
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("returns the existing row for an identical approved re-register", async () => {
      const args = registerArgs(OWNER_ACTOR, "idempotent-probe");
      const first = await registerApproved(args);
      expect(first.code).toBe(0);
      const firstApprovalId = first.requested.approval!.id;

      // The first approval is spent: presenting it again runs nothing and asks for a fresh one.
      const spent = await runHub([...args, "--approvalId", firstApprovalId], env);
      expect(spent.code).toBe(1);
      const again = soleJson<GovernedRegistration>(spent.stdout);
      expect(again.decision).toBe("needs_approval");
      expect(again.registration).toBeUndefined();
      expect(again.approval!.id).not.toBe(firstApprovalId);

      await approveGeneratedApproval(again.approval!.id, env);
      const second = await runHub([...args, "--approvalId", again.approval!.id], env);

      expect(second.code).toBe(0);
      const replayed = soleJson<GovernedRegistration>(second.stdout);
      expect(replayed.decision).toBe("executed");
      expect(replayed.idempotent).toBe(true);
      expect(replayed.registration?.id).toBe(first.executed.registration?.id);
      expect((await listTriggers()).filter((trigger) => trigger.name === "idempotent-probe")).toHaveLength(1);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  });

  // `hub invocation-resume` used to exit 0 whatever happened. It now follows the invoke-tool rule:
  // 0 only when the resumed call ran. `hub invocation-status` is a read and stays 0.
  describe("invocation-resume / invocation-status exit status", () => {
    const handleArgs = (verb: string, handle: string) => [verb, "--json", "--actor", OWNER_ACTOR, "--surface", "cli", "--handle", handle];

    async function requestRegistration(name: string): Promise<{ approvalId: string; handle: string }> {
      const request = await runHub(registerArgs(OWNER_ACTOR, name), env);
      expect(request.code).toBe(1);
      const requested = soleJson<GovernedRegistration & { resumeHandle?: string }>(request.stdout);
      expect(requested.resumeHandle).toEqual(expect.any(String));
      return { approvalId: requested.approval!.id, handle: requested.resumeHandle! };
    }

    it("exits 1 while pending, 0 for the approved resume that runs, and 1 for a repeat that cannot run again", async () => {
      const { approvalId, handle } = await requestRegistration("resume-probe");

      const pending = await runHub(handleArgs("invocation-resume", handle), env);
      expect(pending.code).toBe(1);
      expect(soleJson<{ status: string }>(pending.stdout).status).toBe("resume_pending");
      const pendingStatus = await runHub(handleArgs("invocation-status", handle), env);
      expect(pendingStatus.code).toBe(0);
      expect(soleJson<{ status: string }>(pendingStatus.stdout).status).toBe("resume_pending");
      expect((await listTriggers()).some((trigger) => trigger.name === "resume-probe")).toBe(false);

      await approveGeneratedApproval(approvalId, env);
      const resumed = await runHub(handleArgs("invocation-resume", handle), env);
      expect(resumed.code).toBe(0);
      const executed = soleJson<{ status: string; decision: string; receipt: GovernedRegistration["receipt"] }>(resumed.stdout);
      expect(executed).toMatchObject({ status: "resumed", decision: "executed" });
      expect(executed.receipt).toMatchObject({ actorId: OWNER_ACTOR, status: "executed", metadata: { targetToolName: "hub.register_trigger" } });
      expect((await listTriggers()).filter((trigger) => trigger.name === "resume-probe")).toHaveLength(1);

      const repeat = await runHub(handleArgs("invocation-resume", handle), env);
      expect(repeat.code).toBe(1);
      expect(soleJson<{ status: string }>(repeat.stdout).status).toBe("resume_already_executed");
      const afterStatus = await runHub(handleArgs("invocation-status", handle), env);
      expect(afterStatus.code).toBe(0);
      expect((await listTriggers()).filter((trigger) => trigger.name === "resume-probe")).toHaveLength(1);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("exits 1 for a denied resume and for an unknown handle, while the status reads exit 0", async () => {
      const { approvalId, handle } = await requestRegistration("denied-probe");
      const denied = await runHub([
        "approval", "decide", "--json", "--approval", approvalId, "--decision", "deny", "--reason", "test denial", "--ownerOverride"
      ], env);
      expect(denied.code).toBe(0);

      const resumed = await runHub(handleArgs("invocation-resume", handle), env);
      expect(resumed.code).toBe(1);
      expect(soleJson<{ status: string }>(resumed.stdout).status).toBe("resume_denied");
      const status = await runHub(handleArgs("invocation-status", handle), env);
      expect(status.code).toBe(0);
      expect(soleJson<{ status: string }>(status.stdout).status).toBe("resume_denied");
      expect((await listTriggers()).some((trigger) => trigger.name === "denied-probe")).toBe(false);

      const unknown = await runHub(handleArgs("invocation-resume", "approval_that_does_not_exist"), env);
      expect(unknown.code).toBe(1);
      expect(soleJson<{ status: string }>(unknown.stdout).status).toBe("resume_unknown");
      const unknownStatus = await runHub(handleArgs("invocation-status", "approval_that_does_not_exist"), env);
      expect(unknownStatus.code).toBe(0);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  });

  // `bind-agent` / `revoke-binding` are one governed call each (`hub.bind_agent_to_seat`,
  // `hub.revoke_agent_registration`): request, approve, re-run. A foreign authorizer claim is
  // refused by core's rule before the governed call, so it never opens an approval request.
  describe("bind-agent / revoke-binding", () => {
    const bindArgs = (extra: string[] = []) => [
      "bind-agent", "--json", "--actor", OWNER_ACTOR, "--resourceId", "seat_avenox", "--session", "session_owner_claims", ...extra
    ];

    async function runApproved(args: string[], toolName: string) {
      const request = await runHub(args, env);
      expect(request.code).toBe(1);
      const requested = soleJson<GovernedRegistration>(request.stdout);
      expect(requested.decision).toBe("needs_approval");
      expect(requested.registration).toBeUndefined();
      expect(requested.approval).toMatchObject({ toolName, actorId: OWNER_ACTOR });
      await approveGeneratedApproval(requested.approval!.id, env);
      return await runHub([...args, "--approvalId", requested.approval!.id], env);
    }

    it("refuses a --boundBy naming another member and binds nothing", async () => {
      const approvalsBefore = await pendingApprovalIds();
      const refused = await runHub(bindArgs(["--boundBy", EDITOR_USER]), env);

      expect(refused.code).not.toBe(0);
      expect(`${refused.stderr}\n${refused.stdout}`).toMatch(/does not accept a caller-supplied authorizer \(--boundBy \/ boundBy\)/);
      // Refused before the governed call: a foreign authorizer claim cannot even queue for approval.
      expect(await pendingApprovalIds()).toEqual(approvalsBefore);

      // Nothing was persisted: the same actor and session can still be bound afterwards.
      const bound = await runApproved(bindArgs(), "hub.bind_agent_to_seat");
      expect(bound.code).toBe(0);
      const registration = (parseJson(bound.stdout) as { registration: { boundBy: string; status: string } }).registration;
      expect(registration.status).toBe("active");
      expect(registration.boundBy).toBe(OWNER_USER);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);

    it("refuses a revoke naming another member, then revokes as the actor's own member", async () => {
      const bound = await runApproved(bindArgs(["--boundBy", OWNER_USER]), "hub.bind_agent_to_seat");
      expect(bound.code).toBe(0);
      const registrationId = (parseJson(bound.stdout) as { registration: { id: string } }).registration.id;
      const revokeArgs = ["revoke-binding", "--json", "--actor", OWNER_ACTOR, "--resourceId", registrationId];

      const approvalsBefore = await pendingApprovalIds();
      const refused = await runHub([...revokeArgs, "--boundBy", EDITOR_USER], env);
      expect(refused.code).not.toBe(0);
      expect(`${refused.stderr}\n${refused.stdout}`).toMatch(/does not accept a caller-supplied authorizer \(--boundBy \/ revokedBy\)/);
      expect(await pendingApprovalIds()).toEqual(approvalsBefore);

      const revoked = await runApproved(revokeArgs, "hub.revoke_agent_registration");
      expect(revoked.code).toBe(0);
      const registration = (parseJson(revoked.stdout) as { registration: { status: string; revokedBy: string } }).registration;
      expect(registration.status).toBe("revoked");
      expect(registration.revokedBy).toBe(OWNER_USER);
    }, MULTI_COMMAND_TEST_TIMEOUT_MS);
  });
});
