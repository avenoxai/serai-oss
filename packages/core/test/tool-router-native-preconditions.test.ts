import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  createOwnerElevationGrant,
  decideOwnerElevationGrantTarget,
  OWNER_ELEVATION_GRANT_TARGET_REFUSALS,
  ownerElevationAuthorizerRefusals
} from "../src/owner-elevation.js";
import {
  decideTriggerRegistrationPrincipal,
  resolveTriggerRegistrationOwner,
  TRIGGER_REGISTRATION_REFUSALS
} from "../src/triggers.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import {
  GRANT_OWNER_ELEVATION_REFUSAL,
  REVOKE_OWNER_ELEVATION_REFUSAL,
  nativeToolPrecondition
} from "../src/tool-router/native-preconditions.js";
import type { HubActor, HubDataset, SeatRole } from "../src/types.js";

// A call whose acting actor can never be allowed to run the tool is refused by the router with a
// blocked receipt and NO approval request. Three native tools carry such an identity rule:
// hub.register_trigger (the trigger owner rule) and hub.grant/revoke_owner_elevation (workspace
// owner only, and `grantedBy` / `revokedBy` is a confirmation of the acting member, never a claim).

const WS = "ws_demo";
const PROJECT = "proj_serai";
const SURFACE = "codex" as const;
const OWNER_USER = "user_avenox";
const EDITOR_USER = "user_ayse";
const VIEWER_USER = "user_reader";
const OPERATOR_USER = "user_operator_fixture";
const ADMIN_USER = "user_admin_fixture";
const OWNER_ACTOR = "agent_codex";
const VIEWER_ACTOR = "agent_readonly";
const EDITOR_ACTOR = "agent_editor_fixture";
const OPERATOR_ACTOR = "agent_operator_fixture";
const ADMIN_ACTOR = "agent_admin_fixture";
const UNBOUND_ACTOR = "agent_unbound_fixture";
const ALL_ACTORS = [OWNER_ACTOR, VIEWER_ACTOR, EDITOR_ACTOR, OPERATOR_ACTOR, ADMIN_ACTOR, UNBOUND_ACTOR];
const ALL_USERS = [OWNER_USER, EDITOR_USER, VIEWER_USER, OPERATOR_USER, ADMIN_USER];
const PRECONDITION_TOOLS = ["hub.register_trigger", "hub.grant_owner_elevation", "hub.revoke_owner_elevation"];
const BLOCK_CODE = "native_precondition_refused";

// The owner's own agent typed a `grantedBy` / `revokedBy` that is not the owner's member: the
// resolver's claim sentence (it names the field, never an id), pinned literally here.
const GRANT_CLAIM_REFUSAL =
  "Granting owner elevation does not accept a caller-supplied authorizer (grantedBy): the authorizer is always the acting principal's workspace member, who must be the workspace owner.";
const REVOKE_CLAIM_REFUSAL =
  "Revoking owner elevation does not accept a caller-supplied authorizer (revokedBy): the authorizer is always the acting principal's workspace member, who must be the workspace owner.";

const NOT_WRITE_CAPABLE = "Registering triggers requires a write-capable agent identity.";
const UNBOUND = "Registering triggers requires an actor bound to a workspace member.";
const NOT_A_WORKSPACE_PROJECT = "Registering triggers requires a project of the acting workspace.";
const NOT_IN_TARGET_PROJECT = "Registering triggers requires an agent identity that belongs to the target project.";
const UNKNOWN_GRANT_TARGET = "Granting owner elevation requires a known agent identity.";
const NOT_THE_OWNERS_AGENT = "Granting owner elevation requires the agent to belong to the workspace owner.";
const SIBLING_PROJECT = "proj_avenoxos";
const UNKNOWN_PROJECT = "proj_not_a_project_fixture";
const FOREIGN_PROJECT = "proj_foreign_workspace_fixture";
// A project-bound identity (bound to PROJECT) holding the owner's seat, and a workspace-level one.
const PROJECT_BOUND_ACTOR = "agent_project_bound_fixture";
const WORKSPACE_LEVEL_ACTOR = "agent_workspace_level_fixture";

function addMember(dataset: HubDataset, userId: string, role: SeatRole): void {
  const template = dataset.members.find((member) => member.userId === EDITOR_USER);
  if (!template) throw new Error("demo dataset lost its editor member fixture");
  dataset.members.push({ ...template, id: `member_${userId}`, userId, role });
}

function addActor(dataset: HubDataset, id: string, ownerId: string): void {
  const template = dataset.actors.find((actor) => actor.id === OWNER_ACTOR);
  if (!template) throw new Error("demo dataset lost its owner-held actor fixture");
  dataset.actors.push({ ...template, id, ownerId } as HubActor);
}

/** Fresh demo dataset plus editor/operator/admin-held actors and one whose owner is not a member. */
function fixtureDataset(): HubDataset {
  const dataset = createDemoDataset();
  addMember(dataset, OPERATOR_USER, "operator");
  addMember(dataset, ADMIN_USER, "admin");
  addActor(dataset, EDITOR_ACTOR, EDITOR_USER);
  addActor(dataset, OPERATOR_ACTOR, OPERATOR_USER);
  addActor(dataset, ADMIN_ACTOR, ADMIN_USER);
  addActor(dataset, UNBOUND_ACTOR, "user_not_a_member");
  const template = dataset.actors.find((actor) => actor.id === OWNER_ACTOR)!;
  dataset.actors.push({ ...template, id: PROJECT_BOUND_ACTOR, projectId: PROJECT } as HubActor);
  const { projectId: _projectId, ...workspaceLevel } = template;
  dataset.actors.push({ ...workspaceLevel, id: WORKSPACE_LEVEL_ACTOR } as HubActor);
  const project = dataset.projects.find((item) => item.id === PROJECT)!;
  dataset.projects.push({ ...project, id: FOREIGN_PROJECT, workspaceId: "ws_other_fixture", slug: "foreign-fixture" });
  return dataset;
}

function triggerInput(name = "precondition-probe") {
  return { name, sourceProvider: "github", sourceEvent: "pull_request.opened" };
}

function grantInput(grantedBy: unknown = OWNER_USER) {
  return { targetActorId: OWNER_ACTOR, tier: "root", grantedBy, reason: "precondition probe" };
}

async function invoke(
  store: InMemoryHubStore,
  actorId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  approvalId?: string,
  projectId: string = PROJECT
) {
  return invokeToolThroughHub({
    store,
    workspaceId: WS,
    projectId,
    actorId,
    surface: SURFACE,
    sessionId: "session_native_preconditions",
    toolName,
    toolInput,
    ...(approvalId ? { approvalId } : {})
  });
}

function counts(store: InMemoryHubStore) {
  const snapshot = store.snapshot();
  return {
    approvals: snapshot.approvals.length,
    receipts: snapshot.receipts.length,
    triggers: snapshot.triggerRegistrations.length,
    grants: snapshot.ownerElevationGrants.length
  };
}

/** Asserts the full refusal contract: blocked, no approval, exactly one blocked receipt, no write. */
async function expectRefused(
  store: InMemoryHubStore,
  actorId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  reason: string,
  projectId: string = PROJECT
) {
  const before = counts(store);
  const result = await invoke(store, actorId, toolName, toolInput, undefined, projectId);
  const after = counts(store);

  expect(result.decision).toBe("blocked");
  expect(result.reason).toBe(reason);
  expect(result.approval).toBeUndefined();
  expect(result.requiredAction).toBeUndefined();
  expect(after.approvals).toBe(before.approvals);
  expect(after.triggers).toBe(before.triggers);
  expect(after.grants).toBe(before.grants);

  const written = store.snapshot().receipts.slice(before.receipts);
  expect(written).toHaveLength(1);
  const receipt = written[0]!;
  expect(receipt.id).toBe(result.receipt.id);
  expect(receipt.status).toBe("blocked");
  expect(receipt.approvalId).toBeUndefined();
  expect(receipt.metadata?.approvalId).toBeUndefined();
  expect(receipt.metadata?.blockCode).toBe(BLOCK_CODE);
  expect(receipt.metadata?.targetToolName).toBe(toolName);
  for (const id of [...ALL_USERS, ...ALL_ACTORS, "user_not_a_member"]) {
    expect(result.reason).not.toContain(id);
  }
  return result;
}

/** Asserts the hook did not over-block: the approval is opened exactly as before. */
async function expectApprovalOpened(store: InMemoryHubStore, actorId: string, toolName: string, toolInput: Record<string, unknown>) {
  const before = counts(store);
  const result = await invoke(store, actorId, toolName, toolInput);
  const after = counts(store);
  expect(result.decision).toBe("needs_approval");
  expect(result.approval?.status).toBe("pending");
  expect(after.approvals).toBe(before.approvals + 1);
  expect(after.triggers).toBe(before.triggers);
  expect(after.grants).toBe(before.grants);
  expect(store.snapshot().receipts.slice(before.receipts).some((receipt) => receipt.metadata?.blockCode === BLOCK_CODE)).toBe(false);
  return result;
}

/** The workspace owner decides, through the owner's own agent, whoever requested the approval. */
function approve(store: InMemoryHubStore, approvalId: string): void {
  store.decideApproval({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_ACTOR,
    approvalId,
    decision: "approved",
    decidedBy: OWNER_USER,
    reason: "precondition test approval",
    ownerOverride: true
  });
}

async function approveAndRun(store: InMemoryHubStore, actorId: string, toolName: string, toolInput: Record<string, unknown>) {
  const gated = await expectApprovalOpened(store, actorId, toolName, toolInput);
  const approvalId = gated.approval!.id;
  approve(store, approvalId);
  return invoke(store, actorId, toolName, toolInput, approvalId);
}

/** A store holding one active owner-elevation grant, minted through the governed route by the owner. */
async function storeWithGrant(): Promise<{ store: InMemoryHubStore; grantId: string }> {
  const store = new InMemoryHubStore(fixtureDataset());
  const executed = await approveAndRun(store, OWNER_ACTOR, "hub.grant_owner_elevation", { ...grantInput(), tier: "build" });
  expect(executed.decision).toBe("executed");
  const grant = store.snapshot().ownerElevationGrants.at(-1);
  if (!grant) throw new Error("owner grant fixture was not written");
  return { store, grantId: grant.id };
}

describe("router refusal before approval: hub.register_trigger", () => {
  it.each([
    ["a viewer's agent", VIEWER_ACTOR],
    ["an operator's agent", OPERATOR_ACTOR]
  ])("blocks %s with one blocked receipt, no approval and no trigger row", async (_label, actorId) => {
    const store = new InMemoryHubStore(fixtureDataset());
    await expectRefused(store, actorId, "hub.register_trigger", triggerInput(), NOT_WRITE_CAPABLE);
  });

  it("blocks a viewer's agent even when the input is not a valid registration", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    await expectRefused(store, VIEWER_ACTOR, "hub.register_trigger", {}, NOT_WRITE_CAPABLE);
  });

  it("refuses a viewer under yolo as well: the rule is identity, not policy posture", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, surface: SURFACE, mode: "yolo" });
    await expectRefused(store, VIEWER_ACTOR, "hub.register_trigger", triggerInput(), NOT_WRITE_CAPABLE);
  });

  it.each([
    ["the owner's agent", OWNER_ACTOR, OWNER_USER],
    ["a write-capable editor's agent", EDITOR_ACTOR, EDITOR_USER],
    ["an admin's agent", ADMIN_ACTOR, ADMIN_USER]
  ])("leaves %s unchanged: approval opened, then the trigger is owned by the acting member", async (_label, actorId, userId) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = counts(store);
    const executed = await approveAndRun(store, actorId, "hub.register_trigger", triggerInput(`probe-${actorId}`));
    expect(executed.decision).toBe("executed");
    const rows = store.snapshot().triggerRegistrations;
    expect(rows).toHaveLength(before.triggers + 1);
    expect(rows.at(-1)?.ownerId).toBe(userId);
  });

  it("refuses an approved call once the member is demoted to viewer, and writes no trigger", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const gated = await expectApprovalOpened(store, EDITOR_ACTOR, "hub.register_trigger", triggerInput("demotion-probe"));
    const approvalId = gated.approval!.id;
    approve(store, approvalId);
    const member = store.snapshot().members.find((item) => item.userId === EDITOR_USER);
    if (!member) throw new Error("editor member fixture missing");
    member.role = "viewer";
    const before = counts(store);

    const result = await invoke(store, EDITOR_ACTOR, "hub.register_trigger", triggerInput("demotion-probe"), approvalId);

    expect(result.decision).toBe("blocked");
    expect(result.reason).toBe(NOT_WRITE_CAPABLE);
    expect(counts(store).triggers).toBe(before.triggers);
    expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBeUndefined();
  });
});

describe("router refusal before approval: hub.register_trigger project rule", () => {
  it("has a sibling project of the acting workspace to aim at", () => {
    const dataset = fixtureDataset();
    expect(dataset.projects.some((project) => project.id === SIBLING_PROJECT && project.workspaceId === WS)).toBe(true);
    expect(dataset.projects.some((project) => project.id === UNKNOWN_PROJECT)).toBe(false);
  });

  it.each([
    ["a project-bound actor registering into a sibling project", SIBLING_PROJECT, NOT_IN_TARGET_PROJECT],
    ["a project-bound actor registering into an unknown project", UNKNOWN_PROJECT, NOT_A_WORKSPACE_PROJECT],
    ["a project-bound actor registering into another workspace's project", FOREIGN_PROJECT, NOT_A_WORKSPACE_PROJECT]
  ])("the precondition refuses %s with the owner rule's precise sentence", (_label, projectId, reason) => {
    expect(nativeToolPrecondition(fixtureDataset(), {
      toolName: "hub.register_trigger",
      workspaceId: WS,
      projectId,
      actorId: PROJECT_BOUND_ACTOR,
      toolInput: triggerInput()
    })).toEqual({ reason });
  });

  it.each([
    ["a workspace-level actor registering into an unknown project", WORKSPACE_LEVEL_ACTOR, UNKNOWN_PROJECT],
    ["a workspace-level actor registering into another workspace's project", WORKSPACE_LEVEL_ACTOR, FOREIGN_PROJECT]
  ])("the precondition refuses %s", (_label, actorId, projectId) => {
    expect(nativeToolPrecondition(fixtureDataset(), { toolName: "hub.register_trigger", workspaceId: WS, projectId, actorId, toolInput: triggerInput() }))
      .toEqual({ reason: NOT_A_WORKSPACE_PROJECT });
  });

  it.each([
    ["a project-bound actor in its own project", PROJECT_BOUND_ACTOR, PROJECT],
    ["a workspace-level actor in either project", WORKSPACE_LEVEL_ACTOR, SIBLING_PROJECT],
    ["a project-bound actor with no project on the call", PROJECT_BOUND_ACTOR, undefined]
  ])("the precondition passes %s", (_label, actorId, projectId) => {
    expect(nativeToolPrecondition(fixtureDataset(), { toolName: "hub.register_trigger", workspaceId: WS, projectId, actorId, toolInput: triggerInput() }))
      .toBeUndefined();
  });

  it("a viewer in a wrong project still gets the seat sentence: the order of the owner rule is kept", () => {
    expect(nativeToolPrecondition(fixtureDataset(), { toolName: "hub.register_trigger", workspaceId: WS, projectId: UNKNOWN_PROJECT, actorId: VIEWER_ACTOR, toolInput: triggerInput() }))
      .toEqual({ reason: NOT_WRITE_CAPABLE });
  });

  /** The demo catalog registers the tool in PROJECT only; publish it in the sibling project too. */
  function storeWithSiblingCatalog(): InMemoryHubStore {
    const dataset = fixtureDataset();
    const tool = dataset.tools.find((item) => item.name === "hub.register_trigger" && item.projectId === PROJECT);
    if (!tool) throw new Error("demo catalog lost its project-scoped hub.register_trigger entry");
    dataset.tools.push({ ...tool, id: "tool_trigger_register_sibling_fixture", projectId: SIBLING_PROJECT });
    return new InMemoryHubStore(dataset);
  }

  it("blocks a project-bound actor registering into a sibling project: one blocked receipt, no approval, no row", async () => {
    const store = storeWithSiblingCatalog();
    const result = await expectRefused(store, PROJECT_BOUND_ACTOR, "hub.register_trigger", triggerInput("sibling-probe"), NOT_IN_TARGET_PROJECT, SIBLING_PROJECT);
    expect(result.reason).not.toContain(SIBLING_PROJECT);
    expect(result.reason).not.toContain(PROJECT);
  });

  it("refuses the same sibling-project call under yolo", async () => {
    const store = storeWithSiblingCatalog();
    store.applyMode({ workspaceId: WS, projectId: SIBLING_PROJECT, actorId: WORKSPACE_LEVEL_ACTOR, surface: SURFACE, mode: "yolo" });
    await expectRefused(store, PROJECT_BOUND_ACTOR, "hub.register_trigger", triggerInput("sibling-yolo-probe"), NOT_IN_TARGET_PROJECT, SIBLING_PROJECT);
  });

  it("leaves a workspace-level actor in the sibling project unchanged: the approval is opened", async () => {
    const store = storeWithSiblingCatalog();
    const before = counts(store);
    const result = await invoke(store, WORKSPACE_LEVEL_ACTOR, "hub.register_trigger", triggerInput("workspace-level-probe"), undefined, SIBLING_PROJECT);
    expect(result.decision).toBe("needs_approval");
    expect(counts(store).approvals).toBe(before.approvals + 1);
    expect(store.snapshot().receipts.slice(before.receipts).some((receipt) => receipt.metadata?.blockCode === BLOCK_CODE)).toBe(false);
  });

  it("where the sibling project does not publish the tool, the access check blocks first, as before", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = counts(store);
    const result = await invoke(store, PROJECT_BOUND_ACTOR, "hub.register_trigger", triggerInput("unpublished-probe"), undefined, SIBLING_PROJECT);
    expect(result.decision).toBe("blocked");
    expect(result.requiredAction).toBe("register_tool");
    expect(counts(store)).toEqual({ ...before, receipts: before.receipts + 1 });
  });

  it.each([
    ["an unknown project", UNKNOWN_PROJECT],
    ["another workspace's project", FOREIGN_PROJECT]
  ])("a governed call into %s is rejected by scope resolution before any approval, receipt or row", async (_label, projectId) => {
    // The router's access check resolves the project first and throws for one that is not a project
    // of the workspace, so the precondition's sentence is unreachable here; nothing is written.
    for (const actorId of [PROJECT_BOUND_ACTOR, WORKSPACE_LEVEL_ACTOR]) {
      const store = new InMemoryHubStore(fixtureDataset());
      const before = counts(store);
      await expect(invoke(store, actorId, "hub.register_trigger", triggerInput("unknown-project-probe"), undefined, projectId))
        .rejects.toThrow(/^Unknown project for workspace /);
      expect(counts(store)).toEqual(before);
    }
  });

  it("leaves an in-scope registration by a project-bound actor unchanged: approval, then the row in its project", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = counts(store);
    const executed = await approveAndRun(store, PROJECT_BOUND_ACTOR, "hub.register_trigger", triggerInput("in-scope-probe"));
    expect(executed.decision).toBe("executed");
    const rows = store.snapshot().triggerRegistrations;
    expect(rows).toHaveLength(before.triggers + 1);
    expect(rows.at(-1)?.projectId).toBe(PROJECT);
    expect(rows.at(-1)?.ownerId).toBe(OWNER_USER);
  });
});

describe("router refusal before approval: hub.grant_owner_elevation", () => {
  it.each([
    ["an editor's agent typing the owner's id (the X-1 probe)", EDITOR_ACTOR, OWNER_USER, GRANT_OWNER_ELEVATION_REFUSAL],
    ["an editor's agent naming its own member", EDITOR_ACTOR, EDITOR_USER, GRANT_OWNER_ELEVATION_REFUSAL],
    ["an admin's agent typing the owner's id", ADMIN_ACTOR, OWNER_USER, GRANT_OWNER_ELEVATION_REFUSAL],
    ["a viewer's agent typing the owner's id", VIEWER_ACTOR, OWNER_USER, GRANT_OWNER_ELEVATION_REFUSAL],
    ["an operator's agent typing the owner's id", OPERATOR_ACTOR, OWNER_USER, GRANT_OWNER_ELEVATION_REFUSAL],
    // The acting member IS the owner here, so the refusal is the execution rule's claim sentence.
    ["the owner's agent naming another member", OWNER_ACTOR, EDITOR_USER, GRANT_CLAIM_REFUSAL],
    ["the owner's agent naming a user outside the workspace", OWNER_ACTOR, "user_not_a_member", GRANT_CLAIM_REFUSAL]
  ])("blocks %s: no approval, no grant", async (_label, actorId, grantedBy, reason) => {
    const store = new InMemoryHubStore(fixtureDataset());
    await expectRefused(store, actorId, "hub.grant_owner_elevation", grantInput(grantedBy), reason);
  });

  it("blocks a non-owner that omits grantedBy instead of opening an approval for an invalid call", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    await expectRefused(store, EDITOR_ACTOR, "hub.grant_owner_elevation", { tier: "build" }, GRANT_OWNER_ELEVATION_REFUSAL);
  });

  // The grant target is checked before the approval too: the owner is not asked to approve a
  // grant the executor would then refuse.
  it.each([
    ["an agent that is not registered", "agent_missing", UNKNOWN_GRANT_TARGET],
    ["an agent held by another member", EDITOR_ACTOR, NOT_THE_OWNERS_AGENT],
    ["an agent whose owner is not a member", UNBOUND_ACTOR, NOT_THE_OWNERS_AGENT]
  ])("blocks the owner's grant to %s: no approval, no grant", async (_label, targetActorId, reason) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const result = await expectRefused(store, OWNER_ACTOR, "hub.grant_owner_elevation", { ...grantInput(), targetActorId }, reason);
    expect(result.reason).not.toContain(targetActorId);
  });

  it.each([
    ["an agent that is not registered", "agent_missing"],
    ["an agent held by another member", EDITOR_ACTOR],
    ["the owner's own agent", OWNER_ACTOR]
  ])("tells a non-owner nothing about the target: %s gets the owner-only sentence", async (_label, targetActorId) => {
    for (const actorId of [EDITOR_ACTOR, ADMIN_ACTOR, VIEWER_ACTOR]) {
      const store = new InMemoryHubStore(fixtureDataset());
      await expectRefused(store, actorId, "hub.grant_owner_elevation", { ...grantInput(), targetActorId }, GRANT_OWNER_ELEVATION_REFUSAL);
    }
  });

  it("answers the authorizer claim before the target when both are wrong", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    await expectRefused(
      store,
      OWNER_ACTOR,
      "hub.grant_owner_elevation",
      { ...grantInput(EDITOR_USER), targetActorId: "agent_missing" },
      GRANT_CLAIM_REFUSAL
    );
  });

  it.each([
    ["no target", {}],
    ["an empty target", { targetActorId: "" }],
    ["a non-string target", { targetActorId: 42 }]
  ])("reads %s as the acting agent, exactly as the executor does: approval, then the grant", async (_label, target) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const { targetActorId: _named, ...rest } = grantInput();
    const toolInput = { ...rest, tier: "build", ...target };
    // A non-string target is refused by the input schema once the call runs; the precondition
    // does not refuse it first.
    if (typeof (target as { targetActorId?: unknown }).targetActorId === "number") {
      expect(nativeToolPrecondition(store.snapshot(), { toolName: "hub.grant_owner_elevation", workspaceId: WS, actorId: OWNER_ACTOR, toolInput }))
        .toBeUndefined();
      return;
    }
    const executed = await approveAndRun(store, OWNER_ACTOR, "hub.grant_owner_elevation", toolInput);
    expect(executed.decision).toBe("executed");
    expect(store.snapshot().ownerElevationGrants.at(-1)).toMatchObject({ actorId: OWNER_ACTOR, status: "active" });
  });

  it("still opens the approval for the owner's grant to another agent the owner holds", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const executed = await approveAndRun(store, OWNER_ACTOR, "hub.grant_owner_elevation", {
      ...grantInput(),
      tier: "build",
      targetActorId: WORKSPACE_LEVEL_ACTOR
    });
    expect(executed.decision).toBe("executed");
    expect(store.snapshot().ownerElevationGrants.at(-1)?.actorId).toBe(WORKSPACE_LEVEL_ACTOR);
  });

  it.each([
    ["an editor's agent", EDITOR_ACTOR],
    ["a viewer's agent", VIEWER_ACTOR]
  ])("refuses %s under yolo, where no approval would have stood in the way", async (_label, actorId) => {
    const store = new InMemoryHubStore(fixtureDataset());
    store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, surface: SURFACE, mode: "yolo" });
    await expectRefused(store, actorId, "hub.grant_owner_elevation", grantInput(), GRANT_OWNER_ELEVATION_REFUSAL);
  });

  it("leaves the owner's agent unchanged: approval opened, then the grant is recorded for the owner", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = counts(store);
    const executed = await approveAndRun(store, OWNER_ACTOR, "hub.grant_owner_elevation", { ...grantInput(), tier: "build" });
    expect(executed.decision).toBe("executed");
    const grants = store.snapshot().ownerElevationGrants;
    expect(grants).toHaveLength(before.grants + 1);
    expect(grants.at(-1)?.grantedBy).toBe(OWNER_USER);
    expect(grants.at(-1)?.status).toBe("active");
  });

  it("leaves the owner's yolo pass-through unchanged", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    store.applyMode({ workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, surface: SURFACE, mode: "yolo" });
    const result = await invoke(store, OWNER_ACTOR, "hub.grant_owner_elevation", { ...grantInput(), tier: "build" });
    expect(result.decision).toBe("executed");
  });
});

describe("router refusal before approval: hub.revoke_owner_elevation", () => {
  it.each([
    ["an editor's agent typing the owner's id", EDITOR_ACTOR, OWNER_USER, REVOKE_OWNER_ELEVATION_REFUSAL],
    ["an admin's agent typing the owner's id", ADMIN_ACTOR, OWNER_USER, REVOKE_OWNER_ELEVATION_REFUSAL],
    ["a viewer's agent typing the owner's id", VIEWER_ACTOR, OWNER_USER, REVOKE_OWNER_ELEVATION_REFUSAL],
    ["the owner's agent naming another member", OWNER_ACTOR, EDITOR_USER, REVOKE_CLAIM_REFUSAL]
  ])("blocks %s and leaves the existing grant active", async (_label, actorId, revokedBy, reason) => {
    const { store, grantId } = await storeWithGrant();
    await expectRefused(store, actorId, "hub.revoke_owner_elevation", { grantId, revokedBy }, reason);
    expect(store.snapshot().ownerElevationGrants.find((grant) => grant.id === grantId)?.status).toBe("active");
  });

  it("leaves the owner's agent unchanged: approval opened, then the grant is revoked", async () => {
    const { store, grantId } = await storeWithGrant();
    const executed = await approveAndRun(store, OWNER_ACTOR, "hub.revoke_owner_elevation", { grantId, revokedBy: OWNER_USER });
    expect(executed.decision).toBe("executed");
    expect(store.snapshot().ownerElevationGrants.find((grant) => grant.id === grantId)?.status).toBe("revoked");
  });
});

describe("nativeToolPrecondition", () => {
  it("returns undefined for every other catalog tool and every actor", () => {
    const dataset = fixtureDataset();
    const names = Array.from(new Set(dataset.tools.map((tool) => tool.name))).filter((name) => !PRECONDITION_TOOLS.includes(name));
    expect(names.length).toBeGreaterThan(10);
    const refused = names.flatMap((toolName) =>
      [...ALL_ACTORS, undefined].filter((actorId) =>
        nativeToolPrecondition(dataset, { toolName, workspaceId: WS, projectId: PROJECT, actorId, toolInput: { grantedBy: "x", revokedBy: "x" } }) !== undefined
      ).map((actorId) => `${toolName}:${actorId}`)
    );
    expect(refused).toEqual([]);
  });

  it("does not match near-miss tool names", () => {
    const dataset = fixtureDataset();
    for (const toolName of ["hub_register_trigger", "hub.register_trigger ", "HUB.GRANT_OWNER_ELEVATION", "hub.grant_owner_elevation.v2", ""]) {
      expect(nativeToolPrecondition(dataset, { toolName, workspaceId: WS, actorId: VIEWER_ACTOR, toolInput: {} })).toBeUndefined();
    }
  });

  it.each([
    ["no actor", undefined, UNBOUND],
    ["an actor whose owner is not a member", UNBOUND_ACTOR, UNBOUND],
    ["an actor id that is not registered", "agent_missing", UNBOUND],
    ["a viewer's agent", VIEWER_ACTOR, NOT_WRITE_CAPABLE],
    ["an operator's agent", OPERATOR_ACTOR, NOT_WRITE_CAPABLE]
  ])("refuses hub.register_trigger for %s with the owner rule's own sentence", (_label, actorId, reason) => {
    expect(nativeToolPrecondition(fixtureDataset(), { toolName: "hub.register_trigger", workspaceId: WS, actorId, toolInput: triggerInput() }))
      .toEqual({ reason });
  });

  it("ignores an ownerId typed into the trigger input: the schema gate owns that refusal", () => {
    expect(nativeToolPrecondition(fixtureDataset(), {
      toolName: "hub.register_trigger",
      workspaceId: WS,
      actorId: EDITOR_ACTOR,
      toolInput: { ...triggerInput(), ownerId: OWNER_USER }
    })).toBeUndefined();
  });

  it("reads its sentences from the execution resolver, and pins them literally", () => {
    expect(ownerElevationAuthorizerRefusals("grantedBy")).toEqual({
      ownerOnly: "Granting owner elevation requires the workspace owner; an agent cannot self-grant.",
      claimRefused: GRANT_CLAIM_REFUSAL
    });
    expect(ownerElevationAuthorizerRefusals("revokedBy")).toEqual({
      ownerOnly: "Revoking owner elevation requires the workspace owner.",
      claimRefused: REVOKE_CLAIM_REFUSAL
    });
    expect(GRANT_OWNER_ELEVATION_REFUSAL).toBe(ownerElevationAuthorizerRefusals("grantedBy").ownerOnly);
    expect(REVOKE_OWNER_ELEVATION_REFUSAL).toBe(ownerElevationAuthorizerRefusals("revokedBy").ownerOnly);
  });

  it.each([
    ["hub.grant_owner_elevation", "grantedBy", GRANT_OWNER_ELEVATION_REFUSAL, GRANT_CLAIM_REFUSAL],
    ["hub.revoke_owner_elevation", "revokedBy", REVOKE_OWNER_ELEVATION_REFUSAL, REVOKE_CLAIM_REFUSAL]
  ] as const)("%s: only the owner's own member passes, and %s is a confirmation", (toolName, field, reason, claimReason) => {
    const dataset = fixtureDataset();
    const check = (actorId: string | undefined, toolInput: unknown, workspaceId = WS) =>
      nativeToolPrecondition(dataset, { toolName, workspaceId, actorId, toolInput });

    expect(check(OWNER_ACTOR, { [field]: OWNER_USER })).toBeUndefined();
    expect(check(OWNER_ACTOR, {})).toBeUndefined();
    // A non-string claim is not a claim; the input schema refuses it afterwards.
    expect(check(OWNER_ACTOR, { [field]: 42 })).toBeUndefined();
    expect(check(OWNER_ACTOR, undefined)).toBeUndefined();

    // The owner's member is acting, so a wrong claim gets the claim sentence, as at execution.
    expect(check(OWNER_ACTOR, { [field]: EDITOR_USER })).toEqual({ reason: claimReason });
    expect(check(OWNER_ACTOR, { [field]: "" })).toEqual({ reason: claimReason });
    expect(check(OWNER_ACTOR, { [field]: ` ${OWNER_USER}` })).toEqual({ reason: claimReason });
    // Owner-only is decided first: a non-owner's wrong or empty claim never gets the claim sentence.
    expect(check(EDITOR_ACTOR, { [field]: EDITOR_USER })).toEqual({ reason });
    expect(check(EDITOR_ACTOR, { [field]: "" })).toEqual({ reason });
    for (const actorId of [EDITOR_ACTOR, ADMIN_ACTOR, OPERATOR_ACTOR, VIEWER_ACTOR, UNBOUND_ACTOR, "agent_missing", undefined]) {
      expect(check(actorId, { [field]: OWNER_USER })).toEqual({ reason });
      expect(check(actorId, {})).toEqual({ reason });
    }
    // A bare user id is not an actor on the governed route, the owner's included.
    expect(check(OWNER_USER, { [field]: OWNER_USER })).toEqual({ reason });
    expect(check(OWNER_ACTOR, { [field]: OWNER_USER }, "ws_unknown")).toEqual({ reason });
  });

  it("does not mutate the dataset it reads", () => {
    const dataset = fixtureDataset();
    const before = JSON.stringify(dataset);
    for (const toolName of PRECONDITION_TOOLS) {
      for (const actorId of ALL_ACTORS) {
        nativeToolPrecondition(dataset, { toolName, workspaceId: WS, projectId: PROJECT, actorId, toolInput: grantInput() });
      }
    }
    expect(JSON.stringify(dataset)).toBe(before);
  });
});

describe("router control: other tools never take the precondition exit", () => {
  // Read, write, external and destructive catalog tools. The decision pair is whatever the router
  // gave before this rule existed; what is pinned is that none of them is refused by it.
  const CONTROL_TOOLS = [
    "hub.finish_run",
    "hub.record_inbound_event",
    "hub.get_context",
    "hub.invite_member",
    "hub.change_member_role",
    "hub.disable_member",
    "hub.create_project",
    "hub.rename_project",
    "hub.set_mode",
    "github.create_issue"
  ];
  const READ_TOOLS = Array.from(new Set(
    createDemoDataset().tools.filter((tool) => tool.riskLevel === "read").map((tool) => tool.name)
  ));

  it("covers ten catalog tools that exist in the demo catalog, across risk levels", () => {
    const tools = createDemoDataset().tools.filter((tool) => CONTROL_TOOLS.includes(tool.name));
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(CONTROL_TOOLS.length);
    expect(new Set(tools.map((tool) => tool.riskLevel)).size).toBeGreaterThan(1);
  });

  it.each(CONTROL_TOOLS)("%s: viewer, editor and owner decisions carry no precondition refusal", async (toolName) => {
    for (const actorId of [VIEWER_ACTOR, EDITOR_ACTOR, OWNER_ACTOR]) {
      const store = new InMemoryHubStore(fixtureDataset());
      const before = counts(store);
      const result = await invoke(store, actorId, toolName, {});
      const written = store.snapshot().receipts.slice(before.receipts);
      expect(written.length).toBeGreaterThan(0);
      expect(written.some((receipt) => receipt.metadata?.blockCode === BLOCK_CODE)).toBe(false);
      expect([GRANT_OWNER_ELEVATION_REFUSAL, REVOKE_OWNER_ELEVATION_REFUSAL, GRANT_CLAIM_REFUSAL, REVOKE_CLAIM_REFUSAL, NOT_WRITE_CAPABLE, UNBOUND]).not.toContain(result.reason);
    }
  });

  it("discovers read-risk catalog tools for the parity sweep", () => {
    expect(READ_TOOLS.length).toBeGreaterThan(0);
  });

  // Keep one timed Vitest case per tool: the reporter now identifies an expensive tool directly,
  // and a slow tool cannot consume the timeout budget of every tool that follows it. Each case
  // retains the viewer/owner pair so an individual timing still measures the same parity contract.
  // Measured alone on 2026-10-11: git.fetch about 340 ms, every other tool 2 to 50 ms. One tool
  // carries most of the old sweep's cost, so each case keeps the whole 120 s the sweep was given
  // after it timed out at 30 s under full-suite load; a smaller budget would bring that back.
  it.each(READ_TOOLS)("%s: viewer and owner both avoid the precondition exit", async (toolName) => {
    const decisions = [];
    for (const actorId of [VIEWER_ACTOR, OWNER_ACTOR]) {
      const store = new InMemoryHubStore(fixtureDataset());
      const before = counts(store);
      await invoke(store, actorId, toolName, {}).catch(() => undefined);
      decisions.push(store.snapshot().receipts.slice(before.receipts).some((receipt) => receipt.metadata?.blockCode === BLOCK_CODE));
    }
    expect(decisions).toEqual([false, false]);
  }, 120_000);
});

describe("decideOwnerElevationGrantTarget", () => {
  it.each([
    ["the owner's agent", WS, OWNER_ACTOR, { ok: true }],
    ["another agent the owner holds", WS, WORKSPACE_LEVEL_ACTOR, { ok: true }],
    ["an editor's agent", WS, EDITOR_ACTOR, { refusal: "not_owner_agent" }],
    ["an agent whose owner is not a member", WS, UNBOUND_ACTOR, { refusal: "not_owner_agent" }],
    ["an unregistered agent", WS, "agent_missing", { refusal: "unknown_agent" }],
    ["an empty id", WS, "", { refusal: "unknown_agent" }],
    ["a member's user id", WS, OWNER_USER, { refusal: "unknown_agent" }],
    ["a registered agent asked about in another workspace", "ws_other_fixture", OWNER_ACTOR, { refusal: "unknown_agent" }],
    ["an unknown workspace", "ws_missing", OWNER_ACTOR, { refusal: "unknown_agent" }]
  ])("%s", (_label, workspaceId, actorId, expected) => {
    expect(decideOwnerElevationGrantTarget(fixtureDataset(), { workspaceId, actorId })).toEqual(expected);
  });

  it("pins the two fixed sentences and is the verdict the grant itself throws from", () => {
    expect(OWNER_ELEVATION_GRANT_TARGET_REFUSALS).toEqual({ unknown_agent: UNKNOWN_GRANT_TARGET, not_owner_agent: NOT_THE_OWNERS_AGENT });
    const grant = (actorId: string) => () =>
      createOwnerElevationGrant({ dataset: fixtureDataset(), workspaceId: WS, actorId, tier: "build", principalId: OWNER_ACTOR });
    expect(grant("agent_missing")).toThrow(/^Granting owner elevation requires a known agent identity: agent_missing$/);
    expect(grant(EDITOR_ACTOR)).toThrow(new RegExp(`^${NOT_THE_OWNERS_AGENT.replace(/\./g, "\\.")}$`));
    expect(grant(OWNER_ACTOR)().grant).toMatchObject({ actorId: OWNER_ACTOR, tier: "build", status: "active" });
  });
});

describe("decideTriggerRegistrationPrincipal", () => {
  const CASES = [
    ["no actor", { workspaceId: WS }, "unbound"],
    ["an actor whose owner is not a member", { workspaceId: WS, actorId: UNBOUND_ACTOR }, "unbound"],
    ["an unregistered actor id", { workspaceId: WS, actorId: "agent_missing" }, "unbound"],
    ["a viewer's agent", { workspaceId: WS, actorId: VIEWER_ACTOR }, "write_capable_required"],
    ["an unknown project", { workspaceId: WS, actorId: OWNER_ACTOR, projectId: UNKNOWN_PROJECT }, "workspace_project_required"],
    ["another workspace's project", { workspaceId: WS, actorId: OWNER_ACTOR, projectId: FOREIGN_PROJECT }, "workspace_project_required"],
    ["a project-bound agent in a sibling project", { workspaceId: WS, actorId: PROJECT_BOUND_ACTOR, projectId: SIBLING_PROJECT }, "target_project_required"],
    ["an owner claim that is not the acting member", { workspaceId: WS, actorId: EDITOR_ACTOR, ownerId: OWNER_USER }, "owner_claim_refused"]
  ] as const;

  it.each(CASES)("%s: the verdict is data, and the registration throws that verdict's sentence", (_label, input, refusal) => {
    const dataset = fixtureDataset();
    expect(decideTriggerRegistrationPrincipal(dataset, input)).toEqual({ refusal });
    let thrown: unknown;
    try {
      resolveTriggerRegistrationOwner(dataset, input);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error | undefined)?.message).toBe(TRIGGER_REGISTRATION_REFUSALS[refusal]);
  });

  it("covers every refusal, and pins the sentences literally", () => {
    expect(new Set(CASES.map(([, , refusal]) => refusal))).toEqual(new Set(Object.keys(TRIGGER_REGISTRATION_REFUSALS)));
    expect(TRIGGER_REGISTRATION_REFUSALS).toEqual({
      unbound: UNBOUND,
      write_capable_required: NOT_WRITE_CAPABLE,
      workspace_project_required: NOT_A_WORKSPACE_PROJECT,
      target_project_required: NOT_IN_TARGET_PROJECT,
      owner_claim_refused:
        "Registering triggers does not accept a caller-supplied owner (--ownerId / ownerId): the owner is always the acting actor's workspace member."
    });
  });

  it.each([
    ["the owner's agent", { workspaceId: WS, actorId: OWNER_ACTOR }, { ownerId: OWNER_USER, actorId: OWNER_ACTOR }],
    ["an editor's agent confirming its own member", { workspaceId: WS, actorId: EDITOR_ACTOR, ownerId: EDITOR_USER }, { ownerId: EDITOR_USER, actorId: EDITOR_ACTOR }],
    ["a project-bound agent in its own project", { workspaceId: WS, actorId: PROJECT_BOUND_ACTOR, projectId: PROJECT }, { ownerId: OWNER_USER, actorId: PROJECT_BOUND_ACTOR }],
    ["the owner's verified user id", { workspaceId: WS, actorId: OWNER_USER }, { ownerId: OWNER_USER, actorId: undefined }]
  ])("resolves %s to its member, which is the owner the registration reports", (_label, input, expected) => {
    const dataset = fixtureDataset();
    expect(decideTriggerRegistrationPrincipal(dataset, input)).toEqual(expected);
    expect(resolveTriggerRegistrationOwner(dataset, input)).toBe(expected.ownerId);
  });
});
