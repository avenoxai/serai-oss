import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore, invokeToolThroughHub } from "@serai/core";
import { handleCrewCommand } from "../src/handlers/crew.js";
import { handleTriggersCommand } from "../src/handlers/triggers.js";
import { approveGeneratedApproval, MULTI_COMMAND_TEST_TIMEOUT_MS, runHub } from "./cli-subprocess-helpers.js";

// `hub seat-profile`, `hub create-crew` and `hub add-crew-member` were the last crew verbs that
// wrote through the store directly: no policy decision, no approval, no governed receipt. Each is
// now ONE governed tool call, like `seat-profile-event`, `bind-agent` and `revoke-binding`. Under
// the default posture the first run asks for approval and writes nothing; the approved re-run
// writes exactly one row and leaves a router receipt naming the tool and the actor. A call core
// would refuse is refused BEFORE the governed call, so it opens no approval request.
//
// `hub trigger-register` already was governed; its pre-check now carries the project, so the
// project rule refuses before an approval opens too.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const SIBLING_PROJECT = "proj_avenoxos";
const OWNER_ACTOR = "agent_hermes"; // held by the workspace owner, bound to PROJECT
const OWNER_USER = "user_avenox";
const VIEWER_ACTOR = "agent_readonly"; // held by a viewer-seat member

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
      store, workspaceId: WS, projectId: PROJECT, actorId, surface: "cli", toolName, toolInput, approvalId: state.approvalId
    });
  };
  const run = (command: string, flags: Record<string, unknown>, withExecutor = true) =>
    handleCrewCommand({
      command, flags, runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId,
      ...(withExecutor ? { invokeGovernedCliTool } : {})
    } as Parameters<typeof handleCrewCommand>[0]);
  const approve = (approvalId: string) => {
    store.decideApproval({
      workspaceId: WS, projectId: PROJECT, actorId, approvalId, decision: "approved",
      decidedBy: OWNER_USER, reason: "test approval", ownerOverride: true
    });
    state.approvalId = approvalId;
  };
  /** Request, approve, re-run: the only path that writes. */
  const runApproved = async (command: string, flags: Record<string, unknown>) => {
    const requested = await run(command, flags) as Envelope;
    expect(requested.decision).toBe("needs_approval");
    approve(requested.approval!.id);
    const executed = await run(command, flags) as Envelope;
    state.approvalId = undefined;
    return { requested, executed };
  };
  return { store, calls, run, approve, runApproved };
}

/** The rows these verbs own, as comparable values. */
function rows(store: InMemoryHubStore) {
  const dataset = store.snapshot();
  return {
    profiles: dataset.seatProfiles.length,
    crews: dataset.resourceCrews.length,
    crewMembers: dataset.resourceCrewMembers.length,
    approvals: dataset.approvals.length,
    receipts: dataset.receipts.length
  };
}

/** A crew that exists in the store, written by core directly so `add-crew-member` has a target. */
function seedCrew(store: InMemoryHubStore): string {
  return store.createResourceCrew({ workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, name: "Seeded crew" }).crew.id;
}

const VERBS = [
  {
    command: "seat-profile",
    toolName: "hub.create_seat_profile",
    domainReceipt: "hub_create_seat_profile",
    flags: () => ({ memberId: "member_ayse", name: "Governed seat" }),
    toolInput: () => ({
      memberId: "member_ayse", preferredName: "Governed seat", metadata: { generatedBy: "serai-cli" },
      status: "draft", visibility: "project", injectionMode: "session-start"
    }),
    missing: /seat-profile requires --memberId\./,
    viewer: /Creating seat profiles requires a write-capable agent identity/
  },
  {
    command: "create-crew",
    toolName: "hub.create_resource_crew",
    domainReceipt: "hub_create_resource_crew",
    flags: () => ({ name: "Governed crew" }),
    toolInput: () => ({ name: "Governed crew" }),
    missing: /create-crew requires --name\./,
    viewer: /Creating a resource crew requires a write-capable agent identity/
  },
  {
    command: "add-crew-member",
    toolName: "hub.add_resource_crew_member",
    domainReceipt: "hub_add_resource_crew_member",
    flags: (crewId: string) => ({ crewId, ownerId: OWNER_USER }),
    toolInput: (crewId: string) => ({ crewId, ownerId: OWNER_USER }),
    missing: /add-crew-member requires --crewId and --ownerId\./,
    viewer: /Adding a resource crew member requires a write-capable agent identity/
  }
] as const;

describe("seat-profile, create-crew and add-crew-member through the governed tools (handler, real router)", () => {
  it.each(VERBS)("$command asks for approval first and writes nothing", async ({ command, toolName, flags, toolInput }) => {
    const { store, calls, run } = harness();
    const crewId = seedCrew(store);
    const before = rows(store);

    const requested = await run(command, flags(crewId)) as Envelope;

    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval).toMatchObject({ toolName, actorId: OWNER_ACTOR, status: "pending" });
    // Exactly one governed call, carrying only what the caller said (absent optionals omitted).
    expect(calls).toEqual([{ toolName, toolInput: toolInput(crewId) }]);
    const after = rows(store);
    expect(after.profiles).toBe(before.profiles);
    expect(after.crews).toBe(before.crews);
    expect(after.crewMembers).toBe(before.crewMembers);
    expect(after.approvals).toBe(before.approvals + 1);
  });

  it.each(VERBS)("$command runs once after approval and leaves a governed receipt", async ({ command, toolName, domainReceipt, flags }) => {
    const { store, runApproved } = harness();
    const crewId = seedCrew(store);
    const before = rows(store);
    const domainBefore = store.snapshot().receipts.filter((receipt) => receipt.toolName === domainReceipt).length;

    const { requested, executed } = await runApproved(command, flags(crewId));

    expect(executed.decision).toBe("executed");
    expect(executed.receipt).toMatchObject({
      toolName: "hub_invoke_tool",
      actorId: OWNER_ACTOR,
      status: "executed",
      approvalId: requested.approval!.id,
      metadata: { targetToolName: toolName }
    });
    const dataset = store.snapshot();
    const after = rows(store);
    // The pre-check's own receipt is dropped: the store call writes exactly one domain receipt.
    expect(dataset.receipts.filter((receipt) => receipt.toolName === domainReceipt)).toHaveLength(domainBefore + 1);
    if (command === "seat-profile") {
      const profile = (executed.output as { profile: Record<string, unknown> }).profile;
      expect(profile).toMatchObject({
        preferredName: "Governed seat", memberId: "member_ayse", ownerId: "user_ayse", status: "draft",
        visibility: "project", injectionMode: "session-start", briefing: "", languages: [],
        metadata: { generatedBy: "serai-cli" }
      });
      expect(after).toMatchObject({ profiles: before.profiles + 1, crews: before.crews, crewMembers: before.crewMembers });
      expect(dataset.seatProfiles.filter((item) => item.preferredName === "Governed seat")).toHaveLength(1);
    } else if (command === "create-crew") {
      const crew = (executed.output as { crew: Record<string, unknown> }).crew;
      expect(crew).toMatchObject({ name: "Governed crew", slug: "governed-crew", scope: "project", projectId: PROJECT, createdBy: OWNER_USER });
      expect(after).toMatchObject({ profiles: before.profiles, crews: before.crews + 1, crewMembers: before.crewMembers });
      expect(dataset.resourceCrews.filter((item) => item.name === "Governed crew")).toHaveLength(1);
    } else {
      const member = (executed.output as { member: Record<string, unknown> }).member;
      expect(member).toMatchObject({ crewId, ownerId: OWNER_USER, addedBy: OWNER_USER });
      expect(after).toMatchObject({ profiles: before.profiles, crews: before.crews, crewMembers: before.crewMembers + 1 });
    }
  });

  it("forwards every flag under the tool's own field names", async () => {
    const { store, calls, run } = harness();
    const crewId = seedCrew(store);

    await run("seat-profile", {
      memberId: "member_ayse", name: "Full seat", legalName: "Full Legal", handle: "full", pronouns: "they/them", role: "Lead",
      languages: "en, tr", timezone: "UTC", body: "briefing text", content: "ignored when --body is given", tone: "direct",
      expertise: "payments,risk", boundary: "no secrets", anchor: "docs/PRD.md", seatStatus: "active", visibility: "workspace",
      mode: "always", appliesToSurface: "cli,codex", sourceReceipt: "receipt_context"
    });
    await run("create-crew", { name: "Full crew", slug: "full-crew", content: "what the crew is for" });
    await run("add-crew-member", { crewId, ownerId: OWNER_USER, memberId: "member_owner", role: "editor" });

    expect(calls).toEqual([
      {
        toolName: "hub.create_seat_profile",
        toolInput: {
          memberId: "member_ayse", preferredName: "Full seat", metadata: { generatedBy: "serai-cli" }, legalName: "Full Legal",
          handle: "full", pronouns: "they/them", roleSummary: "Lead", languages: ["en", "tr"], timezone: "UTC",
          briefing: "briefing text", toneTags: ["direct"], expertiseTags: ["payments", "risk"], boundaries: ["no secrets"],
          anchors: ["docs/PRD.md"], status: "active", visibility: "workspace", injectionMode: "always",
          appliesToSurfaces: ["cli", "codex"], sourceReceiptIds: ["receipt_context"]
        }
      },
      { toolName: "hub.create_resource_crew", toolInput: { name: "Full crew", slug: "full-crew", description: "what the crew is for" } },
      { toolName: "hub.add_resource_crew_member", toolInput: { crewId, ownerId: OWNER_USER, memberId: "member_owner", role: "editor" } }
    ]);
  });

  it("keeps the seat-profile defaults: name 'Crew Member', --content as the briefing when --body is absent", async () => {
    const { calls, run } = harness();
    await run("seat-profile", { memberId: "member_ayse", content: "from content" });
    expect(calls[0]?.toolInput).toMatchObject({ preferredName: "Crew Member", briefing: "from content" });
  });

  it.each(VERBS)("$command refuses a viewer-seat actor before any governed call", async ({ command, flags, viewer }) => {
    const { store, calls, run } = harness(VIEWER_ACTOR);
    const crewId = seedCrew(store);
    const before = rows(store);

    await expect(async () => await run(command, flags(crewId))).rejects.toThrow(viewer);

    // Refused before the router: no approval request, no receipt, no row.
    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each(VERBS)("$command without its required flag keeps its error and makes no governed call", async ({ command, missing }) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    await expect(async () => await run(command, { subject: "no target" })).rejects.toThrow(missing);

    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each([
    ["seat-profile", { memberId: "member_that_does_not_exist" }, /Unknown workspace member: member_that_does_not_exist/],
    ["seat-profile", { memberId: "member_ayse", seatStatus: "not-a-status" }, /not-a-status/],
    ["seat-profile", { memberId: "member_ayse", appliesToSurface: "not-a-surface" }, /not-a-surface/],
    ["add-crew-member", { crewId: "crew_that_does_not_exist", ownerId: OWNER_USER }, /Unknown resource crew: crew_that_does_not_exist/],
    ["add-crew-member", { crewId: "crew_that_does_not_exist", ownerId: OWNER_USER, role: "not-a-role" }, /not-a-role/]
  ] as const)("%s refuses a call core would refuse without opening an approval (%#)", async (command, flags, message) => {
    const { store, calls, run } = harness();
    const before = rows(store);

    await expect(async () => await run(command, flags)).rejects.toThrow(message);

    expect(calls).toEqual([]);
    expect(rows(store)).toEqual(before);
  });

  it.each(VERBS)("$command never falls back to a direct store write when no governed executor is wired", async ({ command, flags }) => {
    const { store, run } = harness();
    const crewId = seedCrew(store);
    const before = rows(store);

    await expect(async () => await run(command, flags(crewId), false)).rejects.toThrow(new RegExp(`${command} requires the governed tool executor\\.`));

    expect(rows(store)).toEqual(before);
  });

  it("the early refusal leaves the snapshot it read untouched", async () => {
    const { store } = harness();
    const crewId = seedCrew(store);
    const before = JSON.stringify(store.snapshot());

    // An executor that never reaches the router: whatever changed, the pre-check changed it.
    const inert = async () => ({ decision: "needs_approval" });
    for (const [command, flags] of [
      ["seat-profile", { memberId: "member_ayse" }],
      ["create-crew", { name: "Inert crew" }],
      ["add-crew-member", { crewId, ownerId: OWNER_USER }]
    ] as const) {
      await handleCrewCommand({
        command, flags, runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, invokeGovernedCliTool: inert
      });
    }

    expect(JSON.stringify(store.snapshot())).toBe(before);
  });
});

describe("trigger-register applies the project rule before the governed call", () => {
  function triggerHarness(projectId: string | undefined) {
    const store = new InMemoryHubStore(createDemoDataset());
    const calls: string[] = [];
    const run = () => handleTriggersCommand({
      command: "trigger-register",
      flags: { sourceProvider: "github", sourceEvent: "push.project-rule", surface: "cli" },
      runtimeStore: store,
      workspaceId: WS,
      projectId,
      actorId: OWNER_ACTOR,
      invokeGovernedCliTool: async (toolName) => {
        calls.push(toolName);
        return { decision: "needs_approval" };
      }
    });
    return { store, calls, run };
  }

  it.each([
    ["a sibling project the actor is not bound to", SIBLING_PROJECT, /Registering triggers requires an agent identity that belongs to the target project\./],
    ["a project the workspace does not have", "proj_that_does_not_exist", /Registering triggers requires a project of the acting workspace\./]
  ])("refuses %s without reaching the router", async (_label, projectId, message) => {
    const { store, calls, run } = triggerHarness(projectId);
    const before = { approvals: store.snapshot().approvals.length, receipts: store.snapshot().receipts.length, triggers: store.snapshot().triggerRegistrations.length };

    await expect(run()).rejects.toThrow(message);

    expect(calls).toEqual([]);
    const dataset = store.snapshot();
    expect({ approvals: dataset.approvals.length, receipts: dataset.receipts.length, triggers: dataset.triggerRegistrations.length }).toEqual(before);
  });

  it.each([
    ["its own project", PROJECT],
    ["no project (workspace-wide)", undefined]
  ])("still makes the one governed call for %s", async (_label, projectId) => {
    const { calls, run } = triggerHarness(projectId);

    await expect(run()).resolves.toEqual({ decision: "needs_approval" });

    expect(calls).toEqual(["hub.register_trigger"]);
  });
});

/** Exactly one JSON document on stdout: a second document makes JSON.parse throw. */
function soleJson<T>(stdout: string): T {
  return JSON.parse(stdout.trim()) as T;
}

interface CliEnvelope {
  decision: string;
  approval?: { id: string; toolName: string; actorId: string };
  profile?: { id: string; preferredName: string; memberId: string; ownerId: string };
  crew?: { id: string; name: string; slug: string };
  member?: { id: string; crewId: string; ownerId: string };
  receipt?: Envelope["receipt"];
}

describe("seat-profile, create-crew and add-crew-member through the governed tools (real CLI)", () => {
  let dir = "";
  let env: Record<string, string> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-cli-crew-create-governed-"));
    env = { SERAI_STORE_PATH: join(dir, "store.jsonl") };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Request (exit 1, nothing written), approve, re-run with the approval (exit 0). */
  async function approved(args: string[], toolName: string): Promise<CliEnvelope> {
    const request = await runHub(args, env);
    expect(request.code).toBe(1);
    const requested = soleJson<CliEnvelope>(request.stdout);
    expect(requested.decision).toBe("needs_approval");
    expect(requested.approval).toMatchObject({ toolName, actorId: OWNER_ACTOR });
    expect(requested.profile ?? requested.crew ?? requested.member).toBeUndefined();

    await approveGeneratedApproval(requested.approval!.id, env);
    const run = await runHub([...args, "--approvalId", requested.approval!.id], env);

    expect(run.code).toBe(0);
    const executed = soleJson<CliEnvelope>(run.stdout);
    expect(executed.decision).toBe("executed");
    expect(executed.receipt).toMatchObject({
      toolName: "hub_invoke_tool",
      actorId: OWNER_ACTOR,
      status: "executed",
      approvalId: requested.approval!.id,
      metadata: { targetToolName: toolName }
    });
    return executed;
  }

  it("seat-profile exits 1 with an approval request, then 0 once the approved call created the profile", async () => {
    const args = ["seat-profile", "--json", "--actor", OWNER_ACTOR, "--memberId", "member_ayse", "--name", "Subprocess seat"];

    const executed = await approved(args, "hub.create_seat_profile");

    expect(executed.profile).toMatchObject({ preferredName: "Subprocess seat", memberId: "member_ayse", ownerId: "user_ayse" });
    const listed = await runHub(["seat-profiles", "--json", "--actor", OWNER_ACTOR], env);
    const profiles = soleJson<{ profiles: Array<{ id: string; preferredName: string }> }>(listed.stdout).profiles;
    expect(profiles.filter((item) => item.preferredName === "Subprocess seat").map((item) => item.id)).toEqual([executed.profile!.id]);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("create-crew then add-crew-member each wait for their own approval", async () => {
    const created = await approved(["create-crew", "--json", "--actor", OWNER_ACTOR, "--name", "Subprocess crew"], "hub.create_resource_crew");
    expect(created.crew).toMatchObject({ name: "Subprocess crew", slug: "subprocess-crew" });

    const added = await approved(
      ["add-crew-member", "--json", "--actor", OWNER_ACTOR, "--crewId", created.crew!.id, "--ownerId", OWNER_USER],
      "hub.add_resource_crew_member"
    );
    expect(added.member).toMatchObject({ crewId: created.crew!.id, ownerId: OWNER_USER });
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("add-crew-member against an unknown crew is refused with no approval left behind", async () => {
    const pending = async () => {
      const listed = await runHub(["approvals", "--json", "--actor", OWNER_ACTOR], env);
      expect(listed.code).toBe(0);
      const payload = JSON.parse(listed.stdout.trim()) as { approvals?: Array<{ id: string }> } | Array<{ id: string }>;
      return (Array.isArray(payload) ? payload : payload.approvals ?? []).map((item) => item.id).sort();
    };
    const before = await pending();

    const refused = await runHub(["add-crew-member", "--json", "--actor", OWNER_ACTOR, "--crewId", "crew_that_does_not_exist", "--ownerId", OWNER_USER], env);

    expect(refused.code).not.toBe(0);
    expect(`${refused.stderr}\n${refused.stdout}`).toMatch(/Unknown resource crew: crew_that_does_not_exist/);
    expect(await pending()).toEqual(before);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});
