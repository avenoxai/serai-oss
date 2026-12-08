import { sha256 } from "./receipt.js";
import type {
  AgentCapability,
  AgentConnectionContract,
  AgentConnectionMode,
  AgentDirectoryEntry,
  AgentHandoff,
  AgentHeartbeat,
  AgentRuntimeFamily,
  AgentSurface,
  HubActor,
  HubDataset,
  RunStatus,
  UUID,
  WarRoomEvent,
  WorkflowTask
} from "./types.js";

type SurfaceDefaults = {
  label: string;
  family: AgentRuntimeFamily;
  primaryMode: AgentConnectionMode;
  fallbackModes: AgentConnectionMode[];
  capabilities: AgentCapability[];
  heartbeatRecommended: boolean;
  webhookRecommended: boolean;
};

const baseCapabilities: AgentCapability[] = ["context-read", "tool-routing", "receipt-write", "approval-request"];

const surfaceDefaults: Record<AgentSurface, SurfaceDefaults> = {
  codex: {
    label: "Codex",
    family: "coding-agent",
    primaryMode: "cli",
    fallbackModes: ["skill", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge", "heartbeat"],
    heartbeatRecommended: true,
    webhookRecommended: false
  },
  "claude-code": {
    label: "Claude Code",
    family: "coding-agent",
    primaryMode: "cli",
    fallbackModes: ["skill", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge", "heartbeat"],
    heartbeatRecommended: true,
    webhookRecommended: false
  },
  hermes: {
    label: "Hermes",
    family: "automation-runtime",
    primaryMode: "hybrid",
    fallbackModes: ["cli", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge", "heartbeat", "webhook-events"],
    heartbeatRecommended: true,
    webhookRecommended: true
  },
  flowly: {
    label: "Flowly",
    family: "coding-agent",
    primaryMode: "mcp",
    fallbackModes: ["skill", "cli"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge"],
    heartbeatRecommended: false,
    webhookRecommended: false
  },
  openclaw: {
    label: "OpenClaw",
    family: "automation-runtime",
    primaryMode: "hybrid",
    fallbackModes: ["cli", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge", "heartbeat", "webhook-events"],
    heartbeatRecommended: true,
    webhookRecommended: true
  },
  cursor: {
    label: "Cursor",
    family: "ide-agent",
    primaryMode: "cli",
    fallbackModes: ["skill", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge", "heartbeat"],
    heartbeatRecommended: true,
    webhookRecommended: false
  },
  "chatgpt-desktop": {
    label: "ChatGPT Desktop",
    family: "desktop-agent",
    primaryMode: "mcp",
    fallbackModes: ["cli"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge"],
    heartbeatRecommended: false,
    webhookRecommended: false
  },
  "claude-desktop": {
    label: "Claude Desktop",
    family: "desktop-agent",
    primaryMode: "mcp",
    fallbackModes: ["cli"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge"],
    heartbeatRecommended: false,
    webhookRecommended: false
  },
  mcp: {
    label: "MCP Client",
    family: "generic-agent",
    primaryMode: "mcp",
    fallbackModes: ["cli"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge"],
    heartbeatRecommended: false,
    webhookRecommended: false
  },
  cli: {
    label: "CLI Agent",
    family: "generic-agent",
    primaryMode: "cli",
    fallbackModes: ["skill", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge", "heartbeat"],
    heartbeatRecommended: true,
    webhookRecommended: false
  },
  skill: {
    label: "Skill Package",
    family: "generic-agent",
    primaryMode: "skill",
    fallbackModes: ["cli", "mcp"],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge"],
    heartbeatRecommended: false,
    webhookRecommended: false
  },
  web: {
    label: "Web Control Plane",
    family: "generic-agent",
    primaryMode: "mcp",
    fallbackModes: ["cli"],
    // task-origination: the web human can ORIGINATE governed work (enqueue_task / start_run
    // via /api/graph/mutations). Advisory only — consumed for heartbeat/webhook hints, never an
    // authz gate (the seat-role write gate enforces origination authority).
    capabilities: ["context-read", "receipt-write", "task-origination"],
    heartbeatRecommended: false,
    webhookRecommended: false
  },
  "claude-managed-agent": {
    // Anthropic owns the agent loop and reaches the hub over the HTTP MCP tunnel, so
    // it leans on explicit hub_get_context / hub_invoke_tool / hub_record_receipt
    // calls rather than local SessionStart/PreToolUse hooks or heartbeats.
    label: "Claude Managed Agent",
    family: "coding-agent",
    primaryMode: "mcp",
    fallbackModes: [],
    capabilities: [...baseCapabilities, "memory-write", "skill-forge"],
    heartbeatRecommended: false,
    webhookRecommended: false
  }
};

export function defaultsForSurface(surface: AgentSurface): SurfaceDefaults {
  return surfaceDefaults[surface];
}

export function hydrateActorIdentity(actor: HubActor): HubActor {
  const defaults = defaultsForSurface(actor.surface);
  return {
    ...actor,
    label: actor.label || defaults.label,
    runtimeFamily: actor.runtimeFamily || defaults.family,
    connectionMode: actor.connectionMode || defaults.primaryMode,
    capabilities: actor.capabilities?.length ? actor.capabilities : defaults.capabilities
  };
}

export function buildAgentDirectory(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): AgentDirectoryEntry[] {
  return dataset.actors
    .filter((actor) => actor.workspaceId === workspaceId && (!projectId || !actor.projectId || actor.projectId === projectId))
    .map((actor) => hydrateActorIdentity(actor))
    .map((actor) => ({
      actorId: actor.id,
      label: actor.label,
      displayName: actor.displayName,
      surface: actor.surface,
      runtimeFamily: actor.runtimeFamily,
      connectionMode: actor.connectionMode,
      projectId: actor.projectId,
      capabilities: actor.capabilities
    }));
}

export function buildAgentConnectionContract(input: { actor?: HubActor; surface: AgentSurface }): AgentConnectionContract {
  const defaults = defaultsForSurface(input.actor?.surface ?? input.surface);
  const actor = input.actor ? hydrateActorIdentity(input.actor) : undefined;
  const surface = actor?.surface ?? input.surface;
  const label = actor?.label ?? defaults.label;
  const runtimeFamily = actor?.runtimeFamily ?? defaults.family;
  const primaryMode = actor?.connectionMode ?? defaults.primaryMode;
  const fallbackModes = primaryMode === defaults.primaryMode ? defaults.fallbackModes : Array.from(new Set([defaults.primaryMode, ...defaults.fallbackModes]));
  const webhookRecommended = actor?.capabilities?.includes("webhook-events") ?? defaults.webhookRecommended;
  const heartbeatRecommended = actor?.capabilities?.includes("heartbeat") ?? defaults.heartbeatRecommended;

  return {
    actorId: actor?.id,
    label,
    displayName: actor?.displayName,
    surface,
    runtimeFamily,
    primaryMode,
    fallbackModes,
    hooks: {
      sessionStart: primaryMode === "mcp" ? "hub_hook_event: SessionStart" : "hub session-start --harness",
      preToolUse: primaryMode === "mcp" ? "hub_hook_event: PreToolUse" : "hub hook-pretool",
      postToolUse: primaryMode === "mcp" ? "hub_record_receipt or hub_hook_event: PostToolUse" : "hub hook-posttool",
      stop: primaryMode === "mcp" ? "hub_hook_event: Stop" : "hub hook-stop"
    },
    heartbeat: {
      recommended: heartbeatRecommended,
      required: false,
      intervalSeconds: heartbeatRecommended ? 60 : undefined,
      reason: heartbeatRecommended
        ? "Heartbeat improves session continuity and stale-agent detection, but CLI/MCP hooks remain the authoritative action boundary."
        : "Desktop/MCP clients stay consistent through explicit MCP tool calls; a separate heartbeat is optional."
    },
    webhook: {
      recommended: webhookRecommended,
      required: false,
      endpointName: "hub_agent_event",
      reason: webhookRecommended
        ? "Programmable runtimes can push lifecycle and heartbeat events to reduce missed state between long-running sessions."
        : "Do not require webhooks for local coding or desktop agents; they are often unavailable or brittle."
    },
    consistencyRule:
      "Do not rely on a passive webhook as the only trust boundary. Every meaningful action still needs a pre-tool decision and a post-tool receipt through CLI or MCP."
  };
}

export function recordAgentHeartbeat(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  status?: "online" | "idle" | "offline";
  // P3.R4: opt-in war-room delta cursor. Omitting it returns an empty event delta (no
  // replay); supplying it returns only events with sequence > sinceSequence.
  sinceSequence?: number;
  metadata?: Record<string, unknown>;
}): {
  status: "online" | "idle" | "offline";
  observedAt: string;
  contract: AgentConnectionContract;
  heartbeat: AgentHeartbeat;
  // P3.R4 pull-inbox — a read-only view of what is waiting for the beating actor.
  openHandoffs: AgentHandoff[];
  waitingTasks: WorkflowTask[];
  warRoomEvents: WarRoomEvent[];
  latestSequence: number;
} {
  const actor = input.dataset.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
  const contract = buildAgentConnectionContract({ actor, surface: actor?.surface ?? input.surface });
  const observedAt = new Date().toISOString();
  const heartbeatStatus = input.status ?? "online";
  const project = input.projectId
    ? input.dataset.projects.find((item) => item.workspaceId === input.workspaceId && item.id === input.projectId)
    : undefined;
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const heartbeat: AgentHeartbeat = {
    id: `agent-heartbeat:${input.workspaceId}:${input.actorId}:${input.surface}`,
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ownerId: actor?.ownerId ?? project?.ownerId ?? workspace?.ownerId ?? input.actorId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    surface: input.surface,
    status: heartbeatStatus,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    connectionContract: { ...contract },
    metadata: input.metadata ?? {},
    observedAt
  };

  // Pull-inbox: pure reads, no mutation. The hub surfaces what is waiting; the agent
  // decides whether to claim a task, load a handoff, or react to a war-room event.
  // A project heartbeat sees its own project's rows plus workspace-global ones (the scoping rule
  // every other project read uses); only a sibling project's rows are withheld. A row that claims
  // global scope while carrying a project id is treated as that project's row.
  const inInboxScope = (row: { projectId?: UUID }): boolean =>
    !input.projectId || !row.projectId || row.projectId === input.projectId;
  const openHandoffs = (input.dataset.handoffs ?? []).filter(
    (handoff) => handoff.workspaceId === input.workspaceId
      && inInboxScope(handoff)
      && handoff.targetActorId === input.actorId
      && handoff.status === "open"
  );
  const waitingTasks = (input.dataset.workflowTasks ?? []).filter(
    (task) => task.workspaceId === input.workspaceId
      && inInboxScope(task)
      && task.assignedActorId === input.actorId
      && task.status === "waiting_agent"
  );
  const scopedEvents = (input.dataset.warRoomEvents ?? []).filter(
    (event) => event.workspaceId === input.workspaceId && (!input.projectId || event.projectId === input.projectId)
  );
  const latestSequence = scopedEvents.reduce((max, event) => Math.max(max, event.sequence), 0);
  const warRoomEvents = input.sinceSequence !== undefined
    ? scopedEvents.filter((event) => event.sequence > input.sinceSequence!)
    : [];

  return {
    status: heartbeatStatus,
    observedAt,
    contract,
    heartbeat,
    openHandoffs,
    waitingTasks,
    warRoomEvents,
    latestSequence
  };
}

export interface AgentHeartbeatStore {
  snapshot(): HubDataset;
  upsertAgentHeartbeat(heartbeat: AgentHeartbeat): AgentHeartbeat;
}

export function recordAgentHeartbeatOnStore(input: Omit<Parameters<typeof recordAgentHeartbeat>[0], "dataset"> & {
  store: AgentHeartbeatStore;
}): ReturnType<typeof recordAgentHeartbeat> {
  const { store, ...heartbeatInput } = input;
  const result = recordAgentHeartbeat({
    ...heartbeatInput,
    dataset: store.snapshot()
  });
  result.heartbeat = store.upsertAgentHeartbeat(result.heartbeat);
  return result;
}

// P4.R6 dead-man liveness. Terminal runs have nothing left to escalate.
const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(["succeeded", "failed", "cancelled"]);

export interface RunLivenessInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  runId: UUID;
  actorId: UUID;
  // The agent's recommended heartbeat cadence; a run with work waiting whose last beat is
  // older than this is treated as stalled.
  intervalSeconds: number;
  // Injected wall-clock (epoch ms). The evaluator NEVER reads the clock itself.
  nowMs: number;
}

export type RunLivenessAction = "none" | "checkpoint-and-escalate";

export interface RunLivenessDescriptor {
  runId: UUID;
  actorId: UUID;
  action: RunLivenessAction;
  // ISO of the last sign of life (latest bounded heartbeat, else run start).
  stalledSince?: string;
  openTaskCount?: number;
  suggestedCheckpointName?: string;
  escalationIdempotencyKey?: string;
  evaluatedAtMs: number;
  reason: string;
}

export function runLivenessEscalationIdempotencyKey(input: {
  runId: UUID;
  actorId: UUID;
  stalledSince: string;
}): string {
  return `run-liveness:${input.runId}:${input.actorId}:${sha256({ stalledSince: input.stalledSince })}`;
}

/**
 * P4.R6 — the dead-man liveness evaluator. A PURE function over a {@link HubDataset} and an
 * injected wall-clock: it decides whether a run with work still waiting on its agent has gone
 * silent past the heartbeat interval and should be checkpointed + escalated.
 *
 * HARD INVARIANT: no timer/store/new Date() inside. It takes the dataset (not a store), reads
 * the time from `nowMs` only, mutates nothing, runs no LLM, and merely RETURNS a descriptor.
 * The host tick (same boundary as the P4.R2 scheduler) is what materializes the checkpoint,
 * the RunLivenessEscalated run event, and the optional war-room event — never this function.
 */
export function evaluateRunLiveness(input: RunLivenessInput): RunLivenessDescriptor {
  const base = { runId: input.runId, actorId: input.actorId, evaluatedAtMs: input.nowMs };
  const inRequestedProject = (item: { projectId?: UUID; scope?: "global" | "project" }): boolean =>
    item.scope === "global" || (input.projectId ? item.projectId === input.projectId : !item.projectId);

  const run = (input.dataset.runs ?? []).find(
    (item) => item.workspaceId === input.workspaceId && inRequestedProject(item) && item.id === input.runId
  );
  if (!run) {
    return { ...base, action: "none", reason: "Run not found in scope; nothing to evaluate." };
  }
  if (TERMINAL_RUN_STATUSES.has(run.status)) {
    return { ...base, action: "none", reason: `Run is terminal (${run.status}); nothing to escalate.` };
  }

  const openTaskCount = (input.dataset.workflowTasks ?? []).filter(
    (task) =>
      task.workspaceId === input.workspaceId &&
      inRequestedProject(task) &&
      task.runId === input.runId &&
      // Whose work it is follows the lane rule used for task completion: the assignee, else the
      // claimer, else the creator. An unassigned task is still work waiting on its creator's run.
      (task.assignedActorId ?? task.claimedByActorId ?? task.actorId) === input.actorId &&
      task.status === "waiting_agent"
  ).length;
  if (openTaskCount === 0) {
    return { ...base, action: "none", reason: "No waiting_agent tasks on the run; not stalled." };
  }

  // Latest bounded heartbeat for this actor sets the liveness floor; absent any beat we fall
  // back to when the run started so a never-beating run still escalates once it ages out.
  const lastBeat = (input.dataset.agentHeartbeats ?? [])
    .filter(
      (heartbeat) =>
        heartbeat.workspaceId === input.workspaceId &&
        inRequestedProject(heartbeat) &&
        heartbeat.actorId === input.actorId
    )
    .reduce<string | undefined>((latest, heartbeat) => {
      if (!latest) return heartbeat.observedAt;
      return Date.parse(heartbeat.observedAt) > Date.parse(latest) ? heartbeat.observedAt : latest;
    }, undefined);
  const lastSeen = lastBeat ?? run.startedAt;

  const elapsedMs = input.nowMs - Date.parse(lastSeen);
  if (elapsedMs < input.intervalSeconds * 1000) {
    return {
      ...base,
      action: "none",
      stalledSince: lastSeen,
      openTaskCount,
      reason: "Last heartbeat is within the liveness interval."
    };
  }

  return {
    ...base,
    action: "checkpoint-and-escalate",
    stalledSince: lastSeen,
    openTaskCount,
    suggestedCheckpointName: `liveness-stall-${input.runId}`,
    escalationIdempotencyKey: runLivenessEscalationIdempotencyKey({
      runId: input.runId,
      actorId: input.actorId,
      stalledSince: lastSeen
    }),
    reason: `No heartbeat for ${Math.round(elapsedMs / 1000)}s while ${openTaskCount} task(s) wait; checkpoint and escalate.`
  };
}
