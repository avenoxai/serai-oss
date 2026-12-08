import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Operations-layer v1 (ADR adr-operations-layer-v1 §3.2). The MCP surface delivers pending work
// as `frame.pendingWork` on the hub_session_start response (the desktop/MCP twin of the CLI
// --harness additionalContext). This drives the REAL registered handler against a demo runtime
// store, seeding an assigned waiting_agent task and asserting it surfaces in the session-start
// frame — the same buildContextFrameFromBundle output the core suite pins.

const ENV_KEYS = [
  "SERAI_RUNTIME_MODE",
  "SERAI_AUTH_MODE",
  "SERAI_STORE_PATH",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_HUB_TOKEN",
  "SERAI_HUB_TOKEN_SECRET",
  "SUPABASE_JWT_SECRET"
] as const;
const previous = new Map<string, string | undefined>();

// The MCP tool registry is process-global and rejects a duplicate registration
// ("Tool <name> is already registered"), so every case in this file shares one registration.
let contextToolsRegistered = false;
async function registeredContextTools() {
  const serverContext = await import("../src/server-context.js");
  if (!contextToolsRegistered) {
    const { registerContextTools } = await import("../src/tools/context.js");
    registerContextTools();
    contextToolsRegistered = true;
  }
  return serverContext;
}

describe("hub_session_start — pendingWork on the MCP surface (ADR operations-layer §3.2)", () => {
  beforeAll(() => {
    for (const key of ENV_KEYS) previous.set(key, process.env[key]);
    // Demo runtime + local auth so the handler resolves scope from the input without a hub token,
    // and no Supabase/store env steers createRuntimeStore off the in-memory demo backend.
    process.env.SERAI_RUNTIME_MODE = "demo";
    process.env.SERAI_AUTH_MODE = "local";
    process.env.SERAI_STORE_PATH = "";
    process.env.SUPABASE_URL = "";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "";
    process.env.SERAI_HUB_TOKEN = "";
    process.env.SERAI_HUB_TOKEN_SECRET = "";
    process.env.SUPABASE_JWT_SECRET = "";
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("returns the actor's assigned waiting_agent task in frame.pendingWork", async () => {
    const { getRuntimeStore, toolLoader } = await registeredContextTools();
    const runtimeStore = getRuntimeStore();

    // Seed a claimable task assigned to agent_codex (mirrors what a fired schedule / dispatched
    // trigger materializes: a waiting_agent task with assignedActorId set — ADR spine repairs).
    const fanOutGroupId = randomUUID();
    const batch = runtimeStore.delegateBatch({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      fanOutGroupId,
      idempotencyKey: `mcp-pending-work-${fanOutGroupId}`,
      items: [
        {
          instructions: "Handle the dispatched trigger run.",
          assignedActorId: "agent_codex",
          assignedSurface: "codex",
          providerAdapter: "codex/gpt-5.5/high",
          laneRole: "executor",
          laneClaims: ["apps/mcp-server/src/tools/context.ts"]
        }
      ]
    });
    const taskId = batch.items[0]!.task.id;

    const entry = toolLoader.getEntry("hub_session_start");
    expect(entry, "hub_session_start should be registered").toBeDefined();
    const response = await entry!.handler({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      // Skip the mem0 network leg for determinism; pendingWork is independent of retrieval.
      noExternalMemory: true,
      maxFrameTokens: 999_999
    });

    const text = response.content[0]?.text ?? "{}";
    const parsed = JSON.parse(text) as {
      session?: { id: string | null; source: string };
      frame?: {
        pendingWork?: { tasks: Array<{ id: string; kind: string; ageBucket: string }>; taskCount: number };
      };
    };
    expect(parsed.session?.source).toBe("generated");
    expect(parsed.session?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    // The hub-minted id is threaded into the durable rows AND marked hub-minted there: without the
    // provenance a synthetic session is indistinguishable from real caller correlation in audit,
    // the adoption funnel, and DB review — and that distinction is not backfillable.
    const generatedId = parsed.session!.id!;
    const hookEvent = runtimeStore.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === generatedId
    );
    expect(hookEvent).toBeDefined();
    expect(hookEvent?.metadata?.sessionIdSource).toBe("generated");
    const bootstrapReceipt = runtimeStore.snapshot().receipts.find((row) =>
      row.toolName === "hub_session_start" && row.sessionId === generatedId
    );
    expect(bootstrapReceipt).toBeDefined();
    expect(bootstrapReceipt?.metadata?.sessionIdSource).toBe("generated");
    expect(bootstrapReceipt?.metadata?.sessionId).toBe(generatedId);
    expect(parsed.frame?.pendingWork).toBeDefined();
    const pending = parsed.frame!.pendingWork!;
    expect(pending.tasks.some((entry) => entry.id === taskId)).toBe(true);
    expect(pending.taskCount).toBeGreaterThanOrEqual(1);
    const seeded = pending.tasks.find((entry) => entry.id === taskId)!;
    expect(seeded.kind).toBe("delegation");
    expect(seeded.ageBucket).toBeDefined();
  });

  it("threads a caller-supplied sessionId through the hook event, receipt, and intent binding", async () => {
    const { getRuntimeStore, toolLoader } = await registeredContextTools();
    const runtimeStore = getRuntimeStore();

    const sessionId = `session_stdio_threading_${randomUUID()}`;
    const entry = toolLoader.getEntry("hub_session_start");
    expect(entry, "hub_session_start should be registered").toBeDefined();
    const response = await entry!.handler({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId,
      sessionIntent: "thread the session id",
      noExternalMemory: true,
      maxFrameTokens: 999_999
    });

    const parsed = JSON.parse(response.content[0]?.text ?? "{}") as {
      session?: { id: string | null; source: string };
    };
    // The caller's id is preserved verbatim with "flag" provenance — never replaced by a mint.
    expect(parsed.session).toEqual({ id: sessionId, source: "flag" });

    const snapshot = runtimeStore.snapshot();
    const hookEvent = snapshot.hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === sessionId
    );
    expect(hookEvent).toBeDefined();
    expect(hookEvent?.metadata?.sessionIdSource).toBe("flag");
    // Hint delivery is finalized against the frame this transport actually returned.
    expect(hookEvent?.metadata?.skillHintDelivery).toMatchObject({
      schemaVersion: "skill-hint-delivery.v1",
      channels: expect.objectContaining({ "context-frame": expect.any(Object) })
    });
    const bootstrapReceipt = snapshot.receipts.find((row) =>
      row.toolName === "hub_session_start" && row.sessionId === sessionId
    );
    expect(bootstrapReceipt?.metadata?.sessionIdSource).toBe("flag");
    // M4: an explicit intent binds only for a caller-supplied session — and here it is one.
    expect(snapshot.receipts.some((row) =>
      row.toolName === "hub_set_session_intent" && row.sessionId === sessionId
    )).toBe(true);
    expect(snapshot.sessions.some((row) => row.id === sessionId)).toBe(true);
  });

  it("does not bind a session intent to a hub-minted session id", async () => {
    const { getRuntimeStore, toolLoader } = await registeredContextTools();
    const runtimeStore = getRuntimeStore();

    const entry = toolLoader.getEntry("hub_session_start");
    const response = await entry!.handler({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionIntent: "no caller session id",
      noExternalMemory: true,
      maxFrameTokens: 999_999
    });

    const parsed = JSON.parse(response.content[0]?.text ?? "{}") as {
      session?: { id: string | null; source: string };
    };
    expect(parsed.session?.source).toBe("generated");
    const generatedId = parsed.session!.id!;
    const snapshot = runtimeStore.snapshot();
    // Binding a hub-minted id would mint a durable session row plus a write-class
    // `hub_set_session_intent` receipt keyed to a UUID nothing will ever read again.
    expect(snapshot.receipts.some((row) =>
      row.toolName === "hub_set_session_intent" && row.sessionId === generatedId
    )).toBe(false);
    expect(snapshot.sessions.some((row) => row.id === generatedId)).toBe(false);
  });
});
