import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  createOwnerElevationGrant,
  resolveOwnerElevationAuthorizer,
  revokeOwnerElevationGrant
} from "../src/owner-elevation.js";
import { InMemoryHubStore } from "../src/store.js";
import { executeGovernedTool } from "../src/tool-executors.js";
import type { HubActor, HubDataset, OwnerElevationGrant, SeatRole } from "../src/types.js";

// The grantor / revoker recorded on an owner-elevation grant is the workspace member behind the
// ACTING principal, and that member must be the workspace owner. `grantedBy` / `revokedBy` in a
// tool input are a confirmation only: typing the owner's user id proves nothing. These cases run
// the native executor directly (no approval is opened) because the execution-time rule is what
// must hold whatever the router decided before it.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_USER = "user_avenox";
const EDITOR_USER = "user_ayse";
const OWNER_ACTOR = "agent_codex"; // owned by OWNER_USER
const OTHER_OWNER_ACTOR = "agent_hermes"; // owned by OWNER_USER
const VIEWER_ACTOR = "agent_readonly"; // owned by user_reader (viewer)
const EDITOR_ACTOR = "agent_editor_fixture";
const ADMIN_ACTOR = "agent_admin_fixture";
const OPERATOR_ACTOR = "agent_operator_fixture";
const DISABLED_ACTOR = "agent_disabled_fixture";
const INVITED_ACTOR = "agent_invited_fixture";
const UNBOUND_ACTOR = "agent_unbound_fixture";
const FOREIGN_WS_ACTOR = "agent_other_workspace_fixture";

const OWNER_ONLY_GRANT = /Granting owner elevation requires the workspace owner; an agent cannot self-grant\./;
const OWNER_ONLY_REVOKE = /Revoking owner elevation requires the workspace owner\./;
const CLAIMED_GRANTED_BY = /does not accept a caller-supplied authorizer \(grantedBy\)/;
const CLAIMED_REVOKED_BY = /does not accept a caller-supplied authorizer \(revokedBy\)/;

function addActor(dataset: HubDataset, id: string, ownerId: string, workspaceId = WS): void {
  const template = dataset.actors.find((actor) => actor.id === OWNER_ACTOR);
  if (!template) throw new Error("demo dataset lost its owner-held actor fixture");
  dataset.actors.push({ ...template, id, ownerId, workspaceId } as HubActor);
}

function addMember(dataset: HubDataset, userId: string, role: SeatRole, status: string): void {
  const template = dataset.members.find((member) => member.workspaceId === WS && member.userId === EDITOR_USER);
  if (!template) throw new Error("demo dataset lost its editor member fixture");
  dataset.members.push({ ...template, id: `member_${userId}`, userId, role, status } as (typeof dataset.members)[number]);
}

function fixtureDataset(): HubDataset {
  const dataset = createDemoDataset();
  addActor(dataset, EDITOR_ACTOR, EDITOR_USER);
  addMember(dataset, "user_admin_fixture", "admin", "active");
  addActor(dataset, ADMIN_ACTOR, "user_admin_fixture");
  addMember(dataset, "user_operator_fixture", "operator", "active");
  addActor(dataset, OPERATOR_ACTOR, "user_operator_fixture");
  addMember(dataset, "user_disabled_fixture", "admin", "disabled");
  addActor(dataset, DISABLED_ACTOR, "user_disabled_fixture");
  addMember(dataset, "user_invited_fixture", "admin", "invited");
  addActor(dataset, INVITED_ACTOR, "user_invited_fixture");
  addActor(dataset, UNBOUND_ACTOR, "user_not_a_member");
  // An identity of ANOTHER workspace, held there by the same human who owns this one.
  addActor(dataset, FOREIGN_WS_ACTOR, OWNER_USER, "ws_other_fixture");
  return dataset;
}

function liveGrant(dataset: HubDataset): OwnerElevationGrant {
  const grant: OwnerElevationGrant = {
    id: "grant_live_fixture",
    workspaceId: WS,
    actorId: OWNER_ACTOR,
    ownerId: OWNER_USER,
    tier: "root",
    status: "active",
    grantedBy: OWNER_USER,
    grantedAt: "2026-06-01T00:00:00.000Z",
    sourceReceiptIds: []
  };
  dataset.ownerElevationGrants.push(grant);
  return grant;
}

async function runNative(
  store: InMemoryHubStore,
  actorId: string,
  toolName: "hub.grant_owner_elevation" | "hub.revoke_owner_elevation",
  toolInput: Record<string, unknown>
) {
  const dataset = store.snapshot();
  const tool = dataset.tools.find((item) => item.name === toolName);
  if (!tool) throw new Error(`demo catalog lost ${toolName}`);
  return executeGovernedTool({
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: "codex",
    sessionId: "session_elevation_authorizer",
    dataset,
    store,
    tool,
    toolInput,
    executorBackend: "direct"
  });
}

const NON_OWNER_PRINCIPALS: Array<[string, string]> = [
  ["an editor's agent", EDITOR_ACTOR],
  ["an admin's agent", ADMIN_ACTOR],
  ["an operator's agent", OPERATOR_ACTOR],
  ["a viewer's agent", VIEWER_ACTOR],
  ["a disabled member's agent", DISABLED_ACTOR],
  ["an invited member's agent", INVITED_ACTOR],
  ["an agent whose holder is not a member", UNBOUND_ACTOR],
  ["an agent of another workspace", FOREIGN_WS_ACTOR]
];

describe("hub.grant_owner_elevation at the native executor", () => {
  it.each(NON_OWNER_PRINCIPALS)("refuses %s that types the owner's user id as grantedBy", async (_label, actorId) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = store.snapshot();

    const result = await runNative(store, actorId, "hub.grant_owner_elevation", {
      targetActorId: OWNER_ACTOR,
      tier: "root",
      grantedBy: OWNER_USER
    });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(OWNER_ONLY_GRANT);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(before.ownerElevationGrants.length);
    expect(store.snapshot().receipts).toHaveLength(before.receipts.length);
  });

  it.each(NON_OWNER_PRINCIPALS)("refuses %s that omits grantedBy", async (_label, actorId) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = store.snapshot();

    const result = await runNative(store, actorId, "hub.grant_owner_elevation", { targetActorId: OWNER_ACTOR, tier: "root" });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(OWNER_ONLY_GRANT);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(before.ownerElevationGrants.length);
    expect(store.snapshot().receipts).toHaveLength(before.receipts.length);
  });

  it("accepts the owner's agent with no grantedBy and stores the owner as the grantor", async () => {
    const store = new InMemoryHubStore(fixtureDataset());

    const result = await runNative(store, OTHER_OWNER_ACTOR, "hub.grant_owner_elevation", { targetActorId: OWNER_ACTOR, tier: "admin" });

    expect(result.outcome).toBe("executed");
    const grants = store.snapshot().ownerElevationGrants.filter((grant) => grant.actorId === OWNER_ACTOR);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ tier: "admin", status: "active", grantedBy: OWNER_USER, ownerId: OWNER_USER });
  });

  it("accepts the owner's agent confirming grantedBy with the owner's user id", async () => {
    const store = new InMemoryHubStore(fixtureDataset());

    const result = await runNative(store, OTHER_OWNER_ACTOR, "hub.grant_owner_elevation", {
      targetActorId: OWNER_ACTOR,
      tier: "build",
      grantedBy: OWNER_USER
    });

    expect(result.outcome).toBe("executed");
    expect(store.snapshot().ownerElevationGrants.at(-1)).toMatchObject({ actorId: OWNER_ACTOR, grantedBy: OWNER_USER });
  });

  it("refuses the owner's agent naming someone else as grantedBy, naming the field and not the ids", async () => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = store.snapshot();

    const result = await runNative(store, OTHER_OWNER_ACTOR, "hub.grant_owner_elevation", {
      targetActorId: OWNER_ACTOR,
      tier: "build",
      grantedBy: EDITOR_USER
    });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(CLAIMED_GRANTED_BY);
    expect(result.error).not.toContain(EDITOR_USER);
    expect(result.error).not.toContain(OWNER_USER);
    expect(store.snapshot().ownerElevationGrants).toHaveLength(before.ownerElevationGrants.length);
    expect(store.snapshot().receipts).toHaveLength(before.receipts.length);
  });

  // OPERATOR QUESTION (not decided here): the owner's OWN agent resolves to the owner, so it can
  // request a grant for itself; a human approval at the router is then the only gate. This pins
  // what the derivation does today so a later rule (e.g. "a grant needs a verified human subject")
  // changes it on purpose.
  it("resolves the owner's own agent to the owner, so a self-targeted grant is not refused at execution", async () => {
    const store = new InMemoryHubStore(fixtureDataset());

    const result = await runNative(store, OWNER_ACTOR, "hub.grant_owner_elevation", { tier: "build" });

    expect(result.outcome).toBe("executed");
    expect(store.snapshot().ownerElevationGrants.at(-1)).toMatchObject({ actorId: OWNER_ACTOR, grantedBy: OWNER_USER });
  });
});

describe("hub.revoke_owner_elevation at the native executor", () => {
  it.each(NON_OWNER_PRINCIPALS)("refuses %s that types the owner's user id as revokedBy", async (_label, actorId) => {
    const dataset = fixtureDataset();
    const grant = liveGrant(dataset);
    const store = new InMemoryHubStore(dataset);
    const receiptsBefore = store.snapshot().receipts.length;

    const result = await runNative(store, actorId, "hub.revoke_owner_elevation", { grantId: grant.id, revokedBy: OWNER_USER });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(OWNER_ONLY_REVOKE);
    const stored = store.snapshot().ownerElevationGrants.filter((item) => item.id === grant.id);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: "active" });
    expect(stored[0]?.revokedBy).toBeUndefined();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("accepts the owner's agent with no revokedBy and stores the owner as the revoker", async () => {
    const dataset = fixtureDataset();
    const grant = liveGrant(dataset);
    const store = new InMemoryHubStore(dataset);

    const result = await runNative(store, OTHER_OWNER_ACTOR, "hub.revoke_owner_elevation", { grantId: grant.id });

    expect(result.outcome).toBe("executed");
    expect(store.snapshot().ownerElevationGrants.find((item) => item.id === grant.id)).toMatchObject({
      status: "revoked",
      revokedBy: OWNER_USER
    });
  });

  it("refuses the owner's agent naming someone else as revokedBy, naming the field and not the ids", async () => {
    const dataset = fixtureDataset();
    const grant = liveGrant(dataset);
    const store = new InMemoryHubStore(dataset);

    const result = await runNative(store, OTHER_OWNER_ACTOR, "hub.revoke_owner_elevation", { grantId: grant.id, revokedBy: EDITOR_USER });

    expect(result.outcome).toBe("adapter_failed");
    expect(result.error).toMatch(CLAIMED_REVOKED_BY);
    expect(result.error).not.toContain(EDITOR_USER);
    expect(result.error).not.toContain(OWNER_USER);
    expect(store.snapshot().ownerElevationGrants.find((item) => item.id === grant.id)?.status).toBe("active");
  });
});

describe("resolveOwnerElevationAuthorizer", () => {
  it("resolves an owner-held agent identity to the workspace owner", () => {
    expect(
      resolveOwnerElevationAuthorizer(fixtureDataset(), { workspaceId: WS, principalId: OWNER_ACTOR, field: "grantedBy" })
    ).toBe(OWNER_USER);
  });

  it("resolves the owner's own user id (the web session principal of a seatless owner)", () => {
    expect(
      resolveOwnerElevationAuthorizer(fixtureDataset(), { workspaceId: WS, principalId: OWNER_USER, field: "revokedBy" })
    ).toBe(OWNER_USER);
  });

  it.each([
    ["an active editor's user id", EDITOR_USER],
    ["an active admin's user id", "user_admin_fixture"],
    ["a disabled member's user id", "user_disabled_fixture"],
    ["a user outside the workspace", "user_not_a_member"],
    ...NON_OWNER_PRINCIPALS
  ])("refuses %s for both fields", (_label, principalId) => {
    const dataset = fixtureDataset();
    expect(() =>
      resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed: OWNER_USER, field: "grantedBy" })
    ).toThrow(OWNER_ONLY_GRANT);
    expect(() =>
      resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed: OWNER_USER, field: "revokedBy" })
    ).toThrow(OWNER_ONLY_REVOKE);
  });

  it.each([undefined, ""])("refuses a missing principal (%j) even when the owner id is typed", (principalId) => {
    expect(() =>
      resolveOwnerElevationAuthorizer(fixtureDataset(), { workspaceId: WS, principalId, claimed: OWNER_USER, field: "grantedBy" })
    ).toThrow(/Granting owner elevation requires an acting principal\./);
    expect(() =>
      resolveOwnerElevationAuthorizer(fixtureDataset(), { workspaceId: WS, principalId, claimed: OWNER_USER, field: "revokedBy" })
    ).toThrow(/Revoking owner elevation requires an acting principal\./);
  });

  it("refuses an unknown workspace", () => {
    expect(() =>
      resolveOwnerElevationAuthorizer(fixtureDataset(), { workspaceId: "ws_missing", principalId: OWNER_USER, field: "grantedBy" })
    ).toThrow(/requires a known workspace: ws_missing/);
  });

  it("accepts an equal claim and refuses a different one", () => {
    const dataset = fixtureDataset();
    expect(
      resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId: OWNER_ACTOR, claimed: OWNER_USER, field: "grantedBy" })
    ).toBe(OWNER_USER);
    expect(() =>
      resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId: OWNER_ACTOR, claimed: EDITOR_USER, field: "grantedBy" })
    ).toThrow(CLAIMED_GRANTED_BY);
    expect(() =>
      resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId: OWNER_USER, claimed: "user_not_a_member", field: "revokedBy" })
    ).toThrow(CLAIMED_REVOKED_BY);
  });
});

describe("pure builders derive the stored authorizer", () => {
  it("stores the resolved member when no grantedBy is supplied", () => {
    const dataset = fixtureDataset();
    const { grant, receipt } = createOwnerElevationGrant({
      dataset,
      workspaceId: WS,
      actorId: OWNER_ACTOR,
      tier: "build",
      principalId: OTHER_OWNER_ACTOR
    });
    expect(grant.grantedBy).toBe(OWNER_USER);
    expect(receipt.toolName).toBe("hub_grant_owner_elevation");
  });

  it("refuses a typed owner id from a non-owner principal before building anything", () => {
    const dataset = fixtureDataset();
    expect(() =>
      createOwnerElevationGrant({
        dataset,
        workspaceId: WS,
        actorId: OWNER_ACTOR,
        tier: "root",
        principalId: EDITOR_ACTOR,
        grantedBy: OWNER_USER
      })
    ).toThrow(OWNER_ONLY_GRANT);
    const grant = liveGrant(dataset);
    expect(() =>
      revokeOwnerElevationGrant({ dataset, workspaceId: WS, grant, principalId: EDITOR_ACTOR, revokedBy: OWNER_USER })
    ).toThrow(OWNER_ONLY_REVOKE);
  });

  it("stores the resolved member as the revoker when no revokedBy is supplied", () => {
    const dataset = fixtureDataset();
    const grant = liveGrant(dataset);
    const { grant: revoked, receipt } = revokeOwnerElevationGrant({ dataset, workspaceId: WS, grant, principalId: OWNER_USER });
    expect(revoked.revokedBy).toBe(OWNER_USER);
    expect(receipt.toolName).toBe("hub_revoke_owner_elevation");
  });
});

describe("catalog rows advertise the authorizer fields as optional confirmations", () => {
  it.each([
    ["hub.grant_owner_elevation", "grantedBy"],
    ["hub.revoke_owner_elevation", "revokedBy"]
  ])("%s lists %s as an optional string", (toolName, field) => {
    const tool = createDemoDataset().tools.find((item) => item.name === toolName);
    expect((tool?.inputSchema as Record<string, unknown> | undefined)?.[field]).toBe("string?");
  });
});
