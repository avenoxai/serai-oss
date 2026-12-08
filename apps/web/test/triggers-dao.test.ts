import { expectedPublicFailure } from "./helpers/public-failure";
// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { resetDbClientForTesting } from "../lib/db";
import {
  ingestHarnessRunReportRecord,
  recordInboundEventRecord,
  registerTriggerRecord,
  triggerDashboardRecord
} from "../lib/dao/triggers";
import { POST as postAgentEvent } from "../app/api/agent-events/route";
import { POST as postHarnessReport } from "../app/api/harness-run-reports/route";
import { GET as getInboundEvents, POST as postInboundEvent } from "../app/api/inbound-events/route";
import { GET as getTriggers, POST as postTrigger } from "../app/api/triggers/route";
import * as dbModule from "../lib/db";
import type { DbClient } from "../lib/db";

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: Array<{ column: string; value: unknown }> = [];
  private limitCount?: number;

  constructor(private readonly rows: Row[]) {}

  select() {
    return this;
  }

  eq(column: string, value: unknown) {
    this.filters.push({ column, value });
    return this;
  }

  order() {
    return this;
  }

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  async maybeSingle() {
    const rows = this.rows
      .filter((row) => this.filters.every((filter) => row[filter.column] === filter.value))
      .slice(0, this.limitCount);
    return { data: rows[0] ?? null, error: null };
  }
}

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH",
  "SERAI_ACCESS_MODE"
];

function jsonRequest(url: string, body: unknown, method = "POST"): NextRequest {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

function rawJsonRequest(url: string, body: string, headers: HeadersInit = {}): NextRequest {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body
  }) as NextRequest;
}

function supabaseDb(user: { id: string } | null): DbClient {
  const tables: Record<string, Row[]> = {
    workspaces: [{ id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind" }],
    projects: [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "user_avenox", slug: "serai", name: "Serai" }],
    workspace_members: [
      { workspace_id: "ws_demo", user_id: "user_avenox", status: "active", created_at: "2026-05-25T00:00:00.000Z" }
    ]
  };
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () =>
          user
            ? { data: { user }, error: null }
            : { data: { user: null }, error: { message: "no session" } }
      },
      from: (table: string) => new FakeQuery(tables[table] ?? [])
    }
  } as unknown as DbClient;
}

describe("apps/web trigger DAO + routes", () => {
  const original: Record<string, string | undefined> = {};
  let dir: string | undefined;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    dir = mkdtempSync(join(tmpdir(), "serai-web-triggers-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    // Open-product precondition: this suite pins that trigger writes bind to the verified
    // session. The access flag fails safe to "closed" when unset, which would deny at the actor
    // wall before the identity binding could be observed. Restored by afterEach via ENV_KEYS.
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("registers a trigger, records an inbound event, and lists both from a fresh store", async () => {
    const trigger = await registerTriggerRecord({
      kind: "webhook",
      managedBy: "code",
      name: "hermes-heartbeat",
      sourceProvider: "hermes",
      sourceEvent: "heartbeat",
      surface: "hermes"
    });
    const inbound = await recordInboundEventRecord({
      triggerId: trigger.registration.id,
      sourceProvider: "hermes",
      sourceEvent: "heartbeat",
      externalEventId: "evt_1",
      safePayload: { presence: "online" },
      surface: "hermes",
      actorId: "agent_hermes"
    });
    const listed = await triggerDashboardRecord();

    expect(trigger.idempotent).toBe(false);
    expect(inbound.event.safePayload).toEqual({ presence: "online" });
    expect(listed.triggers.some((item) => item.id === trigger.registration.id)).toBe(true);
    expect(listed.inboundEvents.some((item) => item.id === inbound.event.id)).toBe(true);
    expect(listed.outcomeTrail.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventId: inbound.event.id, state: "unresolved", reason: "target-missing" })
    ]));
  });

  it("returns dispatched task state and rejected replacement evidence through inbound routes", async () => {
    const trigger = await registerTriggerRecord({ kind: "webhook", managedBy: "code", name: "outcomes-web",
      sourceProvider: "fixture", sourceEvent: "arrived", targetToolName: "hub.get_context", surface: "web" });
    const input = { triggerId: trigger.registration.id, sourceProvider: "fixture", sourceEvent: "arrived",
      externalEventId: "same-delivery", safePayload: { action: "original" }, surface: "web" };
    const firstResponse = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", input));
    expect(firstResponse.status).toBe(201);
    const first = await firstResponse.json();
    expect(first).toMatchObject({ dispatched: true, outcome: { state: "dispatched", task: { status: "waiting_agent" } } });
    const replayResponse = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", {
      ...input, safePayload: { action: "replacement" }
    }));
    expect(replayResponse.status).toBe(200);
    const replay = await replayResponse.json();
    expect(replay).toMatchObject({ dispatched: true, replayConflict: "payload-conflict", task: { id: first.task.id, safeInput: { action: "original" } } });
    expect(replay.outcome.rejectedReplayReceiptIds).toHaveLength(1);
    const response = await getInboundEvents(new Request("http://localhost/api/inbound-events?sourceProvider=fixture") as NextRequest);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcomeTrail: { coverage: "returned-events-only", fullStoreCoverage: "not-established",
      observedEventCount: 1, counts: { pending: 0, dispatched: 1, rejected: 0, unresolved: 0 },
      outcomes: [expect.objectContaining({ eventId: first.event.id, task: { id: first.task.id, status: "waiting_agent" } })] } });
  });

  it("filters the automations dashboard by trigger and inbound-event surface", async () => {
    const hermes = await registerTriggerRecord({
      kind: "webhook",
      managedBy: "code",
      name: "hermes-heartbeat",
      sourceProvider: "hermes",
      sourceEvent: "heartbeat",
      surface: "hermes"
    });
    const openclaw = await registerTriggerRecord({
      kind: "webhook",
      managedBy: "code",
      name: "openclaw-job",
      sourceProvider: "openclaw",
      sourceEvent: "job.finished",
      surface: "openclaw"
    });
    const hermesEvent = await recordInboundEventRecord({
      triggerId: hermes.registration.id,
      sourceProvider: "hermes",
      sourceEvent: "heartbeat",
      externalEventId: "evt_hermes",
      surface: "hermes"
    });
    await recordInboundEventRecord({
      triggerId: openclaw.registration.id,
      sourceProvider: "openclaw",
      sourceEvent: "job.finished",
      externalEventId: "evt_openclaw",
      surface: "openclaw"
    });

    const listed = await triggerDashboardRecord({ surface: "hermes", sourceProvider: "hermes" });

    expect(listed.triggers.map((item) => item.id)).toEqual([hermes.registration.id]);
    expect(listed.inboundEvents.map((item) => item.id)).toEqual([hermesEvent.event.id]);
  });

  it("exposes trigger registration and Hermes/OpenClaw webhook ingestion over web routes", async () => {
    const created = await postTrigger(jsonRequest("http://localhost/api/triggers", {
      name: "openclaw-job",
      sourceProvider: "openclaw",
      sourceEvent: "job.finished",
      kind: "webhook",
      managedBy: "code",
      surface: "openclaw"
    }));
    expect(created.status).toBe(201);

    const event = await postAgentEvent(jsonRequest("http://localhost/api/agent-events", {
      surface: "openclaw",
      sourceEvent: "job.finished",
      externalEventId: "job_1",
      safePayload: { status: "succeeded" }
    }));
    expect(event.status).toBe(201);

    const listed = await getTriggers(new Request("http://localhost/api/triggers?sourceProvider=openclaw") as NextRequest);
    const payload = await listed.json();
    expect(payload.triggers).toHaveLength(1);
    expect(payload.inboundEvents).toHaveLength(1);
  });

  it("accepts the core gardener-pass trigger kind through the web route", async () => {
    const created = await postTrigger(jsonRequest("http://localhost/api/triggers", {
      name: "skill-gardener-pass",
      sourceProvider: "serai",
      sourceEvent: "skill.gardener.pass",
      kind: "gardener-pass",
      managedBy: "code"
    }));

    expect(created.status).toBe(201);
    const payload = await created.json() as { registration: { kind: string; sourceProvider: string; sourceEvent: string } };
    expect(payload.registration).toMatchObject({
      kind: "gardener-pass",
      sourceProvider: "serai",
      sourceEvent: "skill.gardener.pass"
    });
  });

  it("rejects trigger registration when the body workspace disagrees with the active request scope", async () => {
    const guarded = await postTrigger(
      new Request("http://localhost/api/triggers", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
        },
        body: JSON.stringify({
          workspaceId: "ws_body",
          projectId: "proj_cookie",
          name: "scope-mismatch",
          sourceProvider: "github",
          sourceEvent: "pull_request.opened",
          kind: "webhook",
          managedBy: "code"
        })
      }) as NextRequest
    );

    expect(guarded.status).toBe(409);
    await expect(guarded.json()).resolves.toEqual({ error: "Workspace scope mismatch." });
  });

  it("records inbound events in the active request scope when the body omits scope", async () => {
    const response = await postInboundEvent(
      new Request("http://localhost/api/inbound-events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
        },
        body: JSON.stringify({
          sourceProvider: "github",
          sourceEvent: "push",
          externalEventId: "evt_cookie_scope"
        })
      }) as NextRequest
    );

    expect(response.status).toBe(201);
    const payload = await response.json() as { event: { workspaceId: string; projectId?: string } };
    expect(payload.event.workspaceId).toBe("ws_cookie");
    expect(payload.event.projectId).toBe("proj_cookie");
  });

  it("rejects inbound events when the body workspace disagrees with the active request scope", async () => {
    const guarded = await postInboundEvent(
      new Request("http://localhost/api/inbound-events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
        },
        body: JSON.stringify({
          workspaceId: "ws_body",
          projectId: "proj_cookie",
          sourceProvider: "github",
          sourceEvent: "push"
        })
      }) as NextRequest
    );

    expect(guarded.status).toBe(409);
    await expect(guarded.json()).resolves.toEqual({ error: "Workspace scope mismatch." });
  });

  describe("a non-string body scope", () => {
    // The cookie names a workspace and project that exist, so a request that ignores the body
    // scope succeeds there instead of failing for an unknown workspace.
    const cookie = "serai_workspace_id=ws_demo; serai_project_id=proj_serai";
    const routes = {
      "/api/triggers": {
        post: postTrigger,
        body: { name: "typed-scope", sourceProvider: "github", sourceEvent: "push", kind: "webhook", managedBy: "code" }
      },
      "/api/inbound-events": {
        post: postInboundEvent,
        body: { sourceProvider: "github", sourceEvent: "push", externalEventId: "evt_typed_scope" }
      },
      "/api/agent-events": {
        post: postAgentEvent,
        body: { surface: "openclaw", sourceEvent: "job.finished", externalEventId: "job_typed_scope" }
      }
    } as const;
    const scopedPost = (path: keyof typeof routes, scope: Record<string, unknown>) =>
      routes[path].post(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ ...routes[path].body, ...scope })
        }) as NextRequest
      );

    it.each([
      ["/api/triggers", { workspaceId: 7 }, "Workspace scope must be a string."],
      ["/api/triggers", { projectId: ["proj_body"] }, "Project scope must be a string."],
      ["/api/inbound-events", { workspaceId: { id: "ws_body" } }, "Workspace scope must be a string."],
      ["/api/inbound-events", { projectId: 7 }, "Project scope must be a string."],
      ["/api/agent-events", { workspaceId: ["ws_body"] }, "Workspace scope must be a string."],
      ["/api/agent-events", { projectId: true }, "Project scope must be a string."]
    ] as const)("%s refuses %j with 400 instead of writing in the cookie scope", async (path, scope, error) => {
      const response = await scopedPost(path, scope);

      expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
    });

    it.each(["/api/triggers", "/api/inbound-events", "/api/agent-events"] as const)(
      "%s still reads a null body scope as absent and writes in the cookie scope",
      async (path) => {
        const response = await scopedPost(path, { workspaceId: null, projectId: null });

        expect(response.status).toBe(201);
        const payload = await response.json() as Record<string, unknown>;
        const record = path === "/api/triggers" ? payload.registration : payload.event;
        expect(record).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai" });
      }
    );
  });

  it("rejects oversized agent event and inbound event bodies before parsing", async () => {
    const body = JSON.stringify({ surface: "openclaw", sourceEvent: "job.finished", padding: "x".repeat(65 * 1024) });
    const agentEvent = await postAgentEvent(
      rawJsonRequest("http://localhost/api/agent-events", body, { "content-length": String(body.length) })
    );
    expect(agentEvent.status).toBe(413);
    await expect(agentEvent.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });

    const inbound = await import("../app/api/inbound-events/route").then((mod) =>
      mod.POST(rawJsonRequest("http://localhost/api/inbound-events", body, { "content-length": String(body.length) }))
    );
    expect(inbound.status).toBe(413);
    await expect(inbound.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("rejects inbound events with an unknown surface before persisting", async () => {
    const response = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", {
      sourceProvider: "github",
      sourceEvent: "push",
      surface: "unknown-surface"
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "surface must be one of: mcp, cli, skill, web, codex, claude-code, chatgpt-desktop, claude-desktop, cursor, hermes, flowly, openclaw, claude-managed-agent."
    });
  });

  it("requires a Supabase web session before listing or mutating trigger surfaces", async () => {
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb(null));

    const listed = await getTriggers(new Request("http://localhost/api/triggers?limit=abc") as NextRequest);
    expect(listed.status).toBe(401);

    const created = await postTrigger(jsonRequest("http://localhost/api/triggers", {
      name: "blocked",
      sourceProvider: "github",
      sourceEvent: "pull_request.opened",
      kind: "webhook",
      managedBy: "code"
    }));
    expect(created.status).toBe(401);

    const harness = await postHarnessReport(jsonRequest("http://localhost/api/harness-run-reports", {
      report: {
        schemaVersion: "harness-run-report.v1",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        status: "succeeded",
        summary: "Spoofed unauth report.",
        createdAt: "2026-05-22T12:00:00.000Z"
      }
    }));
    expect(harness.status).toBe(401);
  });

  it("binds web trigger writes to the verified Supabase session instead of client identity fields", async () => {
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb({ id: "user_avenox" }));

    const result = await registerTriggerRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_readonly",
      ownerId: "00000000-0000-0000-0000-000000000123",
      surface: "openclaw",
      kind: "webhook",
      managedBy: "code",
      name: "spoof-attempt",
      sourceProvider: "openclaw",
      sourceEvent: "job.finished"
    });

    expect(result.registration.ownerId).toBe("user_avenox");
    expect(result.registration.actorId).not.toBe("agent_readonly");
    expect(result.registration.actorId).toBe("agent_codex");
  });

  // Operations-layer v1 (ADR adr-operations-layer-v1 §3.3): the inbound-events route now DISPATCHES
  // on record — a matching active trigger with a target materializes a claimable triggered-run task.
  describe("webhook dispatch (ADR §3.3)", () => {
    it("materializes a claimable triggered-run task when an inbound event matches an active trigger", async () => {
      const trigger = await registerTriggerRecord({
        kind: "webhook",
        managedBy: "code",
        name: "github-push",
        sourceProvider: "github",
        sourceEvent: "push",
        surface: "web",
        targetToolName: "hub_run_workflow"
      });

      const response = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", {
        sourceProvider: "github",
        sourceEvent: "push",
        externalEventId: "evt_dispatch_1",
        safePayload: { ref: "refs/heads/main" }
      }));

      expect(response.status).toBe(201);
      const payload = await response.json() as {
        dispatched: boolean;
        event: { status: string; orphaned: boolean; workflowTaskId?: string };
        task?: { kind: string; status: string; assignedActorId?: string; triggerId?: string };
      };
      expect(payload.dispatched).toBe(true);
      expect(payload.event.status).toBe("dispatched");
      expect(payload.event.orphaned).toBe(false);
      expect(payload.task).toBeDefined();
      expect(payload.task!.kind).toBe("triggered-run");
      expect(payload.task!.status).toBe("waiting_agent");
      // Assigned to the trigger's actor so it lands in that agent's claimable queue.
      expect(payload.task!.assignedActorId).toBeTruthy();
      expect(payload.task!.triggerId).toBe(trigger.registration.id);
      // The event is back-linked to the materialized task.
      expect(payload.event.workflowTaskId).toBeTruthy();
    });

    it("records an orphaned event without dispatching when no trigger matches", async () => {
      const response = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", {
        sourceProvider: "stripe",
        sourceEvent: "charge.succeeded",
        externalEventId: "evt_orphan_1"
      }));

      expect(response.status).toBe(201);
      const payload = await response.json() as {
        dispatched: boolean;
        event: { orphaned: boolean; status: string };
        task?: unknown;
      };
      expect(payload.dispatched).toBe(false);
      expect(payload.event.orphaned).toBe(true);
      expect(payload.event.status).toBe("received");
      expect(payload.task).toBeUndefined();
    });

    it("is idempotent on replay: a redelivered event dispatches one task, not two", async () => {
      await registerTriggerRecord({
        kind: "webhook",
        managedBy: "code",
        name: "openclaw-job-done",
        sourceProvider: "openclaw",
        sourceEvent: "job.done",
        surface: "web",
        targetToolName: "hub_run_workflow"
      });
      const body = {
        sourceProvider: "openclaw",
        sourceEvent: "job.done",
        externalEventId: "evt_replay_1",
        idempotencyKey: "evt_replay_1"
      };

      const first = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", body));
      expect(first.status).toBe(201);
      const firstPayload = await first.json() as { dispatched: boolean; idempotent: boolean; event: { id: string }; task?: { id: string } };
      expect(firstPayload.dispatched).toBe(true);
      expect(firstPayload.idempotent).toBe(false);
      const firstTaskId = firstPayload.task!.id;

      const second = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", body));
      // Idempotent replay returns 200 (not 201) and the ORIGINAL event, no second task.
      expect(second.status).toBe(200);
      const secondPayload = await second.json() as { dispatched: boolean; idempotent: boolean; event: { id: string }; task?: { id: string } };
      expect(secondPayload.idempotent).toBe(true);
      expect(secondPayload.event.id).toBe(firstPayload.event.id);
      if (secondPayload.task) expect(secondPayload.task.id).toBe(firstTaskId);

      // Durable state: exactly one inbound event for this source, and it is dispatched.
      const listed = await triggerDashboardRecord({ sourceProvider: "openclaw", sourceEvent: "job.done" });
      expect(listed.inboundEvents).toHaveLength(1);
      expect(listed.inboundEvents[0]!.status).toBe("dispatched");
    });
  });

  it("ingests harness-run-report.v1 through DAO and API as a receipt-backed War Room event", async () => {
    const report = {
      schemaVersion: "harness-run-report.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_web_report",
      status: "succeeded",
      summary: "Web report ingested.",
      receiptIds: [],
      changedFiles: [],
      checks: [{ command: "pnpm test", status: "passed" }],
      warnings: [],
      nextActions: [],
      safeOutput: { gate: "green" },
      createdAt: "2026-05-22T12:00:00.000Z"
    };
    const dao = await ingestHarnessRunReportRecord({ report });
    expect(dao.receipt.toolName).toBe("hub_ingest_harness_run_report");
    expect(dao.warRoomEvent.receiptId).toBe(dao.receipt.id);

    const api = await postHarnessReport(jsonRequest("http://localhost/api/harness-run-reports", {
      report,
      riskLevel: "destructive",
      idempotencyKey: "test-web-harness-risk"
    }));
    expect(api.status).toBe(201);
    const payload = await api.json();
    expect(payload.warRoomEvent.eventType).toBe("receipt_committed");
    expect(payload.receipt.riskLevel).toBe("destructive");
  });

  it("rejects invalid harness report riskLevel instead of silently defaulting it", async () => {
    const report = {
      schemaVersion: "harness-run-report.v1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      status: "succeeded",
      summary: "Risk level must be explicit.",
      createdAt: "2026-05-22T12:00:00.000Z"
    };

    const response = await postHarnessReport(jsonRequest("http://localhost/api/harness-run-reports", {
      report,
      riskLevel: "admin"
    }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "riskLevel must be read, write, external, or destructive." });
  });

  // w9-trigger-principal (review finding A-1): a signed-in member with no agent seat acts as the
  // verified user id. That id is the trigger's owner and is never stored as its actor (the actor
  // column references agent identities).
  it("registers a seatless member's trigger with the session user as owner and no actor", async () => {
    const seatless = supabaseDb({ id: "user_ayse" });
    const from = seatless.kind === "supabase" ? seatless.client.from.bind(seatless.client) : undefined;
    expect(from).toBeDefined();
    const membership = { workspace_id: "ws_demo", user_id: "user_ayse", status: "active", created_at: "2026-05-25T00:00:00.000Z" };
    (seatless as unknown as { client: { from: (table: string) => unknown } }).client.from = (table: string) =>
      table === "workspace_members" ? new FakeQuery([membership]) : from!(table);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(seatless);

    const result = await registerTriggerRecord({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "web",
      kind: "webhook",
      managedBy: "ui",
      name: "seatless-member",
      sourceProvider: "github",
      sourceEvent: "issues.opened"
    });

    expect(result.idempotent).toBe(false);
    expect(result.registration.ownerId).toBe("user_ayse");
    expect(result.registration.actorId).toBeUndefined();
    expect(JSON.stringify(result.registration)).not.toContain("agent_codex");
  });

  // w10-inbound-actor: the same seatless member recording an inbound event. The event's actor
  // references agent identities, so the session user is named as the recorder in metadata and is
  // never stored as the actor; a client-supplied actor or recorder is not trusted either.
  describe("inbound events recorded by a seatless member", () => {
    function signInSeatless() {
      const seatless = supabaseDb({ id: "user_ayse" });
      const from = seatless.kind === "supabase" ? seatless.client.from.bind(seatless.client) : undefined;
      expect(from).toBeDefined();
      const membership = { workspace_id: "ws_demo", user_id: "user_ayse", status: "active", created_at: "2026-05-25T00:00:00.000Z" };
      (seatless as unknown as { client: { from: (table: string) => unknown } }).client.from = (table: string) =>
        table === "workspace_members" ? new FakeQuery([membership]) : from!(table);
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue(seatless);
    }

    it("records with no actor and the session user as the recorder", async () => {
      signInSeatless();

      const result = await recordInboundEventRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sourceProvider: "stripe",
        sourceEvent: "charge.succeeded",
        externalEventId: "evt_seatless_record",
        metadata: { recordedByUserId: "user_avenox", note: "manual" }
      });

      expect(result.idempotent).toBe(false);
      expect(result.event.actorId).toBeUndefined();
      expect(result.event.metadata).toEqual({ source: "serai-web", note: "manual", recordedByUserId: "user_ayse" });
      expect(JSON.stringify(result.event)).not.toContain("agent_codex");

      const listed = await triggerDashboardRecord({ workspaceId: "ws_demo", projectId: "proj_serai", sourceProvider: "stripe" });
      const stored = listed.inboundEvents.find((event) => event.id === result.event.id);
      expect(stored).toBeDefined();
      expect(stored!.actorId).toBeUndefined();
      expect(stored!.metadata?.recordedByUserId).toBe("user_ayse");
    });

    it("keeps the owned seat as the actor for a member who holds one", async () => {
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb({ id: "user_avenox" }));

      const result = await recordInboundEventRecord({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_readonly",
        sourceProvider: "stripe",
        sourceEvent: "charge.succeeded",
        externalEventId: "evt_seated_record",
        metadata: { recordedByUserId: "user_ayse" }
      });

      expect(result.event.actorId).toBe("agent_codex");
      expect(result.event.metadata).toEqual({ source: "serai-web", triggerIngressReceiptId: expect.any(String) });
    });

    it("the dispatching route records an orphaned event with no actor", async () => {
      signInSeatless();

      const response = await postInboundEvent(jsonRequest("http://localhost/api/inbound-events", {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        sourceProvider: "stripe",
        sourceEvent: "charge.refunded",
        externalEventId: "evt_seatless_orphan"
      }));

      expect(response.status).toBe(201);
      const payload = await response.json() as {
        dispatched: boolean;
        event: { actorId?: string; orphaned: boolean; metadata?: Record<string, unknown> };
      };
      expect(payload.dispatched).toBe(false);
      expect(payload.event.orphaned).toBe(true);
      expect(payload.event.actorId).toBeUndefined();
      expect(payload.event.metadata?.recordedByUserId).toBe("user_ayse");
    });
  });
});
