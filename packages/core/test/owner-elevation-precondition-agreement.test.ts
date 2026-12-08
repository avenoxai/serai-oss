import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createOwnerElevationGrant, decideOwnerElevationAuthorizer, resolveOwnerElevationAuthorizer } from "../src/owner-elevation.js";
import { InMemoryHubStore } from "../src/store.js";
import { executeNative } from "../src/tool-executors/native-dispatch.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { nativeToolPrecondition } from "../src/tool-router/native-preconditions.js";
import type { HubActor, HubDataset, SeatRole } from "../src/types.js";

// The router refuses an owner-elevation grant / revoke BEFORE an approval opens
// (`nativeToolPrecondition`), and the native executor refuses it again when the approved call runs
// (`resolveOwnerElevationAuthorizer`). These two answers must be one rule. The table below runs the
// same (acting actor, typed claim) row through both and asserts they agree on the verdict AND on
// the sentence, with the two rows where pre-approval is deliberately stricter named explicitly.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const SURFACE = "codex" as const;
const OWNER_USER = "user_avenox";
const EDITOR_USER = "user_ayse";
const OWNER_ACTOR = "agent_codex";
const VIEWER_ACTOR = "agent_readonly";
const EDITOR_ACTOR = "agent_editor_fixture";
const OPERATOR_ACTOR = "agent_operator_fixture";
const ADMIN_ACTOR = "agent_admin_fixture";
const UNBOUND_ACTOR = "agent_unbound_fixture";
const DISABLED_MEMBER_ACTOR = "agent_disabled_member_fixture";
const INVITED_MEMBER_ACTOR = "agent_invited_member_fixture";
const FOREIGN_WORKSPACE_ACTOR = "agent_foreign_workspace_fixture";
const ORPHAN_WORKSPACE = "ws_orphan_fixture";
const ORPHAN_WORKSPACE_ACTOR = "agent_orphan_workspace_fixture";
const DISABLED_USER = "user_disabled_fixture";
const INVITED_USER = "user_invited_fixture";
const OUTSIDE_USER = "user_not_a_member";
const GRANT_ID = "grant_agreement_fixture";

type Field = "grantedBy" | "revokedBy";

const SENTENCES: Record<Field, { toolName: string; ownerOnly: string; claimRefused: string }> = {
  grantedBy: {
    toolName: "hub.grant_owner_elevation",
    ownerOnly: "Granting owner elevation requires the workspace owner; an agent cannot self-grant.",
    claimRefused:
      "Granting owner elevation does not accept a caller-supplied authorizer (grantedBy): the authorizer is always the acting principal's workspace member, who must be the workspace owner."
  },
  revokedBy: {
    toolName: "hub.revoke_owner_elevation",
    ownerOnly: "Revoking owner elevation requires the workspace owner.",
    claimRefused:
      "Revoking owner elevation does not accept a caller-supplied authorizer (revokedBy): the authorizer is always the acting principal's workspace member, who must be the workspace owner."
  }
};
const FIELDS: Field[] = ["grantedBy", "revokedBy"];

function addMember(dataset: HubDataset, userId: string, role: SeatRole, status: "active" | "invited" | "disabled" = "active"): void {
  const template = dataset.members.find((member) => member.userId === EDITOR_USER);
  if (!template) throw new Error("demo dataset lost its editor member fixture");
  dataset.members.push({ ...template, id: `member_${userId}`, userId, role, status });
}

function addActor(dataset: HubDataset, id: string, ownerId: string, workspaceId = WS): void {
  const template = dataset.actors.find((actor) => actor.id === OWNER_ACTOR);
  if (!template) throw new Error("demo dataset lost its owner-held actor fixture");
  dataset.actors.push({ ...template, id, ownerId, workspaceId } as HubActor);
}

/** Fresh demo dataset with one agent per seat shape, plus one active grant to revoke. */
function fixtureDataset(): HubDataset {
  const dataset = createDemoDataset();
  addMember(dataset, "user_operator_fixture", "operator");
  addMember(dataset, "user_admin_fixture", "admin");
  // Seats that held admin once: the role alone must not count when the member is not active.
  addMember(dataset, DISABLED_USER, "admin", "disabled");
  addMember(dataset, INVITED_USER, "admin", "invited");
  addActor(dataset, EDITOR_ACTOR, EDITOR_USER);
  addActor(dataset, OPERATOR_ACTOR, "user_operator_fixture");
  addActor(dataset, ADMIN_ACTOR, "user_admin_fixture");
  addActor(dataset, UNBOUND_ACTOR, OUTSIDE_USER);
  addActor(dataset, DISABLED_MEMBER_ACTOR, DISABLED_USER);
  addActor(dataset, INVITED_MEMBER_ACTOR, INVITED_USER);
  // Held by the owner's user id, but an identity of a different workspace.
  addActor(dataset, FOREIGN_WORKSPACE_ACTOR, OWNER_USER, "ws_other_fixture");
  // An identity whose workspace row does not exist: the resolver's sentence for it names the id.
  addActor(dataset, ORPHAN_WORKSPACE_ACTOR, OWNER_USER, ORPHAN_WORKSPACE);
  const { grant } = createOwnerElevationGrant({
    dataset,
    workspaceId: WS,
    actorId: OWNER_ACTOR,
    tier: "build",
    principalId: OWNER_USER
  });
  dataset.ownerElevationGrants.push({ ...grant, id: GRANT_ID });
  return dataset;
}

function toolInputFor(field: Field, claim: unknown, withClaim: boolean): Record<string, unknown> {
  const base = field === "grantedBy" ? { targetActorId: OWNER_ACTOR, tier: "build" } : { grantId: GRANT_ID };
  return withClaim ? { ...base, [field]: claim } : base;
}

type Verdict = { allowed: true } | { allowed: false; reason: string };

function preApproval(dataset: HubDataset, field: Field, actorId: string | undefined, toolInput: unknown, workspaceId = WS): Verdict {
  const refusal = nativeToolPrecondition(dataset, { toolName: SENTENCES[field].toolName, workspaceId, projectId: PROJECT, actorId, toolInput });
  return refusal ? { allowed: false, reason: refusal.reason } : { allowed: true };
}

/** The real execution step: the native executor the router runs once a call is approved. */
async function execution(field: Field, actorId: string | undefined, toolInput: unknown, workspaceId = WS): Promise<Verdict> {
  const dataset = fixtureDataset();
  const store = new InMemoryHubStore(dataset);
  const tool = dataset.tools.find((item) => item.name === SENTENCES[field].toolName);
  if (!tool) throw new Error(`demo catalog lost ${SENTENCES[field].toolName}`);
  try {
    await executeNative({
      dataset: store.snapshot(),
      store,
      workspaceId,
      projectId: PROJECT,
      actorId: actorId as string,
      surface: SURFACE,
      tool,
      toolInput,
      executorBackend: "direct"
    });
    return { allowed: true };
  } catch (error) {
    return { allowed: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

const ACTOR_ROWS: Array<[label: string, actorId: string | undefined, isOwnerMember: boolean]> = [
  ["the owner's agent", OWNER_ACTOR, true],
  ["an admin's agent", ADMIN_ACTOR, false],
  ["an editor's agent", EDITOR_ACTOR, false],
  ["an operator's agent", OPERATOR_ACTOR, false],
  ["a viewer's agent", VIEWER_ACTOR, false],
  ["an agent whose holder is not a member", UNBOUND_ACTOR, false],
  ["an agent whose holder's seat is disabled", DISABLED_MEMBER_ACTOR, false],
  ["an agent whose holder is only invited", INVITED_MEMBER_ACTOR, false],
  ["an agent of another workspace held by the owner's user id", FOREIGN_WORKSPACE_ACTOR, false],
  ["an actor id that is not registered", "agent_missing", false],
  ["no actor", undefined, false]
];

const CLAIM_ROWS: Array<[label: string, withClaim: boolean, claim: unknown, matchesOwner: boolean]> = [
  ["no claim", false, undefined, true],
  ["the owner's id (matching claim)", true, OWNER_USER, true],
  ["another member's id", true, EDITOR_USER, false],
  ["a user outside the workspace", true, OUTSIDE_USER, false],
  ["the owner's id with a leading space", true, ` ${OWNER_USER}`, false],
  ["the acting agent's own id", true, OWNER_ACTOR, false],
  ["the disabled member's id", true, DISABLED_USER, false],
  // Not a string: the executor's field parser drops it, and the input schema refuses it on the route.
  ["a number", true, 42, true],
  ["null", true, null, true]
];

const TABLE = FIELDS.flatMap((field) =>
  ACTOR_ROWS.flatMap(([actorLabel, actorId, isOwnerMember]) =>
    CLAIM_ROWS.map(([claimLabel, withClaim, claim, matchesOwner]) => ({
      field,
      label: `${SENTENCES[field].toolName}: ${actorLabel}, ${claimLabel}`,
      actorId,
      toolInput: toolInputFor(field, claim, withClaim),
      expected: (isOwnerMember
        ? matchesOwner ? { allowed: true } : { allowed: false, reason: SENTENCES[field].claimRefused }
        : { allowed: false, reason: SENTENCES[field].ownerOnly }) as Verdict
    }))
  )
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-04T00:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("owner elevation: pre-approval and execution are one rule", () => {
  it("covers every actor kind against every claim shape, for both tools", () => {
    expect(TABLE).toHaveLength(FIELDS.length * ACTOR_ROWS.length * CLAIM_ROWS.length);
    expect(TABLE.filter((row) => row.expected.allowed).length).toBe(FIELDS.length * 4);
  });

  it.each(TABLE)("$label", async ({ field, actorId, toolInput, expected }) => {
    const before = preApproval(fixtureDataset(), field, actorId, toolInput);
    const atExecution = await execution(field, actorId, toolInput);

    // The execution sentence for a missing actor ("requires an acting principal.") is the one
    // resolver throw outside the two authority sentences; pre-approval folds it into owner-only.
    const executionVerdict: Verdict = atExecution.allowed || actorId !== undefined
      ? atExecution
      : { allowed: false, reason: SENTENCES[field].ownerOnly };
    if (actorId === undefined) {
      expect(atExecution).toEqual({ allowed: false, reason: `${field === "grantedBy" ? "Granting" : "Revoking"} owner elevation requires an acting principal.` });
    }

    expect(before).toEqual(executionVerdict);
    expect(before).toEqual(expected);
  });
});

describe("decideOwnerElevationAuthorizer: the decision the resolver throws from", () => {
  it.each(FIELDS)("%s: each refusal code is the resolver's own sentence, and an accepted decision is its return value", (field) => {
    const dataset = fixtureDataset();
    const action = field === "grantedBy" ? "Granting" : "Revoking";
    const rows: Array<[input: { workspaceId: string; principalId?: string; claimed?: string }, refusal: string, sentence: string]> = [
      [{ workspaceId: "ws_unknown", principalId: OWNER_ACTOR }, "unknown_workspace", `${action} owner elevation requires a known workspace: ws_unknown`],
      [{ workspaceId: WS }, "no_principal", `${action} owner elevation requires an acting principal.`],
      [{ workspaceId: WS, principalId: EDITOR_ACTOR, claimed: OWNER_USER }, "owner_only", SENTENCES[field].ownerOnly],
      [{ workspaceId: WS, principalId: DISABLED_MEMBER_ACTOR }, "owner_only", SENTENCES[field].ownerOnly],
      [{ workspaceId: WS, principalId: OWNER_ACTOR, claimed: EDITOR_USER }, "claim_refused", SENTENCES[field].claimRefused],
      [{ workspaceId: WS, principalId: OWNER_USER, claimed: OUTSIDE_USER }, "claim_refused", SENTENCES[field].claimRefused]
    ];
    for (const [input, refusal, sentence] of rows) {
      expect(decideOwnerElevationAuthorizer(dataset, { ...input, field })).toEqual({ refusal });
      let thrown = "";
      try {
        resolveOwnerElevationAuthorizer(dataset, { ...input, field });
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
      }
      expect(thrown).toBe(sentence);
    }
    for (const principalId of [OWNER_ACTOR, OWNER_USER]) {
      for (const claimed of [undefined, OWNER_USER]) {
        expect(decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed, field })).toEqual({ userId: OWNER_USER });
        expect(resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed, field })).toBe(OWNER_USER);
      }
    }
  });

  it.each(FIELDS)("%s: an explicitly supplied empty or blank claim names nobody and is refused, an absent one is not", (field) => {
    const dataset = fixtureDataset();
    for (const principalId of [OWNER_ACTOR, OWNER_USER]) {
      for (const claimed of ["", " ", "\t", `${OWNER_USER} `, OWNER_USER.toUpperCase()]) {
        expect(decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed, field })).toEqual({ refusal: "claim_refused" });
        expect(() => resolveOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed, field }))
          .toThrow(SENTENCES[field].claimRefused);
      }
      // Absent stays absent: an omitted key, an explicit undefined, and a JSON null derive the owner.
      expect(decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, field })).toEqual({ userId: OWNER_USER });
      expect(decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed: undefined, field })).toEqual({ userId: OWNER_USER });
      expect(decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed: null as unknown as undefined, field }))
        .toEqual({ userId: OWNER_USER });
    }
    // Owner-only is still decided first: a non-owner learns nothing about the claim.
    for (const principalId of [EDITOR_ACTOR, EDITOR_USER, OUTSIDE_USER]) {
      expect(decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId, claimed: "", field })).toEqual({ refusal: "owner_only" });
    }
    // And the precondition, which already refused it, agrees with the decision it reads.
    expect(preApproval(dataset, field, OWNER_ACTOR, toolInputFor(field, "", true)))
      .toEqual({ allowed: false, reason: SENTENCES[field].claimRefused });
  });

  it("does not mutate the dataset it reads", () => {
    const dataset = fixtureDataset();
    const before = JSON.stringify(dataset);
    for (const field of FIELDS) {
      for (const [, actorId] of ACTOR_ROWS) {
        decideOwnerElevationAuthorizer(dataset, { workspaceId: WS, principalId: actorId, claimed: EDITOR_USER, field });
      }
    }
    expect(JSON.stringify(dataset)).toBe(before);
  });
});

describe("owner elevation: the rows where pre-approval is stricter than execution", () => {
  it.each(FIELDS)("%s: a bare owner user id is the web session principal, never an actor on the governed route", async (field) => {
    const toolInput = toolInputFor(field, OWNER_USER, true);
    // The resolver accepts it (the web DAO passes the verified session user id as the principal).
    expect(resolveOwnerElevationAuthorizer(fixtureDataset(), { workspaceId: WS, principalId: OWNER_USER, claimed: OWNER_USER, field })).toBe(OWNER_USER);
    expect(await execution(field, OWNER_USER, toolInput)).toEqual({ allowed: true });
    expect(preApproval(fixtureDataset(), field, OWNER_USER, toolInput)).toEqual({ allowed: false, reason: SENTENCES[field].ownerOnly });
    // A non-owner member's bare user id is refused by both.
    expect(preApproval(fixtureDataset(), field, EDITOR_USER, toolInput)).toEqual({ allowed: false, reason: SENTENCES[field].ownerOnly });
    expect(await execution(field, EDITOR_USER, toolInput)).toEqual({ allowed: false, reason: SENTENCES[field].ownerOnly });
  });

  it.each(FIELDS)("%s: an empty typed claim is still a claim that names nobody", async (field) => {
    const toolInput = toolInputFor(field, "", true);
    // The executor's field parser reads "" as absent, so execution derives the owner and runs.
    expect(await execution(field, OWNER_ACTOR, toolInput)).toEqual({ allowed: true });
    expect(preApproval(fixtureDataset(), field, OWNER_ACTOR, toolInput)).toEqual({ allowed: false, reason: SENTENCES[field].claimRefused });
    // Owner-only is decided first: a non-owner learns nothing about the claim.
    expect(preApproval(fixtureDataset(), field, EDITOR_ACTOR, toolInput)).toEqual({ allowed: false, reason: SENTENCES[field].ownerOnly });
  });
});

describe("owner elevation: only fixed sentences reach the refusal", () => {
  it.each(FIELDS)("%s: every refusal is one of the two fixed sentences, whatever the caller typed", (field) => {
    const dataset = fixtureDataset();
    const allowed = [SENTENCES[field].ownerOnly, SENTENCES[field].claimRefused];
    const typed = [OWNER_USER, EDITOR_USER, OUTSIDE_USER, "", " ", "caller text with user_avenox in it", "x".repeat(4096), 42, null, {}, []];
    const reasons = new Set<string>();
    for (const [, actorId] of [...ACTOR_ROWS, ["bare owner id", OWNER_USER, false] as const, ["orphan", ORPHAN_WORKSPACE_ACTOR, false] as const]) {
      for (const claim of typed) {
        for (const workspaceId of [WS, ORPHAN_WORKSPACE, "ws_unknown"]) {
          const verdict = preApproval(dataset, field, actorId, toolInputFor(field, claim, true), workspaceId);
          if (!verdict.allowed) reasons.add(verdict.reason);
        }
      }
    }
    expect([...reasons].sort()).toEqual([...allowed].sort());
  });

  it.each(FIELDS)("%s: a workspace id the resolver would name in its sentence never reaches the reason", (field) => {
    const dataset = fixtureDataset();
    // The resolver itself names the workspace id for an identity whose workspace row is gone.
    expect(() => resolveOwnerElevationAuthorizer(dataset, { workspaceId: ORPHAN_WORKSPACE, principalId: ORPHAN_WORKSPACE_ACTOR, field }))
      .toThrow(new RegExp(`requires a known workspace: ${ORPHAN_WORKSPACE}$`));
    const verdict = preApproval(dataset, field, ORPHAN_WORKSPACE_ACTOR, toolInputFor(field, OWNER_USER, true), ORPHAN_WORKSPACE);
    expect(verdict).toEqual({ allowed: false, reason: SENTENCES[field].ownerOnly });
  });

  it.each(FIELDS)("%s: toolInput that is not an object carries no claim", (field) => {
    for (const toolInput of [undefined, null, "grantedBy", 7, [OWNER_USER], [{ [field]: EDITOR_USER }]]) {
      expect(preApproval(fixtureDataset(), field, OWNER_ACTOR, toolInput)).toEqual({ allowed: true });
      expect(preApproval(fixtureDataset(), field, EDITOR_ACTOR, toolInput)).toEqual({ allowed: false, reason: SENTENCES[field].ownerOnly });
    }
  });
});

describe("owner elevation through the router: a foreign claim by the owner's own agent", () => {
  it.each(FIELDS)("%s: blocked before approval with the claim sentence, one blocked receipt, nothing written", async (field) => {
    const store = new InMemoryHubStore(fixtureDataset());
    const before = store.snapshot();
    const counts = { approvals: before.approvals.length, receipts: before.receipts.length, grants: before.ownerElevationGrants.length };

    const result = await invokeToolThroughHub({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      surface: SURFACE,
      sessionId: "session_elevation_agreement",
      toolName: SENTENCES[field].toolName,
      toolInput: toolInputFor(field, EDITOR_USER, true)
    });

    const after = store.snapshot();
    expect(result.decision).toBe("blocked");
    expect(result.reason).toBe(SENTENCES[field].claimRefused);
    expect(result.approval).toBeUndefined();
    expect(after.approvals).toHaveLength(counts.approvals);
    expect(after.ownerElevationGrants).toHaveLength(counts.grants);
    expect(after.ownerElevationGrants.find((grant) => grant.id === GRANT_ID)?.status).toBe("active");
    const written = after.receipts.slice(counts.receipts);
    expect(written).toHaveLength(1);
    expect(written[0]?.status).toBe("blocked");
    expect(written[0]?.metadata?.blockCode).toBe("native_precondition_refused");
    // The typed member id rides the hashed input only, never the receipt's readable fields.
    expect(JSON.stringify({ reason: result.reason, metadata: written[0]?.metadata })).not.toContain(EDITOR_USER);
  });
});
