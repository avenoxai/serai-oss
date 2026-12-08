import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "@serai/core";

// Owner and authorizer fields are derived, never claimed (docs/ARCHITECTURE.md, "Identity and
// approval authority boundary"). Core resolves a seat binding's `boundBy` / `revokedBy` and a
// trigger's owner from the acting actor's workspace member. The MCP surface must not demand a
// claim the hub fills in itself, and must not advertise an owner input it never forwards.

// The MCP runtime store is seeded from env at module initialization, so the demo backend is
// forced BEFORE server-context is imported (same contract as skills-verbs.test.ts).
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

// The real dispatcher is repo-scoped on a filesystem surface: bind a throwaway root to the demo
// scope so the lane's own worktree binding stays out of the test.
const REPO_ROOT = mkdtempSync(join(tmpdir(), "serai-crew-owner-claims-"));
mkdirSync(join(REPO_ROOT, ".git"));
mkdirSync(join(REPO_ROOT, ".serai"));
writeFileSync(join(REPO_ROOT, ".serai", "config.json"), JSON.stringify({
  workspace: "ws_demo",
  project: "proj_serai",
  schemaVersion: 1
}));
process.env.SERAI_REPO_ROOT = REPO_ROOT;
process.env.SERAI_AUTH_MODE = "demo";

const { dispatchActiveToolCall, getPublishedToolDefinition, getRuntimeStore, toolLoader } =
  await import("../src/server-context.js");
const { ensureDomainModule } = await import("../src/domain-modules.js");
const runtimeStore = getRuntimeStore();

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

type Governed = {
  decision?: string;
  reason?: string;
  error?: string;
  approval?: { id: string };
  registration?: { id: string; boundBy?: string; revokedBy?: string; status: string; seatProfileId: string };
  receipt?: { status: string };
};

type ToolResponse = { content: Array<{ text: string }>; isError?: boolean };

async function dispatch(name: string, input: Record<string, unknown>): Promise<{ raw: ToolResponse; payload: Governed }> {
  const raw = (await dispatchActiveToolCall(name, input)) as ToolResponse;
  return { raw, payload: JSON.parse(raw.content[0]!.text) as Governed };
}

/** Gate -> owner approval -> resume, the way a real client completes a write-risk governed call. */
async function approveAndRun(name: string, input: Record<string, unknown>): Promise<{ raw: ToolResponse; payload: Governed }> {
  const gated = await dispatch(name, input);
  if (gated.payload.decision !== "needs_approval") return gated;
  const approvalId = gated.payload.approval?.id;
  if (!approvalId) throw new Error("missing generated approval request");
  runtimeStore.decideApproval({
    ...SCOPE,
    approvalId,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve owner-claims MCP contract test",
    ownerOverride: true
  });
  return dispatch(name, { ...input, approvalId });
}

function actingMemberUserId(): string {
  const data = runtimeStore.snapshot();
  const actor = data.actors.find((item) => item.workspaceId === SCOPE.workspaceId && item.id === SCOPE.actorId);
  if (!actor) throw new Error(`demo dataset is missing ${SCOPE.actorId}`);
  return actor.ownerId;
}

function foreignMemberUserId(): string {
  const own = actingMemberUserId();
  const other = runtimeStore.snapshot().members.find(
    (member) => member.workspaceId === SCOPE.workspaceId && member.status === "active" && member.userId !== own
  );
  if (!other?.userId) throw new Error("demo dataset has no second active workspace member");
  return other.userId;
}

function unboundSeatProfileId(sessionId: string): string {
  const data = runtimeStore.snapshot();
  const seat = data.seatProfiles.find(
    (profile) =>
      profile.workspaceId === SCOPE.workspaceId &&
      profile.status === "active" &&
      (!profile.projectId || profile.projectId === SCOPE.projectId) &&
      !data.agentRegistrations.some(
        (reg) => reg.actorId === SCOPE.actorId && reg.seatProfileId === profile.id && reg.sessionId === sessionId
      )
  );
  if (!seat) throw new Error("demo dataset has no bindable seat profile");
  return seat.id;
}

function activeRegistrationId(excluding: ReadonlySet<string> = new Set()): string {
  const registration = runtimeStore.snapshot().agentRegistrations.find(
    (reg) => reg.workspaceId === SCOPE.workspaceId && reg.status === "active" && !excluding.has(reg.id)
  );
  if (!registration) throw new Error("demo dataset has no active agent registration");
  return registration.id;
}

function publishedProperties(name: string): Record<string, unknown> {
  const definition = getPublishedToolDefinition(name);
  if (!definition) throw new Error(`${name} is not published`);
  const schema = definition.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  return schema.properties ?? {};
}

function publishedRequired(name: string): string[] {
  const definition = getPublishedToolDefinition(name);
  if (!definition) throw new Error(`${name} is not published`);
  return (definition.inputSchema as { required?: string[] }).required ?? [];
}

beforeAll(async () => {
  await ensureDomainModule("crew");
  await ensureDomainModule("agents");
  toolLoader.loadDomain("agents");
  await ensureDomainModule("triggers");
  toolLoader.loadDomain("crew");
  toolLoader.loadDomain("triggers");
});

afterAll(() => {
  rmSync(REPO_ROOT, { recursive: true, force: true });
});

describe("hub_bind_agent_to_seat authorizer", () => {
  it("publishes the expiry timestamp contract", () => {
    expect(toolLoader.getEntry("hub_bind_agent_to_seat")?.description).toMatch(
      /expiresAt must be an ISO-8601 timestamp with a zone/
    );
  });

  it("publishes boundBy as an optional confirmation, not a required claim", () => {
    expect(Object.keys(publishedProperties("hub_bind_agent_to_seat"))).toContain("boundBy");
    expect(publishedRequired("hub_bind_agent_to_seat")).not.toContain("boundBy");
    expect(publishedRequired("hub_bind_agent_to_seat")).toContain("seatProfileId");
  });

  it("executes without boundBy and stores the caller's own member as the authorizer", async () => {
    const sessionId = "session_w8_bind_derived";
    const seatProfileId = unboundSeatProfileId(sessionId);
    const { raw, payload } = await approveAndRun("hub_bind_agent_to_seat", { ...SCOPE, seatProfileId, sessionId });

    expect(raw.isError ?? false).toBe(false);
    expect(payload.decision).toBe("executed");
    expect(payload.registration?.status).toBe("active");
    expect(payload.registration?.boundBy).toBe(actingMemberUserId());
    const stored = runtimeStore.snapshot().agentRegistrations.find((reg) => reg.id === payload.registration?.id);
    expect(stored?.boundBy).toBe(actingMemberUserId());
    expect(stored?.seatProfileId).toBe(seatProfileId);
  });

  it("accepts boundBy when it names the caller's own member", async () => {
    const sessionId = "session_w8_bind_confirmed";
    const seatProfileId = unboundSeatProfileId(sessionId);
    const { payload } = await approveAndRun("hub_bind_agent_to_seat", {
      ...SCOPE,
      seatProfileId,
      sessionId,
      boundBy: actingMemberUserId()
    });
    expect(payload.decision).toBe("executed");
    expect(payload.registration?.boundBy).toBe(actingMemberUserId());
  });

  it("refuses a boundBy naming another member and writes no registration", async () => {
    const sessionId = "session_w8_bind_foreign";
    const seatProfileId = unboundSeatProfileId(sessionId);
    const foreign = foreignMemberUserId();
    const before = runtimeStore.snapshot().agentRegistrations.length;

    const { payload } = await approveAndRun("hub_bind_agent_to_seat", { ...SCOPE, seatProfileId, sessionId, boundBy: foreign });

    expect(payload.decision).not.toBe("executed");
    expect(payload.registration).toBeUndefined();
    expect(JSON.stringify(payload)).toMatch(/does not accept a caller-supplied authorizer/);
    const after = runtimeStore.snapshot().agentRegistrations;
    expect(after).toHaveLength(before);
    expect(after.some((reg) => reg.sessionId === sessionId)).toBe(false);
    expect(after.some((reg) => reg.boundBy === foreign && reg.sessionId === sessionId)).toBe(false);
  });
});

describe("hub_revoke_agent_registration authorizer", () => {
  it("publishes revokedBy as an optional confirmation, not a required claim", () => {
    expect(Object.keys(publishedProperties("hub_revoke_agent_registration"))).toContain("revokedBy");
    expect(publishedRequired("hub_revoke_agent_registration")).not.toContain("revokedBy");
    expect(publishedRequired("hub_revoke_agent_registration")).toContain("registrationId");
  });

  it("refuses a revokedBy naming another member and leaves the registration active", async () => {
    const registrationId = activeRegistrationId();
    const { payload } = await approveAndRun("hub_revoke_agent_registration", {
      ...SCOPE,
      registrationId,
      revokedBy: foreignMemberUserId(),
      reason: "foreign authorizer must be refused"
    });

    expect(payload.decision).not.toBe("executed");
    expect(JSON.stringify(payload)).toMatch(/does not accept a caller-supplied authorizer/);
    const stored = runtimeStore.snapshot().agentRegistrations.find((reg) => reg.id === registrationId);
    expect(stored?.status).toBe("active");
    expect(stored?.revokedBy).toBeUndefined();
  });

  it("executes without revokedBy and stores the caller's own member as the revoker", async () => {
    const registrationId = activeRegistrationId();
    const { raw, payload } = await approveAndRun("hub_revoke_agent_registration", {
      ...SCOPE,
      registrationId,
      reason: "derived revoker"
    });

    expect(raw.isError ?? false).toBe(false);
    expect(payload.decision).toBe("executed");
    const stored = runtimeStore.snapshot().agentRegistrations.find((reg) => reg.id === registrationId);
    expect(stored?.status).toBe("revoked");
    expect(stored?.revokedBy).toBe(actingMemberUserId());
  });
});

describe("hub_register_trigger owner", () => {
  it("does not advertise an ownerId input", () => {
    const properties = Object.keys(publishedProperties("hub_register_trigger"));
    expect(properties).toContain("sourceProvider");
    expect(properties).not.toContain("ownerId");
  });

  it("declares no ownerId in the tool source and forwards none to the governed tool", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/tools/triggers.ts", import.meta.url)), "utf8");
    const block = source.match(/registerTool\(\s*"hub_register_trigger",[\s\S]*?\n\);/)?.[0] ?? "";
    expect(block).toContain('invokeGovernedMcpTool({ ...input, ...auth }, "hub.register_trigger"');
    expect(block).not.toMatch(/\bownerId\b/);
  });

  it("stores the caller's own member as owner and refuses a caller-supplied ownerId as an unknown field", async () => {
    const base = {
      ...SCOPE,
      kind: "webhook",
      managedBy: "code",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened"
    };
    const { payload } = await approveAndRun("hub_register_trigger", { ...base, name: "w8-owner-derived" });
    expect(payload.decision).toBe("executed");
    const stored = runtimeStore.snapshot().triggerRegistrations.find((trigger) => trigger.name === "w8-owner-derived");
    expect(stored?.ownerId).toBe(actingMemberUserId());

    // A supplied ownerId can never reach the stored row: the handler does not forward it, so
    // whatever the transport does with the extra key, the owner is still the acting member.
    const foreign = foreignMemberUserId();
    const claimed = await approveAndRun("hub_register_trigger", { ...base, name: "w8-owner-claimed", ownerId: foreign });
    const claimedRow = runtimeStore.snapshot().triggerRegistrations.find((trigger) => trigger.name === "w8-owner-claimed");
    if (claimed.payload.decision === "executed") {
      expect(claimedRow?.ownerId).toBe(actingMemberUserId());
    } else {
      expect(claimedRow).toBeUndefined();
    }
    expect(runtimeStore.snapshot().triggerRegistrations.some((trigger) => trigger.ownerId === foreign && trigger.name.startsWith("w8-owner-"))).toBe(false);
  });
});

describe("hub_list_seat_templates page size", () => {
  it.each([0, -1, 1.5, 1001, "7", null])("rejects invalid limit %j", async (limit) => {
    const result = await dispatch("hub_list_seat_templates", { ...SCOPE, limit });
    expect(result.raw.isError).toBe(true);
  });

  it("caps the list at the /api/positions default and maximum", async () => {
    for (let index = 0; index < 1005; index += 1) {
      runtimeStore.createSeatTemplate({
        workspaceId: SCOPE.workspaceId,
        actorId: SCOPE.actorId,
        key: `page-size-${index}`,
        label: `Page Size ${index}`,
        baseRole: "viewer"
      });
    }

    type Page = { templates: unknown[]; total: number };
    const page = async (extra: Record<string, unknown> = {}) =>
      (await dispatch("hub_list_seat_templates", { ...SCOPE, ...extra })).payload as unknown as Page;
    const byDefault = await page();
    expect(byDefault.templates).toHaveLength(200);
    expect(byDefault.total).toBeGreaterThanOrEqual(1005);
    expect((await page({ limit: 7 })).templates).toHaveLength(7);
    expect((await page({ limit: 1000 })).templates).toHaveLength(1000);
  });

  it("applies the same limit to member policies and keeps the default key from the full set", async () => {
    type Page = { templates: unknown[]; total: number; defaultTemplateKey?: string; memberPolicies?: unknown[] };
    const page = async (extra: Record<string, unknown>) =>
      (await dispatch("hub_list_seat_templates", { ...SCOPE, includeMemberPolicies: true, ...extra })).payload as unknown as Page;
    runtimeStore.createSeatTemplate({
      ...SCOPE, key: "last-page-default", label: "ZZZ Last Page Default", baseRole: "viewer", isDefault: true
    });
    const full = await page({ limit: 1000 });
    const members = runtimeStore.snapshot().members.filter((member) => member.workspaceId === SCOPE.workspaceId);
    expect(members.length).toBeGreaterThan(1);
    expect(full.memberPolicies).toHaveLength(members.length);

    const single = await page({ limit: 1 });
    expect(single.templates).toHaveLength(1);
    expect(single.memberPolicies).toHaveLength(1);
    expect(single.total).toBe(full.total);
    expect(full.defaultTemplateKey).toBe("last-page-default");
    expect(single.defaultTemplateKey).toBe(full.defaultTemplateKey);
    expect(single.templates).not.toContainEqual(expect.objectContaining({ key: "last-page-default" }));
  });
});

describe("hub_evaluate_run_liveness input errors", () => {
  it("classifies an invalid now as actionable input through MCP dispatch", async () => {
    await expect(dispatchActiveToolCall("hub_evaluate_run_liveness", {
      ...SCOPE,
      runId: "run_test",
      intervalSeconds: 60,
      now: "not-a-date"
    })).rejects.toMatchObject({
      name: "ToolInputValidationError",
      message: "hub_evaluate_run_liveness now must be an ISO-8601 timestamp."
    });
  });
});

describe("hub_resolve_crew_context page size", () => {
  it.each([0, -1, 1.5, 21, "7", null])("rejects invalid limit %j", async (limit) => {
    const result = await dispatch("hub_resolve_crew_context", { ...SCOPE, limit });
    expect(result.raw.isError).toBe(true);
  });
});

// GET /api/agents answers at most `limit` agents (default 200, maximum 1000); the MCP directory
// of the same actors answered every one of them.
describe("hub_list_agents page size", () => {
  let previousActors: ReturnType<typeof createDemoDataset>["actors"];
  beforeEach(() => {
    previousActors = runtimeStore.snapshot().actors;
    runtimeStore.snapshot().actors = createDemoDataset().actors;
  });
  afterEach(() => { runtimeStore.snapshot().actors = previousActors; });
  it("preserves a small directory for callers that omit limit", async () => {
    await ensureDomainModule("agents");
    toolLoader.loadDomain("agents");
    const expectedIds = runtimeStore.snapshot().actors
      .filter((actor) => actor.workspaceId === SCOPE.workspaceId && (!actor.projectId || actor.projectId === SCOPE.projectId))
      .map((actor) => actor.id);
    const { raw, payload } = await dispatch("hub_list_agents", SCOPE);
    const page = payload as unknown as { agents: Array<{ actorId: string }>; total: number };
    expect(raw.isError).not.toBe(true);
    expect(page.agents.map((actor) => actor.actorId)).toEqual(expectedIds);
    expect(page.total).toBe(expectedIds.length);
  });

  it.each([0, -1, 1.5, 1001, "7", null])("rejects invalid limit %j", async (limit) => {
    await ensureDomainModule("agents");
    toolLoader.loadDomain("agents");
    const result = await dispatch("hub_list_agents", { ...SCOPE, limit });
    expect(result.raw.isError).toBe(true);
  });

  it("caps the directory at the /api/agents default and maximum", async () => {
    await ensureDomainModule("agents");
    toolLoader.loadDomain("agents");
    const initialIds = runtimeStore.snapshot().actors
      .filter((actor) => actor.workspaceId === SCOPE.workspaceId && (!actor.projectId || actor.projectId === SCOPE.projectId))
      .map((actor) => actor.id);
    const template = runtimeStore.snapshot().actors.find((actor) => actor.id === SCOPE.actorId)!;
    runtimeStore.snapshot().actors.unshift(
      { ...template, id: "hidden-workspace", workspaceId: "ws_other" },
      { ...template, id: "hidden-project", projectId: "proj_other" }
    );
    for (let index = 0; index < 1005; index += 1) {
      runtimeStore.snapshot().actors.push({
        id: `agent-page-${index}`,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        ownerId: "user_page_size",
        surface: "codex",
        label: `Page ${index}`,
        displayName: `Page ${index}`,
        runtimeFamily: "coding-agent",
        connectionMode: "cli",
        capabilities: ["context-read"]
      });
    }

    type Page = { agents: Array<{ actorId: string }>; total: number; nextCursor?: string };
    const page = async (extra: Record<string, unknown> = {}) =>
      (await dispatch("hub_list_agents", { ...SCOPE, ...extra })).payload as unknown as Page;
    const byDefault = await page();
    expect(byDefault.agents).toHaveLength(200);
    const expectedIds = [...initialIds, ...Array.from({ length: 1005 }, (_, index) => `agent-page-${index}`)];
    expect(byDefault.total).toBe(expectedIds.length);
    expect(byDefault.agents.map((actor) => actor.actorId)).toEqual(expectedIds.slice(0, 200));
    expect(byDefault.nextCursor).toBeUndefined();
    for (const limit of [1, 7, 1000]) {
      const limited = await page({ limit });
      expect(limited.agents.map((actor) => actor.actorId)).toEqual(expectedIds.slice(0, limit));
      expect(limited.total).toBe(expectedIds.length);
    }
  });
});
