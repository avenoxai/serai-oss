import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The grantor / revoker of an owner-elevation grant is derived, never claimed (finding X-1). On
// the MCP surface without a verified hub token, typing the workspace owner's user id used to be
// accepted as proof of being the owner. Now the ACTING actor's workspace member decides, in core.
//
// The two tools publish no `actorId` input: through the dispatcher the acting actor comes from
// the verified token or the local enrollment, never from the call. These cases therefore invoke
// the REGISTERED handlers with the already-resolved caller identity (what the dispatcher hands
// them for a locally enrolled actor) and let the real governed router and store run underneath.

// The MCP runtime store is seeded from env at module initialization, so the demo backend is
// forced BEFORE server-context is imported (same contract as crew-owner-claims.test.ts).
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SERAI_HUB_TOKEN = "";
process.env.SUPABASE_JWT_SECRET = "";

const REPO_ROOT = mkdtempSync(join(tmpdir(), "serai-elevation-authorizer-"));
mkdirSync(join(REPO_ROOT, ".git"));
mkdirSync(join(REPO_ROOT, ".serai"));
writeFileSync(join(REPO_ROOT, ".serai", "config.json"), JSON.stringify({
  workspace: "ws_demo",
  project: "proj_serai",
  schemaVersion: 1
}));
process.env.SERAI_REPO_ROOT = REPO_ROOT;
process.env.SERAI_AUTH_MODE = "demo";

const { getPublishedToolDefinition, getRuntimeStore, toolLoader } =
  await import("../src/server-context.js");
const { ensureDomainModule } = await import("../src/domain-modules.js");
const runtimeStore = getRuntimeStore();

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_USER = "user_avenox";
const EDITOR_USER = "user_ayse";
const OWNER_ACTOR = "agent_codex";
const OTHER_OWNER_ACTOR = "agent_hermes";
const VIEWER_ACTOR = "agent_readonly";
const EDITOR_ACTOR = "agent_editor_elevation_fixture";

type Payload = {
  decision?: string;
  reason?: string;
  error?: string;
  approval?: { id: string };
  grant?: { id: string; actorId: string; status: string; grantedBy: string; revokedBy?: string };
};

/** One call of the registered handler; a thrown refusal is folded into the same shape. */
async function dispatch(name: string, input: Record<string, unknown>): Promise<{ text: string; payload: Payload; isError: boolean }> {
  try {
    const handler = toolLoader.getEntry(name)?.handler;
    if (!handler) throw new Error(`${name} is not registered`);
    const raw = (await handler(input as never)) as { content: Array<{ text: string }>; isError?: boolean };
    const text = raw.content[0]?.text ?? "";
    let payload: Payload = {};
    try {
      payload = JSON.parse(text) as Payload;
    } catch {
      payload = { error: text };
    }
    return { text, payload, isError: raw.isError ?? false };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { text, payload: { error: text }, isError: true };
  }
}

/** Gate -> owner approval -> resume, the way a real client completes an approval-gated call. */
async function approveAndRun(name: string, input: Record<string, unknown>) {
  const gated = await dispatch(name, input);
  if (gated.payload.decision !== "needs_approval") return gated;
  const approvalId = gated.payload.approval?.id;
  if (!approvalId) throw new Error("missing generated approval request");
  runtimeStore.decideApproval({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_ACTOR,
    approvalId,
    decision: "approved",
    decidedBy: OWNER_USER,
    reason: "approve elevation authorizer MCP contract test",
    ownerOverride: true
  });
  return dispatch(name, { ...input, approvalId });
}

const OWNER_ONLY_GRANT = /Granting owner elevation requires the workspace owner; an agent cannot self-grant\./;
const OWNER_ONLY_REVOKE = /Revoking owner elevation requires the workspace owner\./;

/** The resolved caller identity a handler receives for a locally enrolled (tokenless) actor. */
function scope(_userId: string, actorId: string) {
  return { workspaceId: WS, projectId: PROJECT, actorId };
}

function elevationApprovals() {
  return runtimeStore.snapshot().approvals.filter((approval) => /owner_elevation/.test(approval.toolName ?? ""));
}

function grants() {
  return runtimeStore.snapshot().ownerElevationGrants;
}

function pendingElevationApprovals(): number {
  return runtimeStore.snapshot().approvals.filter(
    (approval) => approval.status === "pending" && /owner_elevation/.test(approval.toolName ?? "")
  ).length;
}

function publishedRequired(name: string): string[] {
  const definition = getPublishedToolDefinition(name);
  if (!definition) throw new Error(`${name} is not published`);
  return (definition.inputSchema as { required?: string[] }).required ?? [];
}

function publishedProperties(name: string): string[] {
  const definition = getPublishedToolDefinition(name);
  if (!definition) throw new Error(`${name} is not published`);
  return Object.keys((definition.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
}

beforeAll(async () => {
  await ensureDomainModule("elevation");
  toolLoader.loadDomain("elevation");
  const template = runtimeStore.snapshot().actors.find((actor) => actor.workspaceId === WS && actor.id === OWNER_ACTOR);
  if (!template) throw new Error("demo dataset lost its owner-held actor fixture");
  runtimeStore.appendActor({ ...template, id: EDITOR_ACTOR, ownerId: EDITOR_USER });
});

afterAll(() => {
  rmSync(REPO_ROOT, { recursive: true, force: true });
});

describe("published schema", () => {
  it.each([
    ["hub_grant_owner_elevation", "grantedBy", "tier"],
    ["hub_revoke_owner_elevation", "revokedBy", "grantId"]
  ])("%s publishes %s as an optional confirmation", (name, field, requiredField) => {
    expect(publishedProperties(name)).toContain(field);
    expect(publishedRequired(name)).not.toContain(field);
    expect(publishedRequired(name)).toContain(requiredField);
  });

  it.each(["hub_grant_owner_elevation", "hub_revoke_owner_elevation"])(
    "%s no longer describes the authorizer as a field the caller must supply",
    (name) => {
      const description = getPublishedToolDefinition(name)?.description ?? "";
      expect(description).not.toMatch(/MUST be the workspace owner/);
      expect(description).toMatch(/derived from the calling identity/);
    }
  );
});

describe("hub_grant_owner_elevation / hub_revoke_owner_elevation handlers without a verified token", () => {
  it.each([
    ["an editor's agent", EDITOR_USER, EDITOR_ACTOR],
    ["a viewer's agent", "user_reader", VIEWER_ACTOR]
  ])("refuses %s that types the owner's user id, opening no approval and writing no grant", async (_label, userId, actorId) => {
    const grantsBefore = grants().length;
    const approvalsBefore = pendingElevationApprovals();

    const { text, payload } = await dispatch("hub_grant_owner_elevation", {
      ...scope(userId, actorId),
      targetActorId: OWNER_ACTOR,
      tier: "root",
      grantedBy: OWNER_USER
    });

    expect(payload.decision).not.toBe("executed");
    expect(payload.decision).not.toBe("needs_approval");
    expect(text).toMatch(OWNER_ONLY_GRANT);
    expect(grants()).toHaveLength(grantsBefore);
    expect(pendingElevationApprovals()).toBe(approvalsBefore);
  });

  it("refuses a call with no acting actor even when the owner's user id is typed", async () => {
    const grantsBefore = grants().length;
    const approvalsBefore = pendingElevationApprovals();

    const { text, payload } = await dispatch("hub_grant_owner_elevation", {
      workspaceId: WS,
      projectId: PROJECT,
      targetActorId: OWNER_ACTOR,
      tier: "root",
      grantedBy: OWNER_USER
    });

    expect(payload.decision).not.toBe("executed");
    expect(payload.decision).not.toBe("needs_approval");
    expect(text).toMatch(/Only the workspace owner can manage owner elevation\./);
    expect(grants()).toHaveLength(grantsBefore);
    expect(pendingElevationApprovals()).toBe(approvalsBefore);
  });

  it("refuses the owner's agent naming someone else as grantedBy", async () => {
    const grantsBefore = grants().length;
    const approvalsBefore = pendingElevationApprovals();

    const { text, payload } = await dispatch("hub_grant_owner_elevation", {
      ...scope(OWNER_USER, OTHER_OWNER_ACTOR),
      targetActorId: OWNER_ACTOR,
      tier: "build",
      grantedBy: EDITOR_USER
    });

    expect(payload.decision).not.toBe("executed");
    expect(text).toMatch(/does not accept a caller-supplied authorizer \(grantedBy\)/);
    expect(text).not.toContain(EDITOR_USER);
    expect(grants()).toHaveLength(grantsBefore);
    expect(pendingElevationApprovals()).toBe(approvalsBefore);
  });

  it("runs the governed call as the ACTING actor and stores the owner as grantor and revoker with no authorizer input", async () => {
    const caller = scope(OWNER_USER, OTHER_OWNER_ACTOR);
    const granted = await approveAndRun("hub_grant_owner_elevation", { ...caller, targetActorId: OWNER_ACTOR, tier: "build" });
    expect(granted.payload.decision).toBe("executed");
    expect(granted.payload.grant).toMatchObject({ actorId: OWNER_ACTOR, status: "active", grantedBy: OWNER_USER });
    const grantId = granted.payload.grant!.id;
    expect(grants().find((grant) => grant.id === grantId)).toMatchObject({ grantedBy: OWNER_USER, status: "active" });
    // The approval is attributed to who asked (the acting actor), not to the agent being elevated:
    // core derives the grantor from that actor, so it must be the real caller.
    const grantApprovals = elevationApprovals().filter((approval) => /grant_owner_elevation/.test(approval.toolName ?? ""));
    expect(grantApprovals.length).toBeGreaterThan(0);
    expect(grantApprovals.every((approval) => approval.actorId === OTHER_OWNER_ACTOR)).toBe(true);

    // A non-owner's agent cannot revoke it by typing the owner's user id.
    const refused = await dispatch("hub_revoke_owner_elevation", { ...scope(EDITOR_USER, EDITOR_ACTOR), grantId, revokedBy: OWNER_USER });
    expect(refused.payload.decision).not.toBe("executed");
    expect(refused.payload.decision).not.toBe("needs_approval");
    expect(refused.text).toMatch(OWNER_ONLY_REVOKE);
    expect(grants().find((grant) => grant.id === grantId)).toMatchObject({ status: "active" });

    const revoked = await approveAndRun("hub_revoke_owner_elevation", { ...caller, grantId });
    expect(revoked.payload.decision).toBe("executed");
    expect(grants().find((grant) => grant.id === grantId)).toMatchObject({ status: "revoked", revokedBy: OWNER_USER });
    const revokeApprovals = elevationApprovals().filter((approval) => /revoke_owner_elevation/.test(approval.toolName ?? ""));
    expect(revokeApprovals.length).toBeGreaterThan(0);
    expect(revokeApprovals.every((approval) => approval.actorId === OTHER_OWNER_ACTOR)).toBe(true);
  });
});
