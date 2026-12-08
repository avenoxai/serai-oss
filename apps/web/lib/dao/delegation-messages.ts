import { DecisionRefusalError, type AgentSurface, type DelegationMessage, type InMemoryHubStore } from "@serai/core";
import { authorizeWebViewer, WebAuthError } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot } from "../runtime-store";
import { requireWebScope } from "../scope-resolver";
import { logServerError } from "../server-log";

// Delegation bridge web surface (ADR delegation-bridge.v1): the answer-from-UI
// path mirrors the approvals decision DAO — verified GoTrue session, never the
// client's actorId — but gates on WRITE privilege (editor+), not governance.
// Answering a delegate's question is operational unblocking, a peer of task
// completion, not a trust gate like approving a risky tool call.

// Read-only: getDelegationQuestionInbox reads store.listDelegationMessages (a pure projection over
// the snapshot — no store mutation) and never flushes, so it is served from the shared read snapshot
// (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadReadStore(scope: { workspaceId?: string; projectId?: string | null }) {
  return loadRuntimeStoreSnapshot({ workspaceId: scope.workspaceId, projectId: scope.projectId ?? undefined }, { sections: ["execution"] });
}

// Mutation path — answerDelegationQuestionRecord writes the answer + flushes, so it keeps a
// per-request store; a shared snapshot instance would race a concurrent read.
// The answer route returns a thrown message verbatim, so a runtime-store failure is logged and
// replaced by fixed text here; only typed domain refusals keep their own message.
async function storeStep<T>(label: string, run: () => T | Promise<T>, preserveRefusal = false): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WebAuthError || (preserveRefusal && error instanceof DecisionRefusalError)) throw error;
    logServerError(label, error);
    throw new Error("Could not record the answer.");
  }
}

async function loadStore(scope: { workspaceId?: string; projectId?: string | null }) {
  return storeStep("[delegation.answer] store load failed", () =>
    loadRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId ?? undefined }, { sections: ["execution"] })
  );
}

export type DelegationQuestionRow = {
  id: string;
  workspaceId: string;
  projectId?: string;
  taskId: string;
  runId: string;
  body: string;
  options: string[];
  proposedDefault?: string;
  expiresAt?: string;
  authorActorId?: string;
  authorSurface?: string;
  askedMinAgo: number;
};

export type DelegationQuestionInbox = {
  rows: DelegationQuestionRow[];
  pendingCount: number;
  error?: string;
};

function ageMin(value: string | undefined, nowMs: number): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, Math.floor((nowMs - parsed) / 60_000));
}

function toRow(message: DelegationMessage, nowMs: number): DelegationQuestionRow {
  return {
    id: message.id,
    workspaceId: message.workspaceId,
    projectId: message.projectId,
    taskId: message.taskId,
    runId: message.runId,
    body: message.body,
    options: message.options,
    proposedDefault: message.proposedDefault,
    expiresAt: message.expiresAt,
    authorActorId: message.authorActorId,
    authorSurface: message.authorSurface,
    askedMinAgo: ageMin(message.createdAt, nowMs)
  };
}

/**
 * Pending delegate questions for the dashboard inbox, oldest first. Membership is
 * enforced through authorizeWebViewer (the runtime store runs service-role and
 * bypasses RLS, so the app layer is the wall). Resilient: any failure renders an
 * explicit degraded state rather than a false clean zero-state.
 */
export async function getDelegationQuestionInbox(input: {
  workspaceId?: string;
  projectId?: string | null;
  actorId?: string;
  limit?: number;
} = {}): Promise<DelegationQuestionInbox> {
  try {
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, input);
    const { workspaceId, projectId } = scope;
    const store = await loadReadStore({ workspaceId, projectId });
    await authorizeWebViewer(db, store.snapshot(), { workspaceId, projectId, requestedActorId: input.actorId });
    const now = new Date();
    const limit = input.limit ?? 8;
    const { messages, totalCount } = (store as unknown as InMemoryHubStore).listDelegationMessages({
      workspaceId,
      projectId,
      kind: "question",
      status: ["pending"],
      now: now.toISOString(),
      limit
    });
    return { rows: messages.map((message) => toRow(message, now.getTime())), pendingCount: totalCount };
  } catch (error) {
    return {
      rows: [],
      pendingCount: 0,
      error: error instanceof Error ? error.message : "Delegate questions could not be loaded."
    };
  }
}

/** Answer a pending delegation question from the web inbox (editor+; SoD enforced in core). */
export async function answerDelegationQuestionRecord(input: {
  messageId: string;
  answer: unknown;
  workspaceId?: string;
  projectId?: string | null;
  actorId?: string;
  decidedBy?: string;
  reason?: string;
  ownerOverride?: boolean;
}) {
  if (typeof input.answer !== "string" || !input.answer.trim()) {
    throw new Error("answer text is required.");
  }
  const answer = input.answer;
  const db = await getRequestDbClient();
  const scope = await requireWebScope(db, input);
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  // requireWrite gates the verified session on a write-capable (editor+) seat role.
  // Demo mode keeps the client actor; core's answer principal check then enforces
  // the same write privilege against that actor's inherited role.
  const { actorId, ownerId } = await authorizeWebViewer(db, store.snapshot(), {
    workspaceId,
    projectId,
    requestedActorId: input.actorId,
    requireWrite: true
  });
  if (!ownerId) throw new WebAuthError(403, "Answering a delegation question requires an enrolled actor owner.");

  const result = await storeStep("[delegation.answer] store mutation failed", () => (store as unknown as InMemoryHubStore).answerDelegationQuestion({
    workspaceId,
    projectId,
    actorId,
    surface: "web" as AgentSurface,
    messageId: input.messageId,
    answer,
    // Identity comes from the verified session (or the demo actor's owner) — the
    // client-supplied decidedBy is never trusted. Core re-validates the match.
    decidedBy: ownerId,
    ownerOverride: input.ownerOverride === true,
    reason: input.reason ?? "Answered from the web inbox."
  }), true);
  await storeStep("[delegation.answer] store flush failed", () => flushRuntimeStore(store));
  return {
    source: db.kind === "supabase" ? ("supabase" as const) : ("demo" as const),
    message: result.message,
    receipt: result.receipt,
    runEvent: result.runEvent,
    separationOfDuties: result.separationOfDuties
  };
}
