import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { recordInboundEventViaStore } from "../src/triggers.js";
import { DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW } from "./helpers/db-request-recorder.js";

// Wire pin for trigger_registrations.owner_id (w7-cli-owner-claims follow-up 6). Core derives a
// trigger's owner from the acting actor's workspace member; this suite asserts the value the
// Supabase repository actually serializes, through the real client and a transport-level fake:
// no socket is opened, and nothing inside @serai/core is mocked.

const WORKSPACE_ID = "20000000-0000-4000-8000-000000000001";
const PROJECT_ID = "20000000-0000-4000-8000-000000000002";
/** Owner of the workspace and project rows the database answers scope resolution with. */
const SCOPE_OWNER_ID = "20000000-0000-4000-8000-000000000003";
/** The acting member: deliberately NOT the scope owner, so a scope-owner fallback is visible. */
const EDITOR_USER_ID = "20000000-0000-4000-8000-000000000004";
const EDITOR_ACTOR_ID = "20000000-0000-4000-8000-000000000005";
/** A different active member the caller tries to name as owner. */
const OTHER_USER_ID = "20000000-0000-4000-8000-000000000006";
/** A legacy non-UUID user id (local/JSONL shaped) that cannot go into a uuid column. */
const LOCAL_USER_ID = "user_local_editor";
const LOCAL_ACTOR_ID = "20000000-0000-4000-8000-000000000007";

interface WireWrite {
  method: string;
  table: string;
  rows: Array<Record<string, unknown>>;
}

function createWireStore() {
  const writes: WireWrite[] = [];
  const identityRows: Record<string, Array<Record<string, unknown>>> = {
    workspaces: [{ id: WORKSPACE_ID, owner_id: SCOPE_OWNER_ID, slug: "wire", name: "Wire", settings: {}, created_at: DB_NOW }],
    projects: [{
      id: PROJECT_ID, workspace_id: WORKSPACE_ID, owner_id: SCOPE_OWNER_ID, slug: "wire", name: "Wire",
      created_at: DB_NOW, updated_at: DB_NOW
    }]
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== DB_FIXTURE_URL || !url.pathname.startsWith("/rest/v1/")) {
      throw new Error(`Unexpected endpoint in trigger owner wire fixture: ${url.origin}${url.pathname}`);
    }
    const table = url.pathname.slice("/rest/v1/".length);
    const single = request.headers.get("accept")?.includes("application/vnd.pgrst.object+json");
    let body: unknown;
    if (request.method === "GET" || request.method === "HEAD") {
      const rows = identityRows[table] ?? [];
      body = single ? rows[0] ?? null : rows;
    } else {
      const text = await request.text();
      const parsed: unknown = text ? JSON.parse(text) : [];
      const rows = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
      writes.push({ method: request.method, table, rows });
      body = single ? rows[0] ?? null : rows;
    }
    const wireBody = request.method === "HEAD" ? null : JSON.stringify(body);
    return new Response(wireBody, {
      status: request.method === "POST" ? 201 : 200,
      headers: { "content-type": "application/json", "content-range": "0-0/*" }
    });
  };

  const demo = createDemoDataset();
  const dataset = createEmptyDataset();
  const workspace = demo.workspaces[0]!;
  const project = demo.projects[0]!;
  const member = demo.members.find((item) => item.status === "active")!;
  const actor = demo.actors[0]!;
  dataset.workspaces.push({ ...workspace, id: WORKSPACE_ID, ownerId: SCOPE_OWNER_ID });
  dataset.projects.push({ ...project, id: PROJECT_ID, workspaceId: WORKSPACE_ID, ownerId: SCOPE_OWNER_ID });
  dataset.members.push(
    { ...member, id: "20000000-0000-4000-8000-0000000000a1", workspaceId: WORKSPACE_ID, userId: EDITOR_USER_ID, role: "editor", status: "active" },
    { ...member, id: "20000000-0000-4000-8000-0000000000a2", workspaceId: WORKSPACE_ID, userId: OTHER_USER_ID, role: "editor", status: "active" },
    { ...member, id: "20000000-0000-4000-8000-0000000000a3", workspaceId: WORKSPACE_ID, userId: LOCAL_USER_ID, role: "editor", status: "active" }
  );
  dataset.actors.push(
    // Bound to the fixture project: the demo template actor carries the demo project alias, which
    // is not a project of this workspace, and the owner rule now checks the actor's project.
    { ...actor, id: EDITOR_ACTOR_ID, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, ownerId: EDITOR_USER_ID },
    { ...actor, id: LOCAL_ACTOR_ID, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, ownerId: LOCAL_USER_ID }
  );

  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch }
  });
  const store = new SupabaseHubStore(dataset, { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
  const triggerRows = () => writes.filter((write) => write.table === "trigger_registrations").flatMap((write) => write.rows);
  const inboundRows = () => writes.filter((write) => write.table === "inbound_events").flatMap((write) => write.rows);
  return { store, writes, triggerRows, inboundRows };
}

function registration(actorId: string, name: string, extra: { ownerId?: string } = {}) {
  return {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId,
    surface: "cli" as const,
    kind: "webhook" as const,
    managedBy: "code" as const,
    name,
    sourceProvider: "github",
    sourceEvent: "pull_request.opened",
    now: DB_NOW,
    ...extra
  };
}

describe("trigger_registrations.owner_id on the Supabase wire", () => {
  it("serializes the acting member's user id, not the scope owner", async () => {
    const { store, triggerRows } = createWireStore();

    const result = store.registerTrigger(registration(EDITOR_ACTOR_ID, "wire-owner-derived"));
    await store.flush();

    expect(result.registration.ownerId).toBe(EDITOR_USER_ID);
    const rows = triggerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe("wire-owner-derived");
    expect(rows[0]!.owner_id).toBe(EDITOR_USER_ID);
    expect(rows[0]!.owner_id).not.toBe(SCOPE_OWNER_ID);
    expect(rows[0]!.workspace_id).toBe(WORKSPACE_ID);
  });

  it("serializes the same owner when the caller confirms their own member", async () => {
    const { store, triggerRows } = createWireStore();

    store.registerTrigger(registration(EDITOR_ACTOR_ID, "wire-owner-confirmed", { ownerId: EDITOR_USER_ID }));
    await store.flush();

    expect(triggerRows().map((row) => row.owner_id)).toEqual([EDITOR_USER_ID]);
  });

  it.each([
    ["another active member", OTHER_USER_ID],
    ["the workspace owner", SCOPE_OWNER_ID]
  ])("never puts a caller-supplied owner naming %s on the wire", async (_label, claimed) => {
    const { store, triggerRows } = createWireStore();

    expect(() => store.registerTrigger(registration(EDITOR_ACTOR_ID, "wire-owner-claimed", { ownerId: claimed })))
      .toThrow(/does not accept a caller-supplied owner \(--ownerId \/ ownerId\)/);
    await store.flush();

    expect(triggerRows()).toEqual([]);
    expect(store.snapshot().triggerRegistrations).toEqual([]);
  });

  it("falls back to the scope owner when the acting member's user id is not a UUID", async () => {
    // Current behaviour, pinned: owner_id is a uuid column, so a legacy local-shaped member id
    // cannot be written. The in-memory registration keeps the member id; the wire carries the
    // owner of the resolved workspace/project scope.
    const { store, triggerRows } = createWireStore();

    const result = store.registerTrigger(registration(LOCAL_ACTOR_ID, "wire-owner-non-uuid"));
    await store.flush();

    expect(result.registration.ownerId).toBe(LOCAL_USER_ID);
    const rows = triggerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.owner_id).toBe(SCOPE_OWNER_ID);
    expect(rows[0]!.owner_id).not.toBe(LOCAL_USER_ID);
  });
});

// w9-trigger-principal (review finding A-1): `trigger_registrations.actor_id` is a foreign key
// onto `agent_identities`. The web session path acts as a bare user id when the member holds no
// agent seat, and that id must never be serialized into the actor column. These cases pin the row
// SENT; the fake transport enforces no constraint, so they claim nothing about a database outcome.
describe("trigger_registrations.actor_id on the Supabase wire", () => {
  it.each([
    ["the seatless workspace owner", SCOPE_OWNER_ID],
    ["a seatless editor member", OTHER_USER_ID]
  ])("sends no actor for %s acting as a user principal", async (_label, userId) => {
    const { store, triggerRows } = createWireStore();
    expect(store.snapshot().actors.some((actor) => actor.id === userId)).toBe(false);

    const result = store.registerTrigger(registration(userId, "wire-user-principal"));
    await store.flush();

    const rows = triggerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.owner_id).toBe(userId);
    expect(rows[0]!.actor_id).toBeNull();
    expect(Object.values(rows[0]!).filter((value) => value === userId)).toHaveLength(1);
    expect(result.registration.ownerId).toBe(userId);
    expect(result.registration.actorId).toBeUndefined();
  });

  it("keeps the agent identity in the actor column for an actor-backed caller", async () => {
    const { store, triggerRows } = createWireStore();

    const result = store.registerTrigger(registration(EDITOR_ACTOR_ID, "wire-actor-backed"));
    await store.flush();

    expect(result.registration.actorId).toBe(EDITOR_ACTOR_ID);
    const rows = triggerRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBe(EDITOR_ACTOR_ID);
    expect(rows[0]!.owner_id).toBe(EDITOR_USER_ID);
  });

  it("writes nothing for a user principal that is not a write-capable member", async () => {
    const { store, triggerRows } = createWireStore();
    const stranger = "20000000-0000-4000-8000-0000000000ff";

    expect(() => store.registerTrigger(registration(stranger, "wire-user-stranger")))
      .toThrow(/Registering triggers requires an actor bound to a workspace member\./);
    await store.flush();

    expect(triggerRows()).toEqual([]);
  });
});

// w10-inbound-actor: `inbound_events.actor_id` is the same foreign key onto `agent_identities`.
// A seatless member recording from the web arrives as a bare user id; the row SENT must carry no
// actor and must name the member in `metadata` (the table has no owner column). As above, the
// fake transport enforces no constraint, so these cases claim nothing about a database outcome.
describe("inbound_events.actor_id on the Supabase wire", () => {
  function inbound(actorId: string | undefined, externalEventId: string, extra: Record<string, unknown> = {}) {
    return {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId,
      surface: "web" as const,
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      externalEventId,
      metadata: { source: "serai-web" },
      now: DB_NOW,
      ...extra
    };
  }

  it.each([
    ["the seatless workspace owner", SCOPE_OWNER_ID],
    ["a seatless editor member", OTHER_USER_ID]
  ])("sends no actor for %s and names the member in metadata", async (_label, userId) => {
    const { store, inboundRows } = createWireStore();
    expect(store.snapshot().actors.some((actor) => actor.id === userId)).toBe(false);

    const result = await recordInboundEventViaStore(store, inbound(userId, "wire-inbound-user"));
    await store.flush();

    const rows = inboundRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBeNull();
    expect(rows[0]!.metadata).toEqual({ source: "serai-web", recordedByUserId: userId });
    expect(rows[0]!.workspace_id).toBe(WORKSPACE_ID);
    expect(rows[0]!.status).toBe("received");
    expect(result.event.actorId).toBeUndefined();
  });

  it("sends the matched trigger's agent identity, not the member, when the trigger has an actor", async () => {
    const { store, inboundRows } = createWireStore();
    const trigger = store.registerTrigger({
      ...registration(EDITOR_ACTOR_ID, "wire-inbound-trigger"),
      sourceEvent: "issues.opened"
    }).registration;

    await recordInboundEventViaStore(store, inbound(OTHER_USER_ID, "wire-inbound-trigger-actor", { triggerId: trigger.id }));
    await store.flush();

    const rows = inboundRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBe(EDITOR_ACTOR_ID);
    expect(rows[0]!.actor_id).not.toBe(OTHER_USER_ID);
    expect((rows[0]!.metadata as Record<string, unknown>).recordedByUserId).toBe(OTHER_USER_ID);
  });

  it("keeps the agent identity in the actor column for an actor-backed caller", async () => {
    const { store, inboundRows } = createWireStore();

    const result = await recordInboundEventViaStore(store, inbound(EDITOR_ACTOR_ID, "wire-inbound-actor"));
    await store.flush();

    expect(result.event.actorId).toBe(EDITOR_ACTOR_ID);
    const rows = inboundRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBe(EDITOR_ACTOR_ID);
    expect(rows[0]!.metadata).toEqual({ source: "serai-web", triggerIngressReceiptId: result.ingressReceipt!.id });
  });

  it("sends a null actor for an event recorded with no actor at all", async () => {
    const { store, inboundRows } = createWireStore();

    await recordInboundEventViaStore(store, inbound(undefined, "wire-inbound-none"));
    await store.flush();

    const rows = inboundRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBeNull();
    expect(rows[0]!.metadata).toEqual({ source: "serai-web" });
  });
});

// DO-3452 review: the atomic dispatch sends ONE actor for the event and the task it materializes.
// It must be the actor the plan chose (the recording agent, else the trigger's agent), never the
// bare user id a seatless member arrives with. The fake transport echoes the call instead of
// answering like the database function, so the store rejects the reply after sending; the
// arguments SENT are what these cases pin, and they claim nothing about a database outcome.
describe("record_inbound_event_dispatch_once actor on the Supabase wire", () => {
  const RPC = "rpc/record_inbound_event_dispatch_once";

  function dispatchInput(actorId: string, triggerId: string, externalEventId: string) {
    return {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      triggerId,
      actorId,
      surface: "web" as const,
      sourceProvider: "github",
      sourceEvent: "issues.opened",
      externalEventId,
      safePayload: { action: "opened" },
      now: DB_NOW
    };
  }

  async function sentArguments(recorder: string) {
    const { store, writes } = createWireStore();
    const trigger = store.registerTrigger({
      ...registration(EDITOR_ACTOR_ID, "wire-atomic-dispatch"),
      sourceEvent: "issues.opened",
      targetToolName: "my_governed_tool"
    }).registration;
    await store.flush();

    await expect(store.recordInboundEventAndDispatchAtomic(dispatchInput(recorder, trigger.id, "wire-atomic-dispatch")))
      .rejects.toThrow(/^record_inbound_event_dispatch_once rpc returned no inbound event\.$/);

    const calls = writes.filter((write) => write.table === RPC).flatMap((write) => write.rows);
    expect(calls).toHaveLength(1);
    return { call: calls[0]!, receipts: writes.filter((write) => write.table === "tool_call_receipts").flatMap((write) => write.rows) };
  }

  it.each([
    ["the seatless workspace owner", SCOPE_OWNER_ID],
    ["a seatless editor member", OTHER_USER_ID]
  ])("sends the trigger's agent identity as the actor for %s", async (_label, userId) => {
    const { call, receipts } = await sentArguments(userId);

    expect(call.p_actor_id).toBe(EDITOR_ACTOR_ID);
    expect(call.p_assigned_actor_id).toBe(EDITOR_ACTOR_ID);
    // The member is named once, in the event metadata, and in no actor argument.
    expect((call.p_event_metadata as Record<string, unknown>).recordedByUserId).toBe(userId);
    expect(Object.entries(call).filter(([, value]) => value === userId).map(([key]) => key)).toEqual(
      userId === SCOPE_OWNER_ID ? ["p_owner_id"] : []
    );
    // The creation receipt flushed ahead of the call names the same agent.
    expect(receipts.length).toBeGreaterThan(0);
    for (const row of receipts) expect(row.actor_id).toBe(EDITOR_ACTOR_ID);
  });

  it("keeps a recording agent identity as the actor", async () => {
    const { call } = await sentArguments(LOCAL_ACTOR_ID);

    expect(call.p_actor_id).toBe(LOCAL_ACTOR_ID);
    expect(call.p_assigned_actor_id).toBe(EDITOR_ACTOR_ID);
  });
});
