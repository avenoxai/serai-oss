import {
  isWorklogEntryKind,
  listWorklogEntries,
  WORKLOG_SUMMARY_MAX,
  type HubStore,
  type UUID,
  type WorklogEntryRefs
} from "@serai/core";
import { CliInputError } from "../cli-problem.js";
import { assertSurface } from "../cli-validators.js";
import { requireFlags } from "../cli-required-flags.js";
import { declareIdempotencyKey } from "../dispatch/honest-writes.js";

type WorklogStore = Pick<HubStore, "snapshot" | "createWorklogEntry" | "ensureScopedReceiptLoadedById">;

const WORKLOG_RECONCILIATION_KEY_PREFIX = "worklog-reconcile:";

function worklogReconciliationKey(entryId: UUID, receiptId: UUID): string {
  return `${WORKLOG_RECONCILIATION_KEY_PREFIX}${entryId}:${receiptId}`;
}

function parseWorklogReconciliationKey(value: unknown): { entryId: UUID; receiptId: UUID; key: string } | undefined {
  if (typeof value !== "string" || !value.startsWith(WORKLOG_RECONCILIATION_KEY_PREFIX)) return undefined;
  const key = value.trim();
  const [entryId, receiptId, ...extra] = key.slice(WORKLOG_RECONCILIATION_KEY_PREFIX.length).split(":");
  if (!entryId || !receiptId || extra.length > 0) return undefined;
  return { entryId, receiptId, key };
}

export interface WorklogCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: WorklogStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
}

function refValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return [value];
  return [];
}

function parseRefs(value: unknown): WorklogEntryRefs | undefined {
  const refs: WorklogEntryRefs = {};
  for (const raw of refValues(value)) {
    const separator = raw.indexOf(":");
    if (separator <= 0) throw new CliInputError(`worklog ref must be type:value, got ${raw}`, "INVALID_TOOL_INPUT");
    const type = raw.slice(0, separator);
    const refValue = raw.slice(separator + 1).trim();
    if (!refValue) throw new CliInputError(`worklog ref must include a value, got ${raw}`, "INVALID_TOOL_INPUT");
    if (type === "receipt") refs.receiptIds = [...(refs.receiptIds ?? []), refValue];
    else if (type === "commit") refs.commits = [...(refs.commits ?? []), refValue];
    else if (type === "doc") refs.docs = [...(refs.docs ?? []), refValue];
    else if (type === "task") refs.tasks = [...(refs.tasks ?? []), refValue];
    else if (type === "link") refs.links = [...(refs.links ?? []), refValue];
    else throw new CliInputError(`worklog ref type must be one of receipt, commit, doc, task, link; got ${type}`, "INVALID_TOOL_INPUT");
  }
  return Object.keys(refs).length > 0 ? refs : undefined;
}

/**
 * Answer "did my worklog append land?" from DURABLE evidence only.
 *
 * Two traps this deliberately avoids:
 *
 * 1. `createWorklogEntry` mutates the in-process dataset synchronously and only ENQUEUES the
 *    durable inserts (SupabaseHubStore.createWorklogEntry, which carries an
 *    `enqueueReceiptVoidOnFailure` guard for exactly the case where that flush fails). So a
 *    `snapshot()` hit — for the entry OR the receipt — proves nothing. It is reported as an
 *    unverified candidate and NEVER counted as evidence; only an authoritative, scoped receipt
 *    point read in status `executed` yields `committed`.
 * 2. The receipt id comes out of a caller-supplied `--idempotencyKey`, so the read must be
 *    tenant-scoped (`ensureScopedReceiptLoadedById`, not `ensureReceiptsLoaded`). A receipt
 *    outside this caller's scope is indistinguishable from an absent one: same `unknown` state,
 *    same shape, no throw — otherwise the error text is a cross-workspace existence oracle.
 *
 * A backend with no authoritative read (mirror, in-memory, jsonl) therefore always answers
 * `unknown` and says why. Degrading to `unknown` is safe — it makes the agent retry with the same
 * key; a false `committed` makes it stop.
 */
async function reconcileWorklogAppend(input: {
  runtimeStore: WorklogStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  key: { entryId: UUID; receiptId: UUID; key: string };
}) {
  const authoritativeRead = input.runtimeStore.ensureScopedReceiptLoadedById?.bind(input.runtimeStore);
  const loadedReceipt = authoritativeRead
    ? await authoritativeRead({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      receiptId: input.key.receiptId
    })
    : undefined;

  // Defense in depth: the repository already carries the scope into the query, but a receipt that
  // still fails the scope or tool check here is dropped rather than reported.
  const receipt = loadedReceipt
    && loadedReceipt.workspaceId === input.workspaceId
    && loadedReceipt.projectId === input.projectId
    && loadedReceipt.actorId === input.actorId
    && loadedReceipt.toolName === "hub_append_worklog"
    ? loadedReceipt
    : undefined;

  const dataset = input.runtimeStore.snapshot();
  const entryCandidate = dataset.worklogEntries.find((entry) =>
    entry.id === input.key.entryId
    && entry.workspaceId === input.workspaceId
    && entry.projectId === input.projectId
    && entry.actorId === input.actorId);

  const committed = receipt?.status === "executed";
  const evidence = committed ? ["receipt"] : [];
  const unverified = entryCandidate ? ["worklog-entry"] : [];
  const warning = committed
    ? undefined
    : authoritativeRead
      ? "The keyed receipt is not authoritative yet; retry with the same idempotency key and do not append without it."
      : "This backend has no authoritative receipt read, so the append cannot be confirmed here; retry with the same idempotency key against the durable hub and do not append without it.";
  return {
    entry: entryCandidate ?? { id: input.key.entryId },
    receipt: receipt
      ? { id: receipt.id, toolName: receipt.toolName, status: receipt.status }
      : { id: input.key.receiptId, toolName: "hub_append_worklog", status: "unverified" },
    idempotencyKey: input.key.key,
    retryWith: `--idempotencyKey ${input.key.key}`,
    reconciliation: {
      state: committed ? "committed" : "unknown",
      key: input.key.key,
      evidence,
      // Snapshot presence is a candidate, never proof: the local dataset is mutated before the
      // durable write is even attempted.
      unverified,
      authoritativeRead: Boolean(authoritativeRead)
    },
    ...(warning ? { warning } : {})
  };
}

export function handleWorklogCommand(input: WorklogCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "log") {
    if (!actorId) throw new Error("hub log requires a bound agent identity; none resolved for --surface.");
    const reconciliationKey = flags.idempotencyKey === undefined
      ? undefined
      : parseWorklogReconciliationKey(flags.idempotencyKey);
    if (flags.idempotencyKey !== undefined && !reconciliationKey) {
      throw new Error("hub log --idempotencyKey must be the worklog-reconcile key returned by an earlier append attempt.");
    }
    if (reconciliationKey) {
      declareIdempotencyKey(reconciliationKey.key);
      return reconcileWorklogAppend({
        runtimeStore,
        workspaceId,
        projectId,
        actorId,
        key: reconciliationKey
      });
    }
    const summary = typeof flags.summary === "string" && flags.summary.trim()
      ? flags.summary.trim()
      : typeof flags.content === "string"
        ? flags.content.trim()
        : "";
    // --content is the uniform text-body alias for --summary. Preserve both in
    // the aggregate guidance without making callers redundantly pass the same
    // text twice. An explicitly blank legacy --summary still reports the
    // historical one-flag error, while a truly absent body lists both aliases.
    const requiredFlagValues = {
      ...flags,
      summary,
      content: typeof flags.content === "string" && flags.content.trim()
        ? flags.content.trim()
        : summary || (Object.prototype.hasOwnProperty.call(flags, "summary") ? "summary-alias-present" : undefined)
    };
    requireFlags(requiredFlagValues, [
      { name: "kind", description: "--kind <decision|milestone|direction>" },
      { name: "title", description: "--title" },
      { name: "summary", description: "--summary" },
      { name: "content", description: "--content" }
    ], "hub log");
    if (summary.length > WORKLOG_SUMMARY_MAX) {
      throw new Error(`Worklog summary must be at most ${WORKLOG_SUMMARY_MAX} characters.`);
    }
    const kind = String(flags.kind).trim();
    if (!isWorklogEntryKind(kind)) throw new Error("Worklog kind must be one of: decision, milestone, direction.");
    const title = String(flags.title).trim();
    const result = runtimeStore.createWorklogEntry({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId: projectId || undefined,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : undefined,
      kind,
      title,
      summary,
      refs: parseRefs(flags.ref),
      recordedAt: flags.recordedAt ? String(flags.recordedAt) : undefined
    });
    const idempotencyKey = worklogReconciliationKey(result.record.id, result.receipt.id);
    declareIdempotencyKey(idempotencyKey);
    return {
      entry: result.record,
      receipt: { id: result.receipt.id, toolName: result.receipt.toolName, status: result.receipt.status },
      idempotencyKey
    };
  }

  if (command === "worklog") {
    const kind = flags.kind;
    if (kind !== undefined && !isWorklogEntryKind(kind)) {
      throw new Error("Worklog kind must be one of: decision, milestone, direction.");
    }
    return {
      worklog: listWorklogEntries(runtimeStore.snapshot(), {
        workspaceId,
        projectId: projectId || undefined,
        kind: isWorklogEntryKind(kind) ? kind : undefined,
        since: flags.since ? String(flags.since) : undefined,
        limit: flags.limit !== undefined ? Number(flags.limit) : undefined
      })
    };
  }

  throw new Error(`Unsupported worklog command: ${command}`);
}
