import { CliInputError } from "../cli-problem.js";
import {
  listHubMemories,
  searchHubMemories,
  type HubStore,
  type MemoryAddQueueResult,
  type MemoryAudienceTarget,
  type MemoryMutationCandidate,
  type MemoryMutationOperation,
  type MemoryPriorExpectation,
  type QueuedMemoryAdd,
  type ReconcileMemoryProposal,
  type UUID
} from "@serai/core";

import { unmetRequirementsMessage } from "../cli-required-flags.js";
import { assertAudience, assertSurface } from "../cli-validators.js";
import { positionalAfterVerb } from "../dispatch/verb-argv.js";
import { resolveSessionId } from "../session-attribution.js";

// A mirror-selected memory command exposes MirrorSnapshotStore.queueMemoryAdd; the live
// stores do not, so the handler cannot queue unless the mirror was actually selected.
type MemoryStore = Pick<HubStore, "snapshot"> & {
  queueMemoryAdd?: (input: QueuedMemoryAdd) => Promise<MemoryAddQueueResult>;
};

/** Mirror-first memory ADD (default-off SERAI_CLI_MIRROR_FIRST_WRITES) selected the mirror. */
export interface MirrorFirstMemoryWrite {
  /**
   * The outbox refused the ADD (policy would need an approval, or the write needs the live
   * store): return this command to the live store, hydrated for the governed invoke.
   */
  useLiveStore: () => Promise<void>;
}

interface HydrationDegradeReadableStore {
  lastHydrationDegrade?: {
    facets?: readonly string[];
    reason?: string;
  };
}

export interface MemoryCommandInput {
  command: string;
  argv: readonly string[];
  flags: Record<string, unknown>;
  /** Real parser provenance; omitted by legacy direct-handler callers. */
  namespaceProvided?: boolean;
  runtimeStore: MemoryStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  mirrorFirstWrite?: MirrorFirstMemoryWrite;
  invokeGovernedCliTool: (toolName: string, input: Record<string, unknown>) => Promise<unknown>;
}

function memoryLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("--limit must be an integer greater than zero.");
  return Math.min(parsed, 100);
}

function explicitMemoryNamespace(argv: readonly string[], value: unknown, namespaceProvided?: boolean): string | undefined {
  const provided = namespaceProvided ?? argv.some((arg) => arg === "--namespace" || arg.startsWith("--namespace="));
  if (!provided || value === undefined || value === null || value === "") return undefined;
  return String(value);
}

function parseCsv(value: unknown): string[] {
  return value === undefined || value === null || value === ""
    ? []
    : String(value).split(",").map((item) => item.trim()).filter(Boolean);
}

function isBlankFlag(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** Throws one error naming every unmet requirement, in the order given; no-op when all are met. */
function refuseUnmetRequirements(checks: ReadonlyArray<readonly [unmet: boolean, message: string]>): void {
  const message = unmetRequirementsMessage(checks.filter(([unmet]) => unmet).map(([, text]) => text));
  if (message) throw new Error(message);
}

function parseMemoryPriors(value: unknown): MemoryPriorExpectation[] {
  if (isBlankFlag(value)) return [];
  const parsed = JSON.parse(String(value)) as unknown;
  if (!Array.isArray(parsed)) throw new Error("--memoryPriors must be a JSON array.");
  return parsed as MemoryPriorExpectation[];
}

const MEMORY_MUTATION_OPERATIONS = new Set<MemoryMutationOperation>(["ADD", "UPDATE", "NOOP", "DELETE"]);

function explicitOperation(argv: readonly string[], value: unknown): MemoryMutationOperation | undefined {
  const provided = argv.some((arg) => arg === "--operation" || arg.startsWith("--operation="));
  if (!provided || value === undefined) return undefined;
  const operation = String(value).toUpperCase();
  if (!MEMORY_MUTATION_OPERATIONS.has(operation as MemoryMutationOperation)) {
    throw new CliInputError(`Unknown memory operation "${value}". Expected one of: ADD, UPDATE, NOOP, DELETE`);
  }
  return operation as MemoryMutationOperation;
}

function memoryHydrationDegraded(runtimeStore: MemoryStore): {
  store: "hub";
  facets: ["memory"];
  reason: string;
  retryHint: string;
} | undefined {
  const degraded = (runtimeStore as MemoryStore & HydrationDegradeReadableStore).lastHydrationDegrade;
  return degraded?.facets?.includes("memory")
    ? {
        store: "hub",
        facets: ["memory"],
        reason: degraded.reason ?? "refresh_degraded",
        retryHint: "Retry after hub memory hydration recovers; this result may be incomplete."
      }
    : undefined;
}

function parseStableEntityRef(raw: string): { kind: string; id: string } {
  try {
    return JSON.parse(raw) as { kind: string; id: string };
  } catch {
    throw new Error("--stableEntityRef must be JSON: {\"kind\":\"...\",\"id\":\"...\"}.");
  }
}

export async function handleMemoryCommand(input: MemoryCommandInput): Promise<unknown> {
  const { command, argv, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const invokeGovernedCliTool = withMemoryEvidenceHint(input.invokeGovernedCliTool);

  if (command === "memory" || command === "memory:record") {
    const operation = explicitOperation(argv, flags.operation) ?? "ADD";
    const sourceReceiptIds = parseCsv(flags.sourceReceipt);
    const needsPriors = operation === "UPDATE" || operation === "DELETE";
    const priorsMessage = "memory record UPDATE/DELETE requires --memoryPriors with at least one prior.";
    // Every missing input in one refusal, in the argument preflight's order (cli-required-flags.ts).
    // A present but malformed --memoryPriors is not "missing": it is parsed, and rejected, below.
    refuseUnmetRequirements([
      [!flags.idempotencyKey, "memory mutation requires --idempotencyKey."],
      [sourceReceiptIds.length === 0, "memory mutation requires --sourceReceipt evidence."],
      ...(["namespace", "subject", "content"] as const).map((name) => [
        (operation === "ADD" || operation === "UPDATE") && command === "memory:record" && !flags[name],
        `memory record ADD/UPDATE requires --${name}.`
      ] as const),
      [needsPriors && isBlankFlag(flags.memoryPriors), priorsMessage]
    ]);
    const priors = parseMemoryPriors(flags.memoryPriors);
    if (needsPriors && priors.length === 0) throw new Error(priorsMessage);
    const confidence = flags.confidence === undefined ? undefined : Number(flags.confidence);
    if (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      throw new Error("--confidence must be a number between 0 and 1.");
    }
    const actorOwnerId = runtimeStore.snapshot().actors.find(
      (actor) => actor.workspaceId === workspaceId && actor.id === actorId
    )?.ownerId;
    // Same membership check `positions` and the MCP twin apply: a misspelled audience used to reach
    // the governed tool as an arbitrary string instead of being refused here.
    const targetAudience = assertAudience(String(flags.audience ?? "seat-private"));
    const audience: MemoryAudienceTarget = {
      audience: targetAudience,
      seatOwnerId: targetAudience === "seat-private" ? actorOwnerId : undefined,
      crewId: flags.crewId ? String(flags.crewId) : undefined,
      maxAudience: flags.maxAudience ? assertAudience(String(flags.maxAudience)) : undefined
    };
    const candidate: MemoryMutationCandidate | undefined =
      operation === "ADD" || operation === "UPDATE"
        ? {
            namespace: flags.namespace ? String(flags.namespace) : "agent",
            subject: flags.subject ? String(flags.subject) : flags.name ? String(flags.name) : "agent note",
            content: flags.content ? String(flags.content) : "Memory draft created from CLI.",
            source: "agent",
            confidence: confidence ?? 0.72,
            aliases: parseCsv(flags.aliases),
            stableEntityRef: flags.stableEntityRef
              ? parseStableEntityRef(String(flags.stableEntityRef))
              : undefined,
            validity: {
              validAt: flags.validAt ? String(flags.validAt) : undefined,
              validUntil: flags.validUntil ? String(flags.validUntil) : undefined
            },
            audience
          }
        : undefined;
    const proposal: ReconcileMemoryProposal = {
      operation,
      candidate,
      priors,
      sourceReceiptIds,
      rationale: String(flags.rationale ?? flags.reason ?? "Explicit CLI memory reconciliation.")
    };
    if (operation === "ADD" && input.mirrorFirstWrite) {
      // Queue only what the governed invoke would execute without an approval; the store's
      // admission decides with the same evaluator. Anything else goes live, as without the flag.
      const queued = await runtimeStore.queueMemoryAdd?.({
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        sessionId: resolveSessionId(flags.session),
        runId: flags.runId ? String(flags.runId) : undefined,
        approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
        idempotencyKey: String(flags.idempotencyKey),
        proposal
      });
      if (queued?.queued) return queued;
      await input.mirrorFirstWrite.useLiveStore();
    }
    return invokeGovernedCliTool("hub.record_memory", proposal as unknown as Record<string, unknown>);
  }

  if (command === "memory:search") {
    const query = flags.query ? String(flags.query).trim() : "";
    if (!query) throw new Error("memory search requires --query.");
    const memories = searchHubMemories(runtimeStore.snapshot(), {
      workspaceId,
      projectId,
      actorId,
      query,
      limit: memoryLimit(flags.limit)
    });
    const degraded = memoryHydrationDegraded(runtimeStore);
    return { store: "hub", memories, ...(degraded ? { degraded } : {}) };
  }

  if (command === "memory:list") {
    const memories = listHubMemories(runtimeStore.snapshot(), {
      workspaceId,
      projectId,
      actorId,
      // `namespace` is a global CLI flag whose parser default is `agent.note`. A list without
      // --namespace must not silently become an agent.note-only query. The parser's provenance
      // wins over raw argv, which can include positional flag-shaped tokens after `--`.
      namespace: explicitMemoryNamespace(argv, flags.namespace, input.namespaceProvided),
      limit: memoryLimit(flags.limit)
    });
    const degraded = memoryHydrationDegraded(runtimeStore);
    return { store: "hub", memories, ...(degraded ? { degraded } : {}) };
  }

  if (command === "memory:delete") {
    // Located after the verb, never at a fixed index: `hub memory:delete <id>` carries the whole
    // verb in argv[0], and a flag VALUE at argv[2] must never become the id of a governed DELETE.
    const positionalId = positionalAfterVerb(argv, command);
    const expectedRevision = Number(flags.expectedRevision);
    const sourceReceiptIds = parseCsv(flags.sourceReceipt);
    refuseUnmetRequirements([
      [!positionalId, "memory delete requires a memory id: `hub memory delete <id> [--reason ...]`."],
      [!flags.idempotencyKey, "memory mutation requires --idempotencyKey."],
      [!Number.isInteger(expectedRevision) || expectedRevision < 1, "memory delete requires --expectedRevision."],
      [sourceReceiptIds.length === 0, "memory mutation requires --sourceReceipt evidence."]
    ]);
    // Unreachable after the refusal above; kept so the id is a string for the proposal below.
    if (!positionalId) throw new Error("memory delete requires a memory id: `hub memory delete <id> [--reason ...]`.");
    // Reuse the catalogued, approval-gated hub.record_memory route rather than mutating the
    // runtime store directly. The native executor recognizes deleteMemoryId and appends an
    // already-invalid replacement through the same P5.R4 supersession chokepoint.
    const proposal: ReconcileMemoryProposal = {
      operation: "DELETE",
      priors: [{ id: positionalId, expectedRevision, relation: "supersedes" }],
      sourceReceiptIds,
      rationale: String(flags.rationale ?? flags.reason ?? "Explicit CLI memory deletion.")
    };
    return invokeGovernedCliTool("hub.record_memory", proposal as unknown as Record<string, unknown>);
  }

  throw new Error("memory subcommand must be one of: record, search, list, delete.");
}

/**
 * What to do next for each evidence refusal of a governed memory write, keyed by the stable
 * rejection code. Each sentence restates the admission rule in packages/core/src/memory.ts
 * (reconcile: the source-receipt checks) and nothing else: no receipt id, no scope id, no path,
 * and no advice to change scope or widen an audience.
 */
export const MEMORY_EVIDENCE_HINTS = {
  source_receipt_not_found:
    "The cited id is not a recorded receipt. List recorded receipts with 'hub receipts --json' and cite an 'id' from that list.",
  source_receipt_scope_mismatch:
    "A memory write may cite only receipts from its own workspace: a project-scoped write accepts that project's receipts and receipts with no 'projectId'; a workspace-scoped write accepts only receipts with no 'projectId'. 'hub receipts --json' can list receipts this write will not accept, so check each receipt's 'projectId' before citing it.",
  source_receipt_not_eligible:
    "A receipt whose 'status' is 'blocked' or 'failed' is not evidence. Cite a receipt with another status; 'hub receipts --json' shows each receipt's 'status'.",
  source_receipt_not_readable:
    "This actor may not read the cited receipt, so it cannot be this write's evidence. Cite a receipt this actor is allowed to read."
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Add a `hint` to a governed memory write the hub refused for its evidence.
 *
 * The refusal is not an exception: `hub.record_memory` returns a blocked invocation whose `output`
 * is `{ status: "rejected", code, reason }`, and the verb prints that payload. So the hint is added
 * to the payload here; nothing else in it changes, and the exit status was already taken from the
 * untouched invocation result. A payload that already carries a `hint` keeps it.
 */
export function withMemoryEvidenceHint(
  invoke: MemoryCommandInput["invokeGovernedCliTool"]
): MemoryCommandInput["invokeGovernedCliTool"] {
  return async (toolName, toolInput) => {
    const result = await invoke(toolName, toolInput);
    if (!isRecord(result) || result.decision !== "blocked" || "hint" in result) return result;
    const output = result.output;
    if (!isRecord(output) || output.status !== "rejected" || typeof output.code !== "string") return result;
    if (!Object.hasOwn(MEMORY_EVIDENCE_HINTS, output.code)) return result;
    return { ...result, hint: MEMORY_EVIDENCE_HINTS[output.code as keyof typeof MEMORY_EVIDENCE_HINTS] };
  };
}
