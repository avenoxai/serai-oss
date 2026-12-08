import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { registerTriggerOnStore, resolveTriggerRegistrationOwner } from "../src/triggers.js";
import type { HubActor, HubDataset, SeatRole } from "../src/types.js";

// Identity on a durable write comes from the authenticated actor and its workspace seat, never
// from a caller-supplied field. These cases pin that for the two writes that used to store a
// caller-asserted user id verbatim: a trigger's owner and a seat binding's authorizer.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_USER = "user_avenox"; // workspace owner
const EDITOR_USER = "user_ayse"; // active editor member
const VIEWER_USER = "user_reader"; // active viewer member
const OWNER_ACTOR = "agent_hermes"; // owned by OWNER_USER
const VIEWER_ACTOR = "agent_readonly"; // owned by VIEWER_USER
const EDITOR_ACTOR = "agent_editor_fixture";
const UNBOUND_ACTOR = "agent_unbound_fixture";

function addActor(dataset: HubDataset, id: string, ownerId: string): void {
  const template = dataset.actors.find((actor) => actor.id === OWNER_ACTOR);
  if (!template) throw new Error("demo dataset lost its owner-held actor fixture");
  dataset.actors.push({ ...template, id, ownerId } as HubActor);
}

/** Fresh demo dataset plus an editor-held actor and an actor whose owner is not a member. */
function fixtureDataset(): HubDataset {
  const dataset = createDemoDataset();
  addActor(dataset, EDITOR_ACTOR, EDITOR_USER);
  addActor(dataset, UNBOUND_ACTOR, "user_not_a_member");
  return dataset;
}

function triggerInput(overrides: { actorId?: string; ownerId?: string; name?: string }) {
  return {
    workspaceId: WS,
    projectId: PROJECT,
    surface: "cli" as const,
    kind: "webhook" as const,
    managedBy: "code" as const,
    name: overrides.name ?? "owner-claim-probe",
    sourceProvider: "github",
    sourceEvent: "pull_request.opened",
    ...("actorId" in overrides ? { actorId: overrides.actorId } : {}),
    ...("ownerId" in overrides ? { ownerId: overrides.ownerId } : {})
  };
}

const FOREIGN_OWNER = /does not accept a caller-supplied owner \(--ownerId \/ ownerId\)/;
const UNBOUND = /Registering triggers requires an actor bound to a workspace member\./;
const NOT_WRITE_CAPABLE = /Registering triggers requires a write-capable agent identity\./;

describe("registerTriggerOnStore owner derivation", () => {
  it.each([
    ["an editor actor naming the workspace owner", EDITOR_ACTOR, OWNER_USER],
    ["an editor actor naming another member", EDITOR_ACTOR, VIEWER_USER],
    ["the owner's actor naming another member", OWNER_ACTOR, EDITOR_USER],
    ["an editor actor naming a user outside the workspace", EDITOR_ACTOR, "user_not_a_member"]
  ])("refuses %s as the trigger owner and writes nothing", (_label, actorId, ownerId) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = store.snapshot().triggerRegistrations.length;

    expect(() => store.registerTrigger(triggerInput({ actorId, ownerId }))).toThrow(FOREIGN_OWNER);

    expect(store.snapshot().triggerRegistrations).toHaveLength(before);
  });

  it("names the flag, not the user ids, when it refuses a foreign owner", () => {
    const store = new InMemoryHubStore(fixtureDataset());
    let message = "";
    try {
      store.registerTrigger(triggerInput({ actorId: EDITOR_ACTOR, ownerId: OWNER_USER }));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(FOREIGN_OWNER);
    expect(message).not.toContain(OWNER_USER);
    expect(message).not.toContain(EDITOR_USER);
  });

  it.each([
    ["a viewer-seat actor", VIEWER_ACTOR, undefined, NOT_WRITE_CAPABLE],
    ["a viewer-seat actor claiming the workspace owner", VIEWER_ACTOR, OWNER_USER, NOT_WRITE_CAPABLE],
    ["an actor whose owner is not a workspace member", UNBOUND_ACTOR, undefined, UNBOUND],
    ["an unknown actor id", "agent_ghost", OWNER_USER, UNBOUND],
    ["no actor at all", undefined, OWNER_USER, UNBOUND],
    ["a viewer member's user id used as the principal", VIEWER_USER, undefined, NOT_WRITE_CAPABLE]
  ])("refuses %s and writes nothing", (_label, actorId, ownerId, pattern) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = store.snapshot().triggerRegistrations.length;

    expect(() => store.registerTrigger(triggerInput({ actorId, ownerId }))).toThrow(pattern);

    expect(store.snapshot().triggerRegistrations).toHaveLength(before);
  });

  it.each(["invited", "disabled"] as const)("refuses an actor whose member seat is %s", (status) => {
    const dataset = fixtureDataset();
    const member = dataset.members.find((item) => item.workspaceId === WS && item.userId === EDITOR_USER);
    expect(member).toBeDefined();
    member!.status = status;
    const store = new InMemoryHubStore(dataset);

    expect(() => store.registerTrigger(triggerInput({ actorId: EDITOR_ACTOR }))).toThrow(UNBOUND);
    expect(store.snapshot().triggerRegistrations.some((item) => item.name === "owner-claim-probe")).toBe(false);
  });

  it.each([
    ["the owner's actor", OWNER_ACTOR, OWNER_USER],
    ["an editor's actor", EDITOR_ACTOR, EDITOR_USER]
  ])("stores the member behind %s as owner when no owner is supplied", (_label, actorId, expectedOwner) => {
    const store = new InMemoryHubStore(fixtureDataset());

    const result = store.registerTrigger(triggerInput({ actorId }));

    expect(result.idempotent).toBe(false);
    expect(result.registration.ownerId).toBe(expectedOwner);
    expect(result.registration.actorId).toBe(actorId);
    expect(store.snapshot().triggerRegistrations.find((item) => item.id === result.registration.id)?.ownerId).toBe(expectedOwner);
  });

  it("accepts a supplied owner that equals the acting actor's member", () => {
    const store = new InMemoryHubStore(fixtureDataset());

    const result = store.registerTrigger(triggerInput({ actorId: EDITOR_ACTOR, ownerId: EDITOR_USER }));

    expect(result.registration.ownerId).toBe(EDITOR_USER);
  });

  it.each<[SeatRole, boolean]>([
    ["owner", true],
    ["admin", true],
    ["editor", true],
    ["operator", false],
    ["viewer", false]
  ])("a %s seat can register a trigger: %s", (role, allowed) => {
    const dataset = fixtureDataset();
    const member = dataset.members.find((item) => item.workspaceId === WS && item.userId === EDITOR_USER);
    member!.role = role;
    const store = new InMemoryHubStore(dataset);
    const attempt = () => store.registerTrigger(triggerInput({ actorId: EDITOR_ACTOR }));
    if (allowed) {
      expect(attempt().registration.ownerId).toBe(EDITOR_USER);
    } else {
      expect(attempt).toThrow(NOT_WRITE_CAPABLE);
      expect(store.snapshot().triggerRegistrations.some((item) => item.name === "owner-claim-probe")).toBe(false);
    }
  });

  it("keeps idempotent re-registration returning the existing row", () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const input = triggerInput({ actorId: EDITOR_ACTOR, name: "idempotent-probe" });

    const first = registerTriggerOnStore(store, input);
    const second = registerTriggerOnStore(store, input);

    expect(first.idempotent).toBe(false);
    expect(second.idempotent).toBe(true);
    expect(second.registration.id).toBe(first.registration.id);
    expect(second.registration.ownerId).toBe(EDITOR_USER);
  });

  it("still refuses a foreign owner when the trigger already exists", () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const input = triggerInput({ actorId: EDITOR_ACTOR, name: "idempotent-probe" });
    registerTriggerOnStore(store, input);

    expect(() => registerTriggerOnStore(store, { ...input, ownerId: OWNER_USER })).toThrow(FOREIGN_OWNER);
  });

  it("resolves a write-capable member's own user id as the principal (web session path)", () => {
    const dataset = fixtureDataset();
    // The web wall attributes a seatless member's write to the verified user id itself.
    expect(dataset.actors.some((actor) => actor.id === EDITOR_USER)).toBe(false);

    expect(resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_USER })).toBe(EDITOR_USER);
    expect(resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: OWNER_USER, ownerId: OWNER_USER })).toBe(OWNER_USER);
    expect(() =>
      resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_USER, ownerId: OWNER_USER })
    ).toThrow(FOREIGN_OWNER);
  });

  it("does not resolve a member of a different workspace", () => {
    const dataset = fixtureDataset();
    for (const member of dataset.members) {
      if (member.userId === EDITOR_USER) member.workspaceId = "ws_elsewhere";
    }

    expect(() => resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_ACTOR })).toThrow(UNBOUND);
    expect(() => resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_USER })).toThrow(UNBOUND);
  });
});

const FOREIGN_BINDER = /Binding agents to seats does not accept a caller-supplied authorizer \(--boundBy \/ boundBy\)/;
const FOREIGN_REVOKER = /Revoking agent registrations does not accept a caller-supplied authorizer \(--boundBy \/ revokedBy\)/;

describe("bindAgentToSeat authorizer derivation", () => {
  function bindInput(store: InMemoryHubStore, overrides: { actorId: string; boundBy?: string }) {
    return {
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      seatProfileId: "seat_avenox",
      sessionId: "session_owner_claim_probe",
      ...overrides
    };
  }

  it.each([
    ["an editor actor naming the workspace owner", EDITOR_ACTOR, OWNER_USER],
    ["the owner's actor naming another member", OWNER_ACTOR, EDITOR_USER],
    ["an editor actor naming a user outside the workspace", EDITOR_ACTOR, "user_not_a_member"]
  ])("refuses %s as the authorizer and writes nothing", (_label, actorId, boundBy) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const registrations = store.snapshot().agentRegistrations.length;
    const receipts = store.snapshot().receipts.length;

    expect(() => store.bindAgentToSeat(bindInput(store, { actorId, boundBy }))).toThrow(FOREIGN_BINDER);

    expect(store.snapshot().agentRegistrations).toHaveLength(registrations);
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it.each([
    ["the owner's actor", OWNER_ACTOR, OWNER_USER],
    ["an editor's actor", EDITOR_ACTOR, EDITOR_USER]
  ])("fills the authorizer in from %s when it is omitted", (_label, actorId, expected) => {
    const store = new InMemoryHubStore(fixtureDataset());

    const { registration, receipt } = store.bindAgentToSeat(bindInput(store, { actorId }));

    expect(registration.boundBy).toBe(expected);
    expect(receipt.actorId).toBe(actorId);
    expect(store.snapshot().agentRegistrations.find((item) => item.id === registration.id)?.boundBy).toBe(expected);
  });

  it("accepts a supplied authorizer that equals the acting actor's member", () => {
    const store = new InMemoryHubStore(fixtureDataset());

    const { registration } = store.bindAgentToSeat(bindInput(store, { actorId: EDITOR_ACTOR, boundBy: EDITOR_USER }));

    expect(registration.boundBy).toBe(EDITOR_USER);
  });

  it("keeps the write-permission refusal ahead of the authorizer rule for a viewer seat", () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const registrations = store.snapshot().agentRegistrations.length;

    expect(() => store.bindAgentToSeat(bindInput(store, { actorId: VIEWER_ACTOR, boundBy: OWNER_USER }))).toThrow(
      /Binding agents to seats requires a write-capable agent identity/
    );
    expect(() => store.bindAgentToSeat(bindInput(store, { actorId: VIEWER_ACTOR }))).toThrow(
      /Binding agents to seats requires a write-capable agent identity/
    );
    expect(store.snapshot().agentRegistrations).toHaveLength(registrations);
  });
});

describe("revokeAgentRegistration authorizer derivation", () => {
  function activeRegistrationId(store: InMemoryHubStore): string {
    const registration = store.snapshot().agentRegistrations.find((item) => item.workspaceId === WS && item.status === "active");
    if (!registration) throw new Error("demo dataset lost its active agent registration fixture");
    return registration.id;
  }

  it.each([
    ["an editor actor naming the workspace owner", EDITOR_ACTOR, OWNER_USER],
    ["the owner's actor naming another member", OWNER_ACTOR, EDITOR_USER]
  ])("refuses %s as the revoker and leaves the registration active", (_label, actorId, revokedBy) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const registrationId = activeRegistrationId(store);

    expect(() =>
      store.revokeAgentRegistration({ dataset: store.snapshot(), workspaceId: WS, registrationId, actorId, revokedBy })
    ).toThrow(FOREIGN_REVOKER);

    const after = store.snapshot().agentRegistrations.find((item) => item.id === registrationId);
    expect(after?.status).toBe("active");
    expect(after?.revokedBy).toBeUndefined();
  });

  it("fills the revoker in from the acting actor when it is omitted", () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const registrationId = activeRegistrationId(store);

    const { registration, receipt } = store.revokeAgentRegistration({
      dataset: store.snapshot(),
      workspaceId: WS,
      registrationId,
      actorId: EDITOR_ACTOR,
      reason: "owner-claim probe"
    });

    expect(registration.status).toBe("revoked");
    expect(registration.revokedBy).toBe(EDITOR_USER);
    expect(receipt.actorId).toBe(EDITOR_ACTOR);
  });

  it("accepts a supplied revoker that equals the acting actor's member", () => {
    const store = new InMemoryHubStore(fixtureDataset());

    const { registration } = store.revokeAgentRegistration({
      dataset: store.snapshot(),
      workspaceId: WS,
      registrationId: activeRegistrationId(store),
      actorId: OWNER_ACTOR,
      revokedBy: OWNER_USER
    });

    expect(registration.revokedBy).toBe(OWNER_USER);
  });

  it("keeps the write-permission refusal for a viewer seat", () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const registrationId = activeRegistrationId(store);

    expect(() =>
      store.revokeAgentRegistration({ dataset: store.snapshot(), workspaceId: WS, registrationId, actorId: VIEWER_ACTOR })
    ).toThrow(/Revoking agent registrations requires a write-capable agent identity/);
    expect(store.snapshot().agentRegistrations.find((item) => item.id === registrationId)?.status).toBe("active");
  });
});

// w9-trigger-principal — review findings A-1 (user principal is not an actor), A-3 (a supplied
// registration id is scoped) and A-2 (the owner rule knows the project).

describe("registerTriggerOnStore actor attribution (A-1)", () => {
  it.each([
    ["the workspace owner", OWNER_USER],
    ["a seatless editor member", EDITOR_USER]
  ])("stores no actor when %s acts as a bare user principal", (_label, userId) => {
    const dataset = createDemoDataset();
    expect(dataset.actors.some((actor) => actor.id === userId)).toBe(false);
    const store = new InMemoryHubStore(dataset);

    const result = store.registerTrigger(triggerInput({ actorId: userId, name: "user-principal-probe" }));

    expect(result.idempotent).toBe(false);
    expect(result.registration.ownerId).toBe(userId);
    expect(result.registration.actorId).toBeUndefined();
    const stored = store.snapshot().triggerRegistrations.find((item) => item.id === result.registration.id);
    expect(stored?.ownerId).toBe(userId);
    expect(stored?.actorId).toBeUndefined();
  });

  it("replays a user principal's registration idempotently", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = triggerInput({ actorId: EDITOR_USER, name: "user-principal-replay" });

    const first = store.registerTrigger(input);
    const second = store.registerTrigger(input);

    expect(second.idempotent).toBe(true);
    expect(second.registration.id).toBe(first.registration.id);
    expect(second.registration.actorId).toBeUndefined();
  });

  it("never stores an actor id that belongs to another workspace's agent", () => {
    const dataset = fixtureDataset();
    // A user id that collides with an agent identity registered in a DIFFERENT workspace.
    addActor(dataset, EDITOR_USER, "user_elsewhere");
    dataset.actors[dataset.actors.length - 1]!.workspaceId = "ws_elsewhere";
    const store = new InMemoryHubStore(dataset);

    const result = store.registerTrigger(triggerInput({ actorId: EDITOR_USER, name: "user-principal-collision" }));

    expect(result.registration.ownerId).toBe(EDITOR_USER);
    expect(result.registration.actorId).toBeUndefined();
  });
});

const OTHER_WS = "ws_other_fixture";
const OTHER_PROJECT = "proj_other_fixture";
const OTHER_OWNER = "user_other_owner";
const OTHER_ACTOR = "agent_other_fixture";
const SIBLING_PROJECT = "proj_avenoxos";
const GLOBAL_ACTOR = "agent_global_fixture";
const REFUSED_ID = /Registering triggers does not accept the supplied registration id\./;
const UNKNOWN_PROJECT = /Registering triggers requires a project of the acting workspace\./;
const ACTOR_OUT_OF_PROJECT = /Registering triggers requires an agent identity that belongs to the target project\./;

/** The fixture dataset plus a second workspace with its own owner, project, actor and trigger. */
function twoWorkspaceDataset(): HubDataset {
  const dataset = fixtureDataset();
  const workspace = dataset.workspaces.find((item) => item.id === WS)!;
  const project = dataset.projects.find((item) => item.id === PROJECT)!;
  dataset.workspaces.push({ ...workspace, id: OTHER_WS, ownerId: OTHER_OWNER, slug: "other-fixture" });
  dataset.projects.push({ ...project, id: OTHER_PROJECT, workspaceId: OTHER_WS, ownerId: OTHER_OWNER, slug: "other-fixture" });
  addActor(dataset, OTHER_ACTOR, OTHER_OWNER);
  const actor = dataset.actors[dataset.actors.length - 1]!;
  actor.workspaceId = OTHER_WS;
  actor.projectId = OTHER_PROJECT;
  addActor(dataset, GLOBAL_ACTOR, EDITOR_USER);
  delete dataset.actors[dataset.actors.length - 1]!.projectId;
  return dataset;
}

function otherWorkspaceTrigger(store: InMemoryHubStore) {
  return store.registerTrigger({
    ...triggerInput({ actorId: OTHER_ACTOR, name: "other-workspace-trigger" }),
    workspaceId: OTHER_WS,
    projectId: OTHER_PROJECT,
    safeConfig: { marker: "other-workspace-config" }
  }).registration;
}

describe("registerTriggerOnStore caller-supplied id (A-3)", () => {
  it("never returns another workspace's trigger for its id, and leaves that row untouched", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const foreign = otherWorkspaceTrigger(store);
    const before = structuredClone(store.snapshot().triggerRegistrations);

    let outcome: unknown;
    let message = "";
    try {
      outcome = store.registerTrigger({ ...triggerInput({ actorId: EDITOR_ACTOR, name: "id-probe" }), id: foreign.id });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(JSON.stringify(outcome ?? null)).not.toContain("other-workspace-config");
    expect(JSON.stringify(outcome ?? null)).not.toContain(OTHER_WS);
    expect(message).toMatch(REFUSED_ID);
    expect(message).not.toContain(OTHER_WS);
    expect(message).not.toContain(foreign.id);
    expect(store.snapshot().triggerRegistrations).toEqual(before);
  });

  it("refuses a foreign id even when the caller's own natural key already exists", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const foreign = otherWorkspaceTrigger(store);
    const input = triggerInput({ actorId: EDITOR_ACTOR, name: "id-probe-natural" });
    store.registerTrigger(input);
    const before = structuredClone(store.snapshot().triggerRegistrations);

    expect(() => store.registerTrigger({ ...input, id: foreign.id })).toThrow(REFUSED_ID);
    expect(store.snapshot().triggerRegistrations).toEqual(before);
  });

  it("refuses the id of a trigger in another project of the same workspace", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const sibling = store.registerTrigger({
      ...triggerInput({ actorId: GLOBAL_ACTOR, name: "sibling-project-trigger" }),
      projectId: SIBLING_PROJECT
    }).registration;
    const before = structuredClone(store.snapshot().triggerRegistrations);

    expect(() => store.registerTrigger({ ...triggerInput({ actorId: EDITOR_ACTOR, name: "id-probe-sibling" }), id: sibling.id }))
      .toThrow(REFUSED_ID);
    expect(store.snapshot().triggerRegistrations).toEqual(before);
  });

  it("keeps a same-scope id replay idempotent", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());
    const id = "trigger_own_scope_fixture";
    const input = { ...triggerInput({ actorId: EDITOR_ACTOR, name: "id-replay" }), id };

    const first = store.registerTrigger(input);
    const second = store.registerTrigger({ ...input, name: "id-replay-renamed" });

    expect(first.idempotent).toBe(false);
    expect(first.registration.id).toBe(id);
    expect(second.idempotent).toBe(true);
    expect(second.registration.id).toBe(id);
    expect(second.registration.name).toBe("id-replay");
    expect(store.snapshot().triggerRegistrations.filter((item) => item.id === id)).toHaveLength(1);
  });

  it("accepts a fresh caller-supplied id", () => {
    const store = new InMemoryHubStore(twoWorkspaceDataset());

    const result = store.registerTrigger({ ...triggerInput({ actorId: EDITOR_ACTOR, name: "id-fresh" }), id: "trigger_fresh_fixture" });

    expect(result.idempotent).toBe(false);
    expect(result.registration.id).toBe("trigger_fresh_fixture");
    expect(result.registration.workspaceId).toBe(WS);
  });
});

describe("registerTriggerOnStore project rule (A-2)", () => {
  function attempt(dataset: HubDataset, actorId: string, projectId: string | undefined, name = "project-rule-probe") {
    const store = new InMemoryHubStore(dataset);
    const before = store.snapshot().triggerRegistrations.length;
    return {
      store,
      before,
      run: () => store.registerTrigger({ ...triggerInput({ actorId, name }), projectId })
    };
  }

  it.each([
    ["a project-bound actor", EDITOR_ACTOR],
    ["a workspace-level actor", GLOBAL_ACTOR],
    ["a user principal", EDITOR_USER]
  ])("refuses an unknown project for %s", (_label, actorId) => {
    const { store, before, run } = attempt(twoWorkspaceDataset(), actorId, "proj_does_not_exist");

    expect(run).toThrow(UNKNOWN_PROJECT);
    expect(store.snapshot().triggerRegistrations).toHaveLength(before);
  });

  it.each([
    ["a project-bound actor", EDITOR_ACTOR],
    ["a workspace-level actor", GLOBAL_ACTOR],
    ["a user principal", EDITOR_USER]
  ])("refuses another workspace's project for %s with the unknown-project sentence", (_label, actorId) => {
    const { store, before, run } = attempt(twoWorkspaceDataset(), actorId, OTHER_PROJECT);

    expect(run).toThrow(UNKNOWN_PROJECT);
    expect(store.snapshot().triggerRegistrations).toHaveLength(before);
  });

  it("refuses a project-bound actor registering in a sibling project", () => {
    const dataset = twoWorkspaceDataset();
    expect(dataset.actors.find((actor) => actor.id === EDITOR_ACTOR)?.projectId).toBe(PROJECT);
    const { store, before, run } = attempt(dataset, EDITOR_ACTOR, SIBLING_PROJECT);

    expect(run).toThrow(ACTOR_OUT_OF_PROJECT);
    expect(store.snapshot().triggerRegistrations).toHaveLength(before);
  });

  it("accepts a project-bound actor in its own project", () => {
    const { run } = attempt(twoWorkspaceDataset(), EDITOR_ACTOR, PROJECT);

    const result = run();
    expect(result.registration.projectId).toBe(PROJECT);
    expect(result.registration.actorId).toBe(EDITOR_ACTOR);
  });

  it.each([
    ["its workspace's first project", PROJECT],
    ["its workspace's sibling project", SIBLING_PROJECT],
    ["the whole workspace", undefined]
  ])("accepts a workspace-level actor registering in %s", (_label, projectId) => {
    const { run } = attempt(twoWorkspaceDataset(), GLOBAL_ACTOR, projectId);

    const result = run();
    expect(result.registration.projectId).toBe(projectId);
    expect(result.registration.scope).toBe(projectId ? "project" : "global");
    expect(result.registration.ownerId).toBe(EDITOR_USER);
  });

  it("lets a write-capable user principal register in any project of its workspace", () => {
    const { run } = attempt(twoWorkspaceDataset(), EDITOR_USER, SIBLING_PROJECT);

    const result = run();
    expect(result.registration.projectId).toBe(SIBLING_PROJECT);
    expect(result.registration.actorId).toBeUndefined();
  });

  it("follows agentIdentityInScope for a project-bound actor and a workspace-wide registration", () => {
    // Current product rule, pinned: the shared scope predicate treats an absent project as the
    // workspace-wide question and admits project-bound identities. Tightening it is an operator
    // decision (it would refuse the web wall's workspace-wide seat pick).
    const { run } = attempt(twoWorkspaceDataset(), EDITOR_ACTOR, undefined);

    expect(run().registration.scope).toBe("global");
  });

  it("keeps the earlier refusals ahead of the project rule", () => {
    const dataset = twoWorkspaceDataset();

    expect(() => resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: VIEWER_ACTOR, projectId: SIBLING_PROJECT }))
      .toThrow(NOT_WRITE_CAPABLE);
    expect(() => resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: "agent_ghost", projectId: "proj_does_not_exist" }))
      .toThrow(UNBOUND);
  });

  it("applies the project rule only when a project is supplied to the resolver", () => {
    const dataset = twoWorkspaceDataset();

    expect(resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_ACTOR })).toBe(EDITOR_USER);
    expect(resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_ACTOR, projectId: PROJECT })).toBe(EDITOR_USER);
    expect(() => resolveTriggerRegistrationOwner(dataset, { workspaceId: WS, actorId: EDITOR_ACTOR, projectId: SIBLING_PROJECT }))
      .toThrow(ACTOR_OUT_OF_PROJECT);
  });
});
