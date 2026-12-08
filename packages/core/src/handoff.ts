import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { buildContextBundle, isResourceInScope } from "./context.js";
import { createReceipt, sha256 } from "./receipt.js";
import type { AgentHandoff, AgentSurface, HubDataset, RetrievalReceipt, ToolCallReceipt, UUID } from "./types.js";

export interface OpenHandoffInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  sourceActorId: UUID;
  sessionId?: UUID;
  targetActorId?: UUID;
  targetSurface?: AgentSurface;
  task: string;
  summary?: string;
  receiptIds?: UUID[];
  memoryIds?: UUID[];
  fileRefs?: string[];
  pendingApprovalIds?: UUID[];
  skillIds?: UUID[];
  blockers?: string[];
  ttlMinutes?: number;
}

export interface OpenHandoffResult {
  handoff: AgentHandoff;
  receipt: ToolCallReceipt;
  retrievalReceipt: RetrievalReceipt;
}

export interface LoadHandoffInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  handoffId: UUID;
  surface: AgentSurface;
}

export interface LoadHandoffResult {
  handoff?: AgentHandoff;
  receipt: ToolCallReceipt;
  blocked?: true;
  reason?: string;
}

function sourceSurface(dataset: HubDataset, workspaceId: UUID, actorId: UUID): AgentSurface {
  return dataset.actors.find((actor) => actor.workspaceId === workspaceId && actor.id === actorId)?.surface ?? "cli";
}

const HANDOFF_TARGET_REFUSAL = "Handoff target is not an agent identity of this workspace.";
const HANDOFF_TARGET_READ_UNAVAILABLE = "Handoff target authorization is unavailable.";

function requireHandoffWriteAccess(input: Pick<OpenHandoffInput, "dataset" | "workspaceId" | "sourceActorId">): void {
  const access = resolveActorAccess(input.dataset, input.workspaceId, input.sourceActorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Opening handoffs requires a write-capable agent identity.");
  }
}

export interface OpenHandoffStore {
  snapshot(): HubDataset;
  readAgentIdentity(input: { workspaceId: UUID; actorId: UUID }): Promise<HubDataset["actors"][number] | undefined>;
  appendHandoff(handoff: AgentHandoff): AgentHandoff;
  appendRetrievalReceipt(receipt: RetrievalReceipt): RetrievalReceipt;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

export async function openAgentHandoffOnStore(
  store: OpenHandoffStore,
  input: Omit<OpenHandoffInput, "dataset">
): Promise<OpenHandoffResult> {
  const dataset = store.snapshot();
  // Authorize the caller before reading any target or revealing its existence.
  requireHandoffWriteAccess({ ...input, dataset });
  let authoritativeDataset = dataset;
  if (input.targetActorId !== undefined) {
    let target: HubDataset["actors"][number] | undefined;
    try {
      target = await store.readAgentIdentity({ workspaceId: input.workspaceId, actorId: input.targetActorId });
    } catch {
      // Static: a backend failure must not carry its own text (or the queried id) to the caller.
      throw new Error(HANDOFF_TARGET_READ_UNAVAILABLE);
    }
    if (!target) throw new Error(HANDOFF_TARGET_REFUSAL);
    if (!dataset.actors.some((actor) => actor.id === target.id && actor.workspaceId === target.workspaceId)) {
      authoritativeDataset = { ...dataset, actors: [...dataset.actors, target] };
    }
  }
  const result = openAgentHandoff({ ...input, dataset: authoritativeDataset });
  store.appendHandoff(result.handoff);
  result.retrievalReceipt = store.appendRetrievalReceipt(result.retrievalReceipt);
  result.receipt = store.appendReceipt(result.receipt);
  return result;
}

export function openAgentHandoff(input: OpenHandoffInput): OpenHandoffResult {
  requireHandoffWriteAccess(input);
  // A target the snapshot holds only under another workspace is refused before the context read
  // and before any receipt, with a sentence that names no id. A target the snapshot does not hold
  // is still accepted: agent identities are a windowed, project-filtered read on the Supabase
  // backend, so absence from the snapshot is not proof the identity is not of this workspace.
  if (input.targetActorId !== undefined) {
    const holders = input.dataset.actors.filter((actor) => actor.id === input.targetActorId);
    if (holders.length > 0 && !holders.some((actor) => actor.workspaceId === input.workspaceId)) {
      throw new Error(HANDOFF_TARGET_REFUSAL);
    }
  }
  const now = new Date();
  const sourceActor = input.dataset.actors.find((actor) => actor.workspaceId === input.workspaceId && actor.id === input.sourceActorId);
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const context = buildContextBundle(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.sourceActorId,
    surface: sourceSurface(input.dataset, input.workspaceId, input.sourceActorId),
    task: input.task
  });
  const handoffSeed = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sourceActorId: input.sourceActorId,
    targetActorId: input.targetActorId,
    targetSurface: input.targetSurface,
    task: input.task,
    receiptIds: input.receiptIds ?? [],
    memoryIds: input.memoryIds ?? [],
    fileRefs: input.fileRefs ?? [],
    pendingApprovalIds: input.pendingApprovalIds ?? [],
    skillIds: input.skillIds ?? [],
    blockers: input.blockers ?? [],
    contextSnapshotId: context.contextSnapshotId
  };
  const handoff: AgentHandoff = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    ownerId: sourceActor?.ownerId ?? workspace?.ownerId ?? input.sourceActorId,
    sourceActorId: input.sourceActorId,
    sourceSurface: context.actor?.surface ?? sourceSurface(input.dataset, input.workspaceId, input.sourceActorId),
    targetActorId: input.targetActorId,
    targetSurface: input.targetSurface,
    task: input.task,
    summary: input.summary ?? `Handoff for ${input.task}`,
    receiptIds: input.receiptIds ?? [],
    memoryIds: input.memoryIds ?? [],
    fileRefs: input.fileRefs ?? [],
    pendingApprovalIds: input.pendingApprovalIds ?? [],
    skillIds: input.skillIds ?? [],
    blockers: input.blockers ?? [],
    contextSnapshotId: context.contextSnapshotId,
    expiresAt: input.ttlMinutes ? new Date(now.getTime() + input.ttlMinutes * 60_000).toISOString() : undefined,
    status: "open",
    handoffHash: sha256(handoffSeed),
    createdAt: now.toISOString(),
    metadata: {
      receiptLedgerHead: context.receiptLedgerHead,
      retrievalReceiptId: context.retrievalReceiptId,
      resourceVersionHeads: context.resourceVersionHeads
    }
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.sourceActorId,
    sessionId: input.sessionId,
    toolName: "hub_open_handoff",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(handoff),
    input: handoffSeed
  });
  return { handoff, receipt, retrievalReceipt: context.retrievalReceipt };
}

export function loadAgentHandoff(input: LoadHandoffInput): LoadHandoffResult {
  const handoff = input.dataset.handoffs.find((item) => item.id === input.handoffId && isResourceInScope(item, input.workspaceId, input.projectId));

  // Every refusal before the envelope is read writes the same receipt: only what the caller typed
  // (the whole input would hash the dataset into the receipt).
  const denyLoad = (reason: string): LoadHandoffResult => {
    const receipt = createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_load_handoff",
      riskLevel: "read",
      status: "blocked",
      input: {
        handoffId: input.handoffId,
        surface: input.surface
      }
    });
    return { blocked: true, reason, receipt };
  };

  // T1-6: fail closed unless the handoff is addressed to the authenticated caller.
  // Addressing is checked before expiry so an expired envelope does not become
  // readable by any same-scope actor who learned its id. A caller the handoff is not
  // addressed to gets the same answer as for an id that does not exist, so the refusal
  // does not confirm the id to anyone but the addressee.
  if (!handoff || (handoff.targetActorId && handoff.targetActorId !== input.actorId)) {
    return denyLoad(`Unknown handoff: ${input.handoffId}`);
  }
  // Reached only by the addressee, or for a handoff with no addressee, so naming the surface
  // mismatch tells the caller nothing they could not already read.
  if (handoff.targetSurface && handoff.targetSurface !== input.surface) {
    return denyLoad("Handoff is not addressed to this surface.");
  }

  const now = new Date();
  if (handoff.expiresAt && new Date(handoff.expiresAt).getTime() <= now.getTime()) {
    const expiredHandoff = { ...handoff, status: "expired" as const };
    const receipt = createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_load_handoff",
      riskLevel: "read",
      status: "blocked",
      outputHash: sha256(expiredHandoff),
      // Only what the caller typed, like the unknown and wrong-address branches: the whole input
      // would hash the dataset into the receipt, so any unrelated row would change it.
      input: {
        handoffId: input.handoffId,
        surface: input.surface
      }
    });
    return { blocked: true, reason: "Handoff has expired.", handoff: expiredHandoff, receipt };
  }

  if (handoff.status !== "open") {
    return denyLoad(`Handoff is not open (status: ${handoff.status}).`);
  }

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_load_handoff",
    riskLevel: "read",
    status: "executed",
    outputHash: sha256(handoff),
    input: {
      handoffId: input.handoffId,
      surface: input.surface
    }
  });

  return { handoff, receipt };
}
