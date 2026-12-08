import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createDemoDataset,
  InMemoryHubStore,
  invokeToolThroughHub,
  listSeatProfilesForScope
} from "@serai/core";
import { handleCrewCommand } from "../src/handlers/crew.js";
import { approveGeneratedApproval, MULTI_COMMAND_TEST_TIMEOUT_MS, parseJson, runHub } from "./cli-subprocess-helpers.js";

// `hub seat-profile-event`, `hub bind-agent` and `hub revoke-binding` used to write through the
// store directly: no policy decision, no approval, no governed receipt. Each is now ONE governed
// tool call. Under the default posture the first run asks for approval and writes nothing; the
// approved re-run writes exactly one row and leaves a router receipt naming the tool and the actor.
// A call core would refuse (viewer seat, foreign authorizer, out-of-scope profile, missing id) is
// refused BEFORE the governed call, so it opens no approval request.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_ACTOR = "agent_hermes"; // held by the workspace owner
const OWNER_USER = "user_avenox";
const EDITOR_USER = "user_ayse";
const VIEWER_ACTOR = "agent_readonly"; // held by a viewer-seat member
const FIXTURE_REGISTRATION = "reg_claude_for_ayse";

interface Envelope {
  decision: string;
  approval?: { id: string; toolName: string; actorId: string; status: string };
  output?: Record<string, unknown>;
  receipt?: { id: string; toolName: string; actorId: string; status: string; approvalId?: string; metadata?: { targetToolName?: string } };
}

/** A real store and the real router; only the approval id is steered by the test. */
function harness(actorId = OWNER_ACTOR) {
  const store = new InMemoryHubStore(createDemoDataset());
  const calls: Array<{ toolName: string; toolInput: Record<string, unknown> }> = [];
  const state: { approvalId?: string } = {};
  const invokeGovernedCliTool = async (toolName: string, toolInput: Record<string, unknown>) => {
    calls.push({ toolName, toolInput });
    return await invokeToolThroughHub({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId,
      surface: "cli",
      toolName,
      toolInput,
      approvalId: state.approvalId
    });
  };
  const run = (command: string, flags: Record<string, unknown>, withExecutor = true) =>
    handleCrewCommand({
      command,
      flags,
      runtimeStore: store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId,
      ...(withExecutor ? { invokeGovernedCliTool } : {})
    } as Parameters<typeof handleCrewCommand>[0]);
  const approve = (approvalId: string) => {
    store.decideApproval({
      workspaceId: WS,
      projectId: PROJECT,
      actorId,
      approvalId,
      decision: "approved",
      decidedBy: OWNER_USER,
      reason: "test approval",
      ownerOverride: true
    });
    state.approvalId = approvalId;
  };
  return { store, calls, run, approve };
}

/** The rows each verb owns, as comparable values. */
function rows(store: InMemoryHubStore) {
  const dataset = store.snapshot();
  return {
    events: dataset.seatProfileEvents.length,
    registrations: dataset.agentRegistrations.map((item) => `${item.id}:${item.status}`).sort(),
    approvals: dataset.approvals.length,
    receipts: dataset.receipts.length
  };
}

const VERBS = [
  {
    command: "seat-profile-event",
    toolName: "hub.record_seat_profile_event",
    domainReceipt: "hub_record_seat_profile_event",
    flags: { resourceId: "seat_avenox", subject: "governed note" },
    toolInput: { profileId: "seat_avenox", eventType: "human-note", summary: "governed note" },
    missing: /seat-profile-event requires --resourceId \(seat profile id\)\./,
    viewer: /Recording seat profile events requires a write-capable agent identity/
  },
  {
    command: "bind-agent",
    toolName: "hub.bind_agent_to_seat",
    domainReceipt: "hub_bind_agent_to_seat",
    flags: { resourceId: "seat_avenox" },
    toolInput: { seatProfileId: "seat_avenox", metadata: { generatedBy: "serai-cli" } },
    missing: /bind-agent requires --resourceId \(seat profile id\)\./,
    viewer: /Binding agents to seats requires a write-capable agent identity/
  },
  {
    command: "revoke-binding",
    toolName: "hub.revoke_agent_registration",
    domainReceipt: "hub_revoke_agent_registration",
    flags: { resourceId: FIXTURE_REGISTRATION },
    toolInput: { registrationId: FIXTURE_REGISTRATION },
    missing: /revoke-binding requires --resourceId \(registration id\)\./,
    viewer: /Revoking agent registrations requires a write-capable agent identity/
  }
] as const;

describe("crew verbs through the governed tools (handler, real router)", () => {
  it.each(VERBS)("$command asks for approval first and writes nothing", async ({ command, toolName, flags, toolInput }) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    const requested = await run(command, flags) as Envelope;

    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval).toMatchObject({ toolName, actorId: OWNER_ACTOR, status: "pending" });
    // Exactly one governed call, carrying only what the caller said (absent optionals omitted).
    expect(calls).toEqual([{ toolName, toolInput }]);
    const after = rows(store);
    expect(after.events).toBe(before.events);
    expect(after.registrations).toEqual(before.registrations);
    expect(after.approvals).toBe(before.approvals + 1);
  });

  it.each(VERBS)("$command runs once after approval and leaves a governed receipt", async ({ command, toolName, domainReceipt, flags }) => {
    const { store, run, approve } = harness();
    const before = rows(store);
    const requested = await run(command, flags) as Envelope;
    approve(requested.approval!.id);

    const executed = await run(command, flags) as Envelope;

    expect(executed.decision).toBe("executed");
    expect(executed.receipt).toMatchObject({
      toolName: "hub_invoke_tool",
      actorId: OWNER_ACTOR,
      status: "executed",
      approvalId: requested.approval!.id,
      metadata: { targetToolName: toolName }
    });
    const dataset = store.snapshot();
    // The domain receipt the store call always wrote is still written, by the same actor.
    expect(dataset.receipts.filter((receipt) => receipt.toolName === domainReceipt && receipt.actorId === OWNER_ACTOR).length).toBeGreaterThan(0);
    if (command === "seat-profile-event") {
      expect(dataset.seatProfileEvents).toHaveLength(before.events + 1);
      const event = (executed.output as { event: { profileId: string; summary: string; eventType: string; actorId: string } }).event;
      expect(event).toMatchObject({ profileId: "seat_avenox", summary: "governed note", eventType: "human-note", actorId: OWNER_ACTOR });
      expect(dataset.seatProfileEvents.filter((item) => item.summary === "governed note")).toHaveLength(1);
    } else if (command === "bind-agent") {
      const registration = (executed.output as { registration: { id: string; boundBy: string; status: string; metadata?: unknown } }).registration;
      expect(registration).toMatchObject({ status: "active", boundBy: OWNER_USER, metadata: { generatedBy: "serai-cli" } });
      expect(dataset.agentRegistrations).toHaveLength(before.registrations.length + 1);
      expect(dataset.agentRegistrations.filter((item) => item.actorId === OWNER_ACTOR && item.status === "active")).toHaveLength(1);
    } else {
      const registration = (executed.output as { registration: { id: string; revokedBy: string; status: string } }).registration;
      expect(registration).toMatchObject({ id: FIXTURE_REGISTRATION, status: "revoked", revokedBy: OWNER_USER });
      expect(dataset.agentRegistrations).toHaveLength(before.registrations.length);
      expect(dataset.agentRegistrations.find((item) => item.id === FIXTURE_REGISTRATION)?.status).toBe("revoked");
    }
  });

  it("forwards every flag under the tool's own field names", async () => {
    const { calls, run } = harness();

    await run("seat-profile-event", {
      resourceId: "seat_avenox", eventType: "agent-reflection", subject: "s", content: "body text", sourceReceipt: "receipt_context, receipt_other"
    });
    await run("bind-agent", {
      resourceId: "seat_avenox", boundBy: OWNER_USER, session: "session_crew_governed", expiresAt: "2099-01-01T00:00:00.000Z"
    });
    await run("revoke-binding", { resourceId: FIXTURE_REGISTRATION, boundBy: OWNER_USER, subject: "rotation" });

    expect(calls).toEqual([
      {
        toolName: "hub.record_seat_profile_event",
        toolInput: {
          profileId: "seat_avenox", eventType: "agent-reflection", summary: "s", body: "body text",
          sourceReceiptIds: ["receipt_context", "receipt_other"]
        }
      },
      {
        toolName: "hub.bind_agent_to_seat",
        toolInput: {
          seatProfileId: "seat_avenox", metadata: { generatedBy: "serai-cli" }, boundBy: OWNER_USER,
          sessionId: "session_crew_governed", expiresAt: "2099-01-01T00:00:00.000Z"
        }
      },
      {
        toolName: "hub.revoke_agent_registration",
        toolInput: { registrationId: FIXTURE_REGISTRATION, revokedBy: OWNER_USER, reason: "rotation" }
      }
    ]);
  });

  it.each([
    ["an empty value", ""],
    ["a bare flag", true],
    ["a value Date.parse accepts", "Dec 2099"],
    ["a date with no time", "2099-01-01"]
  ] as const)("bind-agent refuses --expiresAt given as %s before the governed call", async (_label, expiresAt) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    await expect(async () => await run("bind-agent", { resourceId: "seat_avenox", expiresAt }))
      .rejects.toThrow(/^Agent registration expiresAt must be an ISO-8601 timestamp with a zone; got /);

    // No governed call, so no approval request and no registration without an expiry.
    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it("keeps the default summary when --subject is absent", async () => {
    const { calls, run } = harness();
    await run("seat-profile-event", { resourceId: "seat_avenox" });
    expect(calls[0]?.toolInput).toEqual({
      profileId: "seat_avenox", eventType: "human-note", summary: "Agent recorded a seat profile event."
    });
  });

  it.each([
    ["bind-agent", { resourceId: "seat_avenox", boundBy: EDITOR_USER }, /does not accept a caller-supplied authorizer \(--boundBy \/ boundBy\)/],
    ["revoke-binding", { resourceId: FIXTURE_REGISTRATION, boundBy: EDITOR_USER }, /does not accept a caller-supplied authorizer \(--boundBy \/ revokedBy\)/]
  ] as const)("%s refuses a --boundBy naming another member before any governed call", async (command, flags, message) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    await expect(async () => await run(command, flags)).rejects.toThrow(message);

    // Refused before the router: no approval request, no receipt, no row.
    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each(VERBS)("$command refuses a viewer-seat actor before any governed call", async ({ command, flags, viewer }) => {
    const { store, calls, run } = harness(VIEWER_ACTOR);
    const before = rows(store);

    await expect(async () => await run(command, flags)).rejects.toThrow(viewer);

    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each(VERBS)("$command without --resourceId keeps its error and makes no governed call", async ({ command, missing }) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    await expect(async () => await run(command, { subject: "no target" })).rejects.toThrow(missing);

    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each([
    ["bind-agent", { resourceId: "seat_that_does_not_exist" }, /Unknown seat profile: seat_that_does_not_exist/],
    ["revoke-binding", { resourceId: "reg_that_does_not_exist" }, /Unknown agent registration: reg_that_does_not_exist/],
    ["seat-profile-event", { resourceId: "seat_avenox", eventType: "not-an-event-type" }, /not-an-event-type/]
  ] as const)("%s refuses a call core would refuse without opening an approval", async (command, flags, message) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    await expect(async () => await run(command, flags)).rejects.toThrow(message);

    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each(VERBS)("$command never falls back to a direct store write when no governed executor is wired", async ({ command, flags }) => {
    const { store, run } = harness();
    const before = rows(store);

    await expect(async () => await run(command, flags, false)).rejects.toThrow(new RegExp(`${command} requires the governed tool executor\\.`));

    expect(rows(store)).toEqual(before);
  });

  it("leaves the read verbs byte-identical and off the governed path", async () => {
    const { store, calls, run } = harness();
    const before = rows(store);
    const crewFlags = { surface: "cli", lifecycle: "session-start", limit: 10 };

    const profiles = await run("seat-profiles", {});
    const crewWith = await run("crew", crewFlags);
    const crewWithout = await run("crew", crewFlags, false);

    expect(JSON.stringify(profiles)).toBe(JSON.stringify({ profiles: listSeatProfilesForScope(store.snapshot(), WS, PROJECT) }));
    expect(JSON.stringify(crewWith)).toBe(JSON.stringify(crewWithout));
    expect(Object.keys(crewWith as object)).toEqual(["operator", "markdown", "profiles", "registrations", "stack"]);
    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each([0, -1, Number.NaN, 1.5])("crew rejects an invalid --limit (%s) before reading events", (limit) => {
    const { store, run } = harness();
    const profileId = store.snapshot().seatProfileEvents[0]!.profileId;
    expect(store.snapshot().seatProfileEvents.filter((event) => event.profileId === profileId)).toHaveLength(2);

    expect(() => run("crew", { surface: "cli", lifecycle: "session-start", limit }))
      .toThrow("crew --limit must be a finite positive integer.");
  });
});

/** Exactly one JSON document on stdout: a second document makes JSON.parse throw. */
function soleJson<T>(stdout: string): T {
  return JSON.parse(stdout.trim()) as T;
}

interface CliEnvelope {
  decision: string;
  status?: string;
  resumeHandle?: string;
  approval?: { id: string; toolName: string; actorId: string };
  event?: { profileId: string; summary: string };
  registration?: { id: string; status: string; actorId: string; boundBy?: string; revokedBy?: string };
  receipt?: Envelope["receipt"];
  output?: { registration?: CliEnvelope["registration"] };
}

describe("crew verbs through the governed tools (real CLI)", () => {
  let dir = "";
  let env: Record<string, string> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-cli-crew-governed-"));
    env = { SERAI_STORE_PATH: join(dir, "store.jsonl") };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function registrations(): Promise<Array<{ id: string; actorId: string; status: string }>> {
    const listed = await runHub(["crew", "--json", "--actor", OWNER_ACTOR], env);
    expect(listed.code).toBe(0);
    return (parseJson(listed.stdout) as { registrations: Array<{ id: string; actorId: string; status: string }> }).registrations;
  }

  it("seat-profile-event exits 1 with an approval request, then 0 once the approved call ran", async () => {
    const args = ["seat-profile-event", "--json", "--actor", OWNER_ACTOR, "--resourceId", "seat_avenox", "--subject", "subprocess note"];

    const request = await runHub(args, env);
    expect(request.code).toBe(1);
    const requested = soleJson<CliEnvelope>(request.stdout);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.event).toBeUndefined();
    expect(requested.approval).toMatchObject({ toolName: "hub.record_seat_profile_event", actorId: OWNER_ACTOR });

    await approveGeneratedApproval(requested.approval!.id, env);
    const run = await runHub([...args, "--approvalId", requested.approval!.id], env);

    expect(run.code).toBe(0);
    const executed = soleJson<CliEnvelope>(run.stdout);
    expect(executed.decision).toBe("executed");
    expect(executed.event).toMatchObject({ profileId: "seat_avenox", summary: "subprocess note" });
    expect(executed.receipt).toMatchObject({
      toolName: "hub_invoke_tool",
      actorId: OWNER_ACTOR,
      status: "executed",
      approvalId: requested.approval!.id,
      metadata: { targetToolName: "hub.record_seat_profile_event" }
    });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("bind-agent binds nothing until approved, then exactly one registration", async () => {
    const args = ["bind-agent", "--json", "--actor", OWNER_ACTOR, "--resourceId", "seat_avenox"];

    const request = await runHub(args, env);
    expect(request.code).toBe(1);
    const requested = soleJson<CliEnvelope>(request.stdout);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.registration).toBeUndefined();
    expect(requested.approval).toMatchObject({ toolName: "hub.bind_agent_to_seat", actorId: OWNER_ACTOR });
    expect((await registrations()).filter((item) => item.actorId === OWNER_ACTOR)).toEqual([]);

    await approveGeneratedApproval(requested.approval!.id, env);
    const run = await runHub([...args, "--approvalId", requested.approval!.id], env);

    expect(run.code).toBe(0);
    const executed = soleJson<CliEnvelope>(run.stdout);
    expect(executed.decision).toBe("executed");
    // Without --boundBy the authorizer is the acting actor's own workspace member.
    expect(executed.registration).toMatchObject({ status: "active", actorId: OWNER_ACTOR, boundBy: OWNER_USER });
    expect(executed.receipt).toMatchObject({
      toolName: "hub_invoke_tool",
      actorId: OWNER_ACTOR,
      status: "executed",
      approvalId: requested.approval!.id,
      metadata: { targetToolName: "hub.bind_agent_to_seat" }
    });
    const bound = (await registrations()).filter((item) => item.actorId === OWNER_ACTOR);
    expect(bound.map((item) => item.id)).toEqual([executed.registration!.id]);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("revoke-binding leaves the registration active until the approved resume runs", async () => {
    const args = ["revoke-binding", "--json", "--actor", OWNER_ACTOR, "--resourceId", FIXTURE_REGISTRATION, "--subject", "rotation"];

    const request = await runHub(args, env);
    expect(request.code).toBe(1);
    const requested = soleJson<CliEnvelope>(request.stdout);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval).toMatchObject({ toolName: "hub.revoke_agent_registration", actorId: OWNER_ACTOR });
    expect(requested.resumeHandle).toEqual(expect.any(String));
    expect((await registrations()).find((item) => item.id === FIXTURE_REGISTRATION)?.status).toBe("active");

    await approveGeneratedApproval(requested.approval!.id, env);
    const resumed = await runHub(["invocation-resume", "--json", "--actor", OWNER_ACTOR, "--handle", requested.resumeHandle!], env);

    expect(resumed.code).toBe(0);
    const executed = soleJson<CliEnvelope>(resumed.stdout);
    expect(executed).toMatchObject({ status: "resumed", decision: "executed" });
    expect(executed.receipt).toMatchObject({
      actorId: OWNER_ACTOR,
      status: "executed",
      metadata: { targetToolName: "hub.revoke_agent_registration" }
    });
    expect((await registrations()).find((item) => item.id === FIXTURE_REGISTRATION)?.status).toBe("revoked");
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
