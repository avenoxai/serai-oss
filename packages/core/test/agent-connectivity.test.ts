import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAgentConnectionContract,
  buildAgentDirectory,
  defaultsForSurface,
  evaluateRunLiveness,
  hydrateActorIdentity,
  recordAgentHeartbeat,
  recordAgentHeartbeatOnStore
} from "../src/agent-connectivity.js";
import { actorSupportsSurface, agentSurfacesForActor } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { openAgentHandoff } from "../src/handoff.js";
import type { AgentSurface, HubActor } from "../src/types.js";

const ALL_SURFACES: AgentSurface[] = [
  "codex",
  "claude-code",
  "hermes",
  "openclaw",
  "cursor",
  "chatgpt-desktop",
  "claude-desktop",
  "mcp",
  "cli",
  "skill",
  "web"
];

describe("agentSurfacesForActor / actorSupportsSurface (F1a multi-surface)", () => {
  function actorWith(metadata: Record<string, unknown> | undefined): HubActor {
    const actor = createDemoDataset().actors.find((item) => item.id === "agent_codex")!;
    return { ...actor, surface: "codex", metadata };
  }

  it("returns the full registered set with the primary first, de-duped", () => {
    const actor = actorWith({ surfaces: ["claude-code", "codex", "hermes"] });
    // primary "codex" leads; the metadata list follows minus the duplicate primary.
    expect(agentSurfacesForActor(actor)).toEqual(["codex", "claude-code", "hermes"]);
  });

  it("falls back to [primary] when metadata carries no surfaces list", () => {
    expect(agentSurfacesForActor(actorWith(undefined))).toEqual(["codex"]);
    expect(agentSurfacesForActor(actorWith({ machineLabel: "box" }))).toEqual(["codex"]);
  });

  it("drops non-string and unrecognized surface tokens from the metadata list", () => {
    const actor = actorWith({ surfaces: ["claude-code", "not-a-surface", 42, null, "hermes"] });
    expect(agentSurfacesForActor(actor)).toEqual(["codex", "claude-code", "hermes"]);
  });

  it("actorSupportsSurface matches the primary and every registered metadata surface, nothing else", () => {
    const actor = actorWith({ surfaces: ["codex", "claude-code", "hermes"] });
    expect(actorSupportsSurface(actor, "codex")).toBe(true);
    expect(actorSupportsSurface(actor, "claude-code")).toBe(true);
    expect(actorSupportsSurface(actor, "hermes")).toBe(true);
    expect(actorSupportsSurface(actor, "openclaw")).toBe(false);
    // A single-surface actor only supports its primary (the F1a anti-spoof floor).
    expect(actorSupportsSurface(actorWith(undefined), "claude-code")).toBe(false);
  });
});

describe("defaultsForSurface", () => {
  it.each(ALL_SURFACES)("returns a complete defaults record for surface '%s'", (surface) => {
    const defaults = defaultsForSurface(surface);
    expect(defaults).toEqual({
      label: expect.any(String),
      family: expect.any(String),
      primaryMode: expect.any(String),
      fallbackModes: expect.any(Array),
      capabilities: expect.any(Array),
      heartbeatRecommended: expect.any(Boolean),
      webhookRecommended: expect.any(Boolean)
    });
    expect(defaults.label.length).toBeGreaterThan(0);
  });

  it("codex is a coding-agent CLI with heartbeat but no webhook", () => {
    const defaults = defaultsForSurface("codex");
    expect(defaults.label).toBe("Codex");
    expect(defaults.family).toBe("coding-agent");
    expect(defaults.primaryMode).toBe("cli");
    expect(defaults.heartbeatRecommended).toBe(true);
    expect(defaults.webhookRecommended).toBe(false);
    expect(defaults.capabilities).toEqual(
      expect.arrayContaining(["context-read", "tool-routing", "receipt-write", "memory-write", "skill-forge", "heartbeat"])
    );
  });

  it("claude-code mirrors codex defaults except for label", () => {
    const codex = defaultsForSurface("codex");
    const claude = defaultsForSurface("claude-code");
    expect(claude.family).toBe(codex.family);
    expect(claude.primaryMode).toBe(codex.primaryMode);
    expect(claude.heartbeatRecommended).toBe(codex.heartbeatRecommended);
    expect(claude.webhookRecommended).toBe(codex.webhookRecommended);
    expect(claude.label).toBe("Claude Code");
  });

  it("hermes is a hybrid automation-runtime with both heartbeat and webhook", () => {
    const defaults = defaultsForSurface("hermes");
    expect(defaults.family).toBe("automation-runtime");
    expect(defaults.primaryMode).toBe("hybrid");
    expect(defaults.heartbeatRecommended).toBe(true);
    expect(defaults.webhookRecommended).toBe(true);
    expect(defaults.capabilities).toContain("webhook-events");
  });

  it("openclaw matches hermes hybrid+webhook posture", () => {
    const defaults = defaultsForSurface("openclaw");
    expect(defaults.family).toBe("automation-runtime");
    expect(defaults.primaryMode).toBe("hybrid");
    expect(defaults.webhookRecommended).toBe(true);
  });

  it("cursor is an ide-agent CLI with heartbeat", () => {
    const defaults = defaultsForSurface("cursor");
    expect(defaults.family).toBe("ide-agent");
    expect(defaults.primaryMode).toBe("cli");
    expect(defaults.heartbeatRecommended).toBe(true);
    expect(defaults.webhookRecommended).toBe(false);
  });

  it("chatgpt-desktop is an mcp desktop-agent with no heartbeat", () => {
    const defaults = defaultsForSurface("chatgpt-desktop");
    expect(defaults.family).toBe("desktop-agent");
    expect(defaults.primaryMode).toBe("mcp");
    expect(defaults.heartbeatRecommended).toBe(false);
    expect(defaults.webhookRecommended).toBe(false);
  });

  it("claude-desktop mirrors chatgpt-desktop posture", () => {
    const ctx = defaultsForSurface("chatgpt-desktop");
    const cld = defaultsForSurface("claude-desktop");
    expect(cld.family).toBe(ctx.family);
    expect(cld.primaryMode).toBe(ctx.primaryMode);
    expect(cld.heartbeatRecommended).toBe(ctx.heartbeatRecommended);
    expect(cld.webhookRecommended).toBe(ctx.webhookRecommended);
  });

  it("mcp generic-agent uses mcp primaryMode without heartbeat", () => {
    const defaults = defaultsForSurface("mcp");
    expect(defaults.family).toBe("generic-agent");
    expect(defaults.primaryMode).toBe("mcp");
    expect(defaults.heartbeatRecommended).toBe(false);
  });

  it("cli generic-agent uses cli primaryMode with heartbeat", () => {
    const defaults = defaultsForSurface("cli");
    expect(defaults.family).toBe("generic-agent");
    expect(defaults.primaryMode).toBe("cli");
    expect(defaults.heartbeatRecommended).toBe(true);
  });

  it("skill generic-agent primaryMode is 'skill'", () => {
    const defaults = defaultsForSurface("skill");
    expect(defaults.primaryMode).toBe("skill");
    expect(defaults.heartbeatRecommended).toBe(false);
  });

  it("web exposes context-read, receipt-write, and task-origination", () => {
    const defaults = defaultsForSurface("web");
    expect(defaults.label).toBe("Web Control Plane");
    // task-origination lands with the non-coder intake valve (Gap 1): the web human can now
    // originate governed work via enqueue_task / start_run on /api/graph/mutations.
    expect(defaults.capabilities).toEqual(["context-read", "receipt-write", "task-origination"]);
    expect(defaults.heartbeatRecommended).toBe(false);
    expect(defaults.webhookRecommended).toBe(false);
  });
});

describe("hydrateActorIdentity", () => {
  function baseActor(overrides: Partial<HubActor> = {}): HubActor {
    return {
      id: "agent_x",
      workspaceId: "ws_demo",
      ownerId: "user_avenox",
      surface: "codex",
      label: "Codex Custom",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Codex Display",
      ...overrides
    };
  }

  it("preserves all explicit identity fields when present", () => {
    const actor = baseActor({ label: "Explicit Label" });
    const hydrated = hydrateActorIdentity(actor);
    expect(hydrated.label).toBe("Explicit Label");
    expect(hydrated.runtimeFamily).toBe("coding-agent");
    expect(hydrated.connectionMode).toBe("cli");
    expect(hydrated.capabilities).toEqual(["context-read", "tool-routing", "receipt-write"]);
    expect(hydrated.displayName).toBe("Codex Display");
  });

  it("fills label from surface defaults when label is empty", () => {
    const actor = baseActor({ label: "" });
    const hydrated = hydrateActorIdentity(actor);
    expect(hydrated.label).toBe("Codex");
  });

  it("fills runtimeFamily from surface defaults when missing", () => {
    const actor = baseActor({ runtimeFamily: "" as unknown as HubActor["runtimeFamily"] });
    const hydrated = hydrateActorIdentity(actor);
    expect(hydrated.runtimeFamily).toBe("coding-agent");
  });

  it("fills connectionMode from surface defaults when missing", () => {
    const actor = baseActor({ connectionMode: "" as unknown as HubActor["connectionMode"] });
    const hydrated = hydrateActorIdentity(actor);
    expect(hydrated.connectionMode).toBe("cli");
  });

  it("fills capabilities from surface defaults when empty", () => {
    const actor = baseActor({ capabilities: [] });
    const hydrated = hydrateActorIdentity(actor);
    expect(hydrated.capabilities).toEqual(defaultsForSurface("codex").capabilities);
  });

  it("does not mutate the input actor", () => {
    const actor = baseActor({ label: "" });
    const before = JSON.parse(JSON.stringify(actor));
    hydrateActorIdentity(actor);
    expect(actor).toEqual(before);
  });

  it("uses the surface from the actor — not a parameter — to look up defaults", () => {
    const actor = baseActor({ surface: "hermes", label: "" });
    const hydrated = hydrateActorIdentity(actor);
    expect(hydrated.label).toBe("Hermes");
  });
});

describe("buildAgentDirectory", () => {
  it("returns one directory entry per actor when no projectId is given", () => {
    const dataset = createDemoDataset();
    const directory = buildAgentDirectory(dataset, "ws_demo");
    expect(directory).toHaveLength(dataset.actors.length);
  });

  it("each entry exposes the expected shape", () => {
    const dataset = createDemoDataset();
    const directory = buildAgentDirectory(dataset, "ws_demo");
    expect(directory[0]).toEqual({
      actorId: expect.any(String),
      label: expect.any(String),
      displayName: expect.any(String),
      surface: expect.any(String),
      runtimeFamily: expect.any(String),
      connectionMode: expect.any(String),
      projectId: expect.any(String),
      capabilities: expect.any(Array)
    });
  });

  it("excludes actors from other workspaces", () => {
    const dataset = createDemoDataset();
    const directory = buildAgentDirectory(dataset, "ws_does_not_exist");
    expect(directory).toEqual([]);
  });

  it("when projectId is set, includes actors with that projectId AND actors with no projectId", () => {
    const dataset = createDemoDataset();
    // Add a workspace-scoped actor with no projectId so we can prove inclusion.
    dataset.actors.push({
      id: "agent_global",
      workspaceId: "ws_demo",
      ownerId: "user_avenox",
      surface: "mcp",
      label: "Global MCP",
      runtimeFamily: "generic-agent",
      connectionMode: "mcp",
      capabilities: ["context-read"],
      displayName: "Global MCP"
    });
    const directory = buildAgentDirectory(dataset, "ws_demo", "proj_serai");
    const ids = directory.map((entry) => entry.actorId);
    expect(ids).toContain("agent_codex"); // project-scoped match
    expect(ids).toContain("agent_global"); // unscoped, but included by !projectId clause
  });

  it("when projectId is set, excludes actors scoped to other projects", () => {
    const dataset = createDemoDataset();
    // Add an actor scoped to a different project.
    dataset.actors.push({
      id: "agent_other_project",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      ownerId: "user_avenox",
      surface: "cli",
      label: "Other Project CLI",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Other Project CLI"
    });
    const directory = buildAgentDirectory(dataset, "ws_demo", "proj_serai");
    const ids = directory.map((entry) => entry.actorId);
    expect(ids).not.toContain("agent_other_project");
  });

  it("hydrates entries through hydrateActorIdentity (so empty labels are filled)", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_hollow",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_avenox",
      surface: "hermes",
      label: "", // empty triggers hydration default
      runtimeFamily: "automation-runtime",
      connectionMode: "hybrid",
      capabilities: [],
      displayName: "Hollow Hermes"
    });
    const directory = buildAgentDirectory(dataset, "ws_demo");
    const hollow = directory.find((entry) => entry.actorId === "agent_hollow");
    expect(hollow?.label).toBe("Hermes");
    expect(hollow?.capabilities.length).toBeGreaterThan(0);
  });

  it("omitting projectId returns ALL workspace actors (project-scoped and unscoped alike)", () => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_alt_proj",
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      ownerId: "user_avenox",
      surface: "cli",
      label: "Alt",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Alt CLI"
    });
    const directory = buildAgentDirectory(dataset, "ws_demo");
    const ids = directory.map((entry) => entry.actorId);
    expect(ids).toContain("agent_alt_proj");
    expect(ids).toContain("agent_codex");
  });
});

describe("buildAgentConnectionContract", () => {
  it("uses the actor's surface when both actor and surface are passed (actor wins)", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_hermes");
    expect(actor).toBeDefined();
    const contract = buildAgentConnectionContract({ actor, surface: "web" });
    expect(contract.surface).toBe("hermes");
    expect(contract.label).toBe("Hermes");
    expect(contract.actorId).toBe("agent_hermes");
  });

  it("falls back to defaults for the given surface when no actor is provided", () => {
    const contract = buildAgentConnectionContract({ surface: "mcp" });
    expect(contract.surface).toBe("mcp");
    expect(contract.label).toBe("MCP Client");
    expect(contract.runtimeFamily).toBe("generic-agent");
    expect(contract.primaryMode).toBe("mcp");
    expect(contract.actorId).toBeUndefined();
  });

  it("emits MCP-style hooks for mcp primaryMode", () => {
    const contract = buildAgentConnectionContract({ surface: "mcp" });
    expect(contract.hooks).toEqual({
      sessionStart: "hub_hook_event: SessionStart",
      preToolUse: "hub_hook_event: PreToolUse",
      postToolUse: "hub_record_receipt or hub_hook_event: PostToolUse",
      stop: "hub_hook_event: Stop"
    });
  });

  it("emits CLI-style hooks for cli primaryMode", () => {
    const contract = buildAgentConnectionContract({ surface: "cli" });
    expect(contract.hooks).toEqual({
      sessionStart: "hub session-start --harness",
      preToolUse: "hub hook-pretool",
      postToolUse: "hub hook-posttool",
      stop: "hub hook-stop"
    });
  });

  it("recommends heartbeat at 60s for codex, hermes, cli, cursor, openclaw, claude-code", () => {
    for (const surface of ["codex", "hermes", "cli", "cursor", "openclaw", "claude-code"] as const) {
      const contract = buildAgentConnectionContract({ surface });
      expect(contract.heartbeat.recommended).toBe(true);
      expect(contract.heartbeat.intervalSeconds).toBe(60);
      expect(contract.heartbeat.required).toBe(false);
    }
  });

  it("does not recommend heartbeat for desktop/mcp/skill/web surfaces", () => {
    for (const surface of ["chatgpt-desktop", "claude-desktop", "mcp", "skill", "web"] as const) {
      const contract = buildAgentConnectionContract({ surface });
      expect(contract.heartbeat.recommended).toBe(false);
      expect(contract.heartbeat.intervalSeconds).toBeUndefined();
    }
  });

  it("webhook.recommended follows actor capabilities when actor has 'webhook-events'", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_hermes");
    const contract = buildAgentConnectionContract({ actor, surface: "hermes" });
    expect(contract.webhook.recommended).toBe(true);
    expect(contract.webhook.endpointName).toBe("hub_agent_event");
  });

  it("webhook.recommended is false when actor capabilities do not include 'webhook-events'", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex");
    const contract = buildAgentConnectionContract({ actor, surface: "codex" });
    expect(contract.webhook.recommended).toBe(false);
  });

  it("webhook.recommended falls back to surface defaults when no actor is provided", () => {
    expect(buildAgentConnectionContract({ surface: "hermes" }).webhook.recommended).toBe(true);
    expect(buildAgentConnectionContract({ surface: "codex" }).webhook.recommended).toBe(false);
  });

  it("returns the canonical consistencyRule string", () => {
    const contract = buildAgentConnectionContract({ surface: "codex" });
    expect(contract.consistencyRule).toBe(
      "Do not rely on a passive webhook as the only trust boundary. Every meaningful action still needs a pre-tool decision and a post-tool receipt through CLI or MCP."
    );
  });

  it("returns canonical heartbeat reason strings", () => {
    const recommended = buildAgentConnectionContract({ surface: "codex" });
    const unrecommended = buildAgentConnectionContract({ surface: "mcp" });
    expect(recommended.heartbeat.reason).toContain("Heartbeat improves session continuity");
    expect(unrecommended.heartbeat.reason).toContain("Desktop/MCP clients stay consistent");
  });

  it("returns canonical webhook reason strings", () => {
    const recommended = buildAgentConnectionContract({ surface: "hermes" });
    const unrecommended = buildAgentConnectionContract({ surface: "codex" });
    expect(recommended.webhook.reason).toContain("Programmable runtimes");
    expect(unrecommended.webhook.reason).toContain("Do not require webhooks");
  });

  it("includes the actor displayName when actor is present", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex");
    const contract = buildAgentConnectionContract({ actor, surface: "codex" });
    expect(contract.displayName).toBe("Codex");
  });

  it("displayName is undefined when no actor is provided", () => {
    const contract = buildAgentConnectionContract({ surface: "codex" });
    expect(contract.displayName).toBeUndefined();
  });

  it("fallbackModes include the surface defaults' fallbackModes", () => {
    const contract = buildAgentConnectionContract({ surface: "codex" });
    expect(contract.fallbackModes).toEqual(["skill", "mcp"]);
  });
});

describe("recordAgentHeartbeat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults status to 'online' when none is provided", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(result.status).toBe("online");
  });

  it("honors explicit status values ('idle' / 'offline')", () => {
    const dataset = createDemoDataset();
    expect(
      recordAgentHeartbeat({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        status: "idle"
      }).status
    ).toBe("idle");
    expect(
      recordAgentHeartbeat({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        surface: "codex",
        status: "offline"
      }).status
    ).toBe("offline");
  });

  it("returns observedAt as an ISO timestamp matching the frozen clock", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(result.observedAt).toBe("2026-05-17T12:00:00.000Z");
    expect(Number.isNaN(Date.parse(result.observedAt))).toBe(false);
  });

  it("returns the connection contract for the actor when actor is known", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_hermes",
      surface: "hermes"
    });
    expect(result.contract.surface).toBe("hermes");
    expect(result.contract.actorId).toBe("agent_hermes");
    expect(result.contract.heartbeat.recommended).toBe(true);
  });

  it("returns a bounded presence record instead of a receipt", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(result.heartbeat).toMatchObject({
      id: "agent-heartbeat:ws_demo:agent_codex:codex",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      status: "online",
      observedAt: "2026-05-17T12:00:00.000Z"
    });
    expect(result).not.toHaveProperty("receipt");
  });

  it("store-backed ticks upsert presence without appending receipts", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const before = store.snapshot().receipts.length;

    recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    vi.setSystemTime(new Date("2026-05-17T12:01:00.000Z"));
    recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      status: "idle"
    });
    expect(store.snapshot().receipts).toHaveLength(before);
    expect(store.listAgentHeartbeats({ workspaceId: "ws_demo", actorId: "agent_codex", surface: "codex" }))
      .toEqual([expect.objectContaining({ status: "idle", observedAt: "2026-05-17T12:01:00.000Z" })]);
  });

  it("preserves custom metadata on the presence row", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex",
      metadata: { build: "abc123" }
    });
    expect(result.heartbeat.metadata).toEqual({ build: "abc123" });
  });

  it("unknown actor still returns a surface-default contract with no actor metadata", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_unknown",
      surface: "mcp"
    });
    expect(result.contract.surface).toBe("mcp");
    expect(result.contract.actorId).toBeUndefined();
    expect(result.contract.label).toBe("MCP Client");
    expect(result.contract.heartbeat.recommended).toBe(false);
  });

  it("wrong workspace produces a contract from surface defaults, not from the actor row", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_other",
      actorId: "agent_codex",
      surface: "cli"
    });
    expect(result.contract.actorId).toBeUndefined();
    expect(result.contract.surface).toBe("cli");
    expect(result.contract.label).toBe("CLI Agent");
  });

  // -------------------------------------------------------------------
  // P3.R4 — pull-inbox
  // -------------------------------------------------------------------
  it("returns an empty inbox + latestSequence 0 without changing the presence record", () => {
    const dataset = createDemoDataset();
    const result = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton"
    });

    expect(result.openHandoffs).toHaveLength(0);
    expect(result.waitingTasks).toHaveLength(0);
    expect(result.warRoomEvents).toHaveLength(0);
    expect(result.latestSequence).toBe(0);

    expect(result.heartbeat).toMatchObject({
      sessionId: "session_skeleton",
      metadata: {},
      observedAt: result.observedAt
    });
  });

  it("returns the actor's waiting_agent tasks and open handoffs, excluding others (read-only)", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    // Tasks: one waiting for codex, one waiting for hermes, one completed for codex.
    store.delegateTask({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", instructions: "waiting codex", assignedActorId: "agent_codex" });
    store.delegateTask({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", instructions: "waiting hermes", assignedActorId: "agent_hermes" });
    const done = store.delegateTask({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", instructions: "done codex", assignedActorId: "agent_codex" });
    store.completeWorkflowTask({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", taskId: done.task.id, status: "succeeded", safeResult: { ok: true } });

    // Handoffs targeting codex with three statuses; only the open one should surface.
    const base = openAgentHandoff({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", sourceActorId: "agent_hermes", targetActorId: "agent_codex", task: "review the fan-out" }).handoff;
    dataset.handoffs.push({ ...base, id: "handoff_open", status: "open" });
    dataset.handoffs.push({ ...base, id: "handoff_loaded", status: "loaded" });
    dataset.handoffs.push({ ...base, id: "handoff_expired", status: "expired" });

    const tasksBefore = dataset.workflowTasks.length;
    const handoffsBefore = dataset.handoffs.length;

    const result = recordAgentHeartbeat({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" });

    expect(result.waitingTasks).toHaveLength(1);
    expect(result.waitingTasks[0]!.assignedActorId).toBe("agent_codex");
    expect(result.waitingTasks[0]!.status).toBe("waiting_agent");
    expect(result.openHandoffs.map((handoff) => handoff.id)).toEqual(["handoff_open"]);

    // Pure read — the heartbeat never mutates the dataset.
    expect(dataset.workflowTasks).toHaveLength(tasksBefore);
    expect(dataset.handoffs).toHaveLength(handoffsBefore);
  });

  it("keeps a project heartbeat inbox inside the requested project while an unscoped heartbeat stays workspace-wide", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const projectIds = ["proj_serai", "proj_avenoxos"] as const;

    for (const projectId of projectIds) {
      store.delegateTask({
        workspaceId: "ws_demo",
        projectId,
        actorId: "agent_hermes",
        surface: "hermes",
        instructions: `waiting in ${projectId}`,
        assignedActorId: "agent_codex"
      });
      dataset.handoffs.push(openAgentHandoff({
        dataset,
        workspaceId: "ws_demo",
        projectId,
        sourceActorId: "agent_hermes",
        targetActorId: "agent_codex",
        task: `handoff in ${projectId}`
      }).handoff);
    }

    const scoped = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    const unscoped = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(scoped.waitingTasks.map((task) => task.projectId)).toEqual(["proj_serai"]);
    expect(scoped.openHandoffs.map((handoff) => handoff.projectId)).toEqual(["proj_serai"]);
    expect(unscoped.waitingTasks.map((task) => task.projectId)).toEqual(projectIds);
    expect(unscoped.openHandoffs.map((handoff) => handoff.projectId)).toEqual(projectIds);
  });

  it("shows workspace-global rows to a project heartbeat and never rows of a sibling project, another actor or another workspace", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const task = store.delegateTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_hermes",
      surface: "hermes",
      instructions: "waiting in the requested project",
      assignedActorId: "agent_codex"
    }).task;
    const handoff = openAgentHandoff({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sourceActorId: "agent_hermes",
      targetActorId: "agent_codex",
      task: "handoff in the requested project"
    }).handoff;
    dataset.workflowTasks.push(
      { ...task, id: "task_global", projectId: undefined, scope: "global" },
      { ...task, id: "task_sibling", projectId: "proj_avenoxos" },
      // A row that claims global scope but carries a sibling project id stays that project's row.
      { ...task, id: "task_mislabelled", projectId: "proj_avenoxos", scope: "global" },
      { ...task, id: "task_other_actor", assignedActorId: "agent_hermes" },
      { ...task, id: "task_unassigned", assignedActorId: undefined },
      { ...task, id: "task_other_workspace", workspaceId: "ws_other" },
      { ...task, id: "task_other_workspace_global", workspaceId: "ws_other", projectId: undefined, scope: "global" }
    );
    dataset.handoffs.push(
      { ...handoff, id: "handoff_project" },
      { ...handoff, id: "handoff_global", projectId: undefined, scope: "global" },
      { ...handoff, id: "handoff_sibling", projectId: "proj_avenoxos" },
      { ...handoff, id: "handoff_mislabelled", projectId: "proj_avenoxos", scope: "global" },
      { ...handoff, id: "handoff_other_actor", targetActorId: "agent_hermes" },
      { ...handoff, id: "handoff_untargeted", targetActorId: undefined },
      { ...handoff, id: "handoff_other_workspace", workspaceId: "ws_other" },
      { ...handoff, id: "handoff_other_workspace_global", workspaceId: "ws_other", projectId: undefined, scope: "global" }
    );

    const scoped = recordAgentHeartbeat({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" });
    expect(scoped.waitingTasks.map((item) => item.id).sort()).toEqual([task.id, "task_global"].sort());
    expect(scoped.openHandoffs.map((item) => item.id).sort()).toEqual(["handoff_global", "handoff_project"]);

    const sibling = recordAgentHeartbeat({ dataset, workspaceId: "ws_demo", projectId: "proj_avenoxos", actorId: "agent_codex", surface: "codex" });
    expect(sibling.waitingTasks.map((item) => item.id).sort()).toEqual(["task_global", "task_mislabelled", "task_sibling"]);
    expect(sibling.openHandoffs.map((item) => item.id).sort()).toEqual(["handoff_global", "handoff_mislabelled", "handoff_sibling"]);

    // The other actor's own project heartbeat gets its rows and none of codex's.
    const otherActor = recordAgentHeartbeat({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes", surface: "hermes" });
    expect(otherActor.waitingTasks.map((item) => item.id)).toEqual(["task_other_actor"]);
    expect(otherActor.openHandoffs.map((item) => item.id)).toEqual(["handoff_other_actor"]);

    // Same actor id in another workspace: only that workspace's rows, project or global.
    const otherWorkspace = recordAgentHeartbeat({ dataset, workspaceId: "ws_other", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" });
    expect(otherWorkspace.waitingTasks.map((item) => item.id).sort()).toEqual(["task_other_workspace", "task_other_workspace_global"]);
    expect(otherWorkspace.openHandoffs.map((item) => item.id).sort()).toEqual(["handoff_other_workspace", "handoff_other_workspace_global"]);
  });

  it("returns the war-room delta after sinceSequence and empty when the cursor is omitted", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    for (let index = 0; index < 3; index += 1) {
      store.emitWarRoomEvent({ workspaceId: "ws_demo", projectId: "proj_serai", eventType: "tool_call_started", surface: "codex", actorId: "agent_codex", title: `event ${index}` });
    }

    // A: with a cursor, only events with sequence > sinceSequence are returned.
    const withCursor = recordAgentHeartbeat({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", sinceSequence: 2 });
    expect(withCursor.warRoomEvents).toHaveLength(1);
    expect(withCursor.warRoomEvents[0]!.sequence).toBe(3);
    expect(withCursor.latestSequence).toBe(3);

    // B: omitting the cursor returns no replay, but latestSequence still reports the head.
    const noCursor = recordAgentHeartbeat({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" });
    expect(noCursor.warRoomEvents).toHaveLength(0);
    expect(noCursor.latestSequence).toBe(3);
  });
});

describe("evaluateRunLiveness — P4.R6 dead-man liveness (pure evaluator; host materializes)", () => {
  const BASE = "2026-05-30T12:00:00.000Z";
  const baseMs = Date.parse(BASE);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(BASE));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function seedRunWithWaitingTask() {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      title: "liveness run"
    }).run;
    const created = store.createWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "manual",
      title: "do the thing",
      runId: run.id,
      assignedActorId: "agent_codex",
      requiresApproval: false
    });
    // A non-gated manual task lands waiting on the agent — exactly the stall surface.
    expect(created.task.status).toBe("waiting_agent");
    return { dataset, store, run };
  }

  it("escalates a run with work waiting whose last sign of life is older than the interval", () => {
    const { store, run } = seedRunWithWaitingTask();

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 120_000
    });

    expect(descriptor.action).toBe("checkpoint-and-escalate");
    expect(descriptor.openTaskCount).toBe(1);
    // No heartbeat yet → the liveness floor is the run start.
    expect(descriptor.stalledSince).toBe(run.startedAt);
    expect(descriptor.suggestedCheckpointName).toContain(run.id);
    expect(descriptor.evaluatedAtMs).toBe(baseMs + 120_000);
  });

  it("stays quiet while a heartbeat sits inside the interval", () => {
    const { store, run } = seedRunWithWaitingTask();

    // A heartbeat 30s after the run start; the receipt stamps the fake clock.
    vi.setSystemTime(new Date(baseMs + 30_000));
    const beat = recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 60_000 // 30s since the beat < 60s interval
    });

    expect(descriptor.action).toBe("none");
    expect(descriptor.stalledSince).toBe(beat.heartbeat.observedAt);
    expect(descriptor.openTaskCount).toBe(1);
  });

  it("uses a stable escalation idempotency key only after the heartbeat threshold is crossed", () => {
    const { store, run } = seedRunWithWaitingTask();

    vi.setSystemTime(new Date(baseMs + 30_000));
    const beat = recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    const preThreshold = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 89_999
    });
    expect(preThreshold.action).toBe("none");
    expect(preThreshold.stalledSince).toBe(beat.heartbeat.observedAt);
    expect(preThreshold.escalationIdempotencyKey).toBeUndefined();

    const firstPostThreshold = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 90_000
    });
    const secondPostThreshold = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 120_000
    });
    expect(firstPostThreshold.action).toBe("checkpoint-and-escalate");
    expect(secondPostThreshold.action).toBe("checkpoint-and-escalate");
    expect(firstPostThreshold.escalationIdempotencyKey).toMatch(/^run-liveness:/);
    expect(secondPostThreshold.escalationIdempotencyKey).toBe(firstPostThreshold.escalationIdempotencyKey);

    const firstEvent = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      surface: "codex",
      eventType: "RunLivenessEscalated",
      status: "blocked",
      title: "Agent liveness escalated",
      safePayload: { stalledSince: firstPostThreshold.stalledSince },
      idempotencyKey: firstPostThreshold.escalationIdempotencyKey
    });
    const replayedEvent = store.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      surface: "codex",
      eventType: "RunLivenessEscalated",
      status: "blocked",
      title: "Agent liveness escalated",
      safePayload: { stalledSince: secondPostThreshold.stalledSince },
      idempotencyKey: secondPostThreshold.escalationIdempotencyKey
    });

    expect(replayedEvent.id).toBe(firstEvent.id);
    expect(
      store.snapshot().runEvents.filter((event) => event.runId === run.id && event.eventType === "RunLivenessEscalated")
    ).toHaveLength(1);
  });

  it("returns none when the run has no waiting_agent tasks", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }).run;

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 999_000
    });

    expect(descriptor.action).toBe("none");
    expect(descriptor.reason).toMatch(/no waiting_agent tasks/i);
  });

  it("ignores waiting work assigned to a different actor on the same run", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    }).run;
    const created = store.createWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "manual",
      title: "work for another actor",
      runId: run.id,
      assignedActorId: "agent_hermes",
      requiresApproval: false
    });
    expect(created.task.status).toBe("waiting_agent");
    expect(created.task.assignedActorId).toBe("agent_hermes");

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 999_000
    });

    expect(descriptor.action).toBe("none");
    expect(descriptor.openTaskCount).toBeUndefined();
    expect(descriptor.reason).toMatch(/no waiting_agent tasks/i);
  });

  it.each([
    ["unassigned work its own actor created", { assignedActorId: undefined }, "checkpoint-and-escalate", 2],
    ["unassigned work it claimed", { assignedActorId: undefined, actorId: "agent_hermes", claimedByActorId: "agent_codex" }, "checkpoint-and-escalate", 2],
    ["unassigned work another actor created", { assignedActorId: undefined, actorId: "agent_hermes" }, "checkpoint-and-escalate", 1],
    ["unassigned work another actor claimed", { assignedActorId: undefined, claimedByActorId: "agent_hermes" }, "checkpoint-and-escalate", 1],
    ["its own work on the same run id in another workspace", { workspaceId: "ws_other" }, "checkpoint-and-escalate", 1],
    ["its own work on another run", { runId: "run_elsewhere" }, "checkpoint-and-escalate", 1]
  ] as const)("counts %s by the lane rule", (_label, overrides, action, openTaskCount) => {
    const { dataset, store, run } = seedRunWithWaitingTask();
    const seeded = dataset.workflowTasks.find((task) => task.runId === run.id)!;
    dataset.workflowTasks.push({ ...seeded, id: "task_extra", ...overrides });

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 999_000
    });

    expect(descriptor.action).toBe(action);
    expect(descriptor.openTaskCount).toBe(openTaskCount);
  });

  it("still escalates a silent run whose only waiting work is unassigned work its actor created", () => {
    const { dataset, store, run } = seedRunWithWaitingTask();
    const seeded = dataset.workflowTasks.find((task) => task.runId === run.id)!;
    seeded.assignedActorId = undefined;

    const input = { dataset: store.snapshot(), workspaceId: "ws_demo", projectId: "proj_serai", runId: run.id, intervalSeconds: 60, nowMs: baseMs + 999_000 };
    const own = evaluateRunLiveness({ ...input, actorId: "agent_codex" });
    expect(own.action).toBe("checkpoint-and-escalate");
    expect(own.openTaskCount).toBe(1);

    // Evaluated for an actor that neither created, claimed nor was assigned the work: nothing is waiting on it.
    const stranger = evaluateRunLiveness({ ...input, actorId: "agent_hermes" });
    expect(stranger.action).toBe("none");
    expect(stranger.reason).toMatch(/no waiting_agent tasks/i);
  });

  it("never lets sibling-project rows change a project-scoped liveness decision", () => {
    const { dataset, store, run } = seedRunWithWaitingTask();
    const ownTask = dataset.workflowTasks.find((task) => task.runId === run.id)!;
    ownTask.status = "succeeded";
    dataset.workflowTasks.push({
      ...ownTask,
      id: "task_sibling_project_collision",
      projectId: "proj_avenoxos",
      status: "waiting_agent"
    });
    const heartbeats = dataset.agentHeartbeats ??= [];
    const siblingHeartbeat = recordAgentHeartbeat({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex"
    }).heartbeat;
    heartbeats.push({
      ...siblingHeartbeat,
      id: "heartbeat_sibling_project",
      observedAt: new Date(baseMs + 990_000).toISOString()
    });

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 999_000
    });

    expect(descriptor.action).toBe("none");
    expect(descriptor.reason).toMatch(/no waiting_agent tasks/i);
  });

  it("never escalates a terminal run even with stale work still waiting", () => {
    const { store, run } = seedRunWithWaitingTask();
    store.finishRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      summary: "done"
    });

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs + 999_000
    });

    expect(descriptor.action).toBe("none");
    expect(descriptor.reason).toMatch(/terminal/i);
  });

  it("returns none for an unknown run id", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });

    const descriptor = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      runId: "run_does_not_exist",
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: baseMs
    });

    expect(descriptor.action).toBe("none");
    expect(descriptor.reason).toMatch(/not found/i);
  });

  it("HARD INVARIANT: the evaluator mutates nothing — no checkpoint, receipt, or run event is written", () => {
    const { store, run } = seedRunWithWaitingTask();
    const snap = store.snapshot();
    const before = {
      runs: snap.runs.length,
      receipts: snap.receipts.length,
      runEvents: snap.runEvents.length,
      versions: snap.resourceVersions.length,
      warRoom: snap.warRoomEvents.length
    };

    // Evaluate twice; a pure function returns an identical descriptor and touches no state.
    const args = {
      dataset: snap,
      workspaceId: "ws_demo" as const,
      projectId: "proj_serai" as const,
      runId: run.id,
      actorId: "agent_codex" as const,
      intervalSeconds: 60,
      nowMs: baseMs + 120_000
    };
    const a = evaluateRunLiveness(args);
    const b = evaluateRunLiveness(args);
    expect(a).toEqual(b);
    expect(a.action).toBe("checkpoint-and-escalate");

    const after = store.snapshot();
    expect(after.runs.length).toBe(before.runs);
    expect(after.receipts.length).toBe(before.receipts);
    expect(after.runEvents.length).toBe(before.runEvents);
    expect(after.resourceVersions.length).toBe(before.versions);
    expect(after.warRoomEvents.length).toBe(before.warRoom);
  });
});
