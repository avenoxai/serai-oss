// Operations Layer v1 — `hub operation …` verbs (ADR docs/architecture/adr-operations-layer-v1.md).
// Reads (list/brief) hit the hydrated runtime store directly; every mutation routes through
// invokeGovernedCliTool → hub.operation_* so policy, approvals, and receipts apply (needs_approval
// → approve → --approvalId re-invoke). Cycle open prefers the Supabase CAS RPC via the native
// handler's openOperationCycleViaStore path (amendment v1.1 #2).
import {
  compileOperationBrief,
  listOperationsForScope,
  openCycleForOperation,
  parsePublicOperationInput,
  type HubStore,
  type PublicOperationName,
  type UUID
} from "@serai/core";
import { positionalAfterVerb } from "../dispatch/verb-argv.js";
import { parseOptionalListLimit } from "../cli-validators.js";
import { publicOperationCliInput } from "../public-operation-input.js";

export interface OperationsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: string[];
  invokeGovernedCliTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
}

function flagProvided(argv: string[], name: string): boolean {
  return argv.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

// `hub operation brief growth-ops` / `hub operation:brief growth-ops` — the positional after the
// verb is the operation ref, located by token (never argv[2], which in the colon spelling is a
// flag's VALUE and made it the target of a governed write).
// `--operation` carries a legacy default ("update", for `hub version`), so it only counts when the
// operator actually typed it.
function operationRefFrom(input: OperationsCommandInput): string {
  const positional = positionalAfterVerb(input.argv, input.command);
  const ref = (flagProvided(input.argv, "operation") ? String(input.flags.operation) : undefined)
    ?? positional
    ?? (input.flags.resourceId ? String(input.flags.resourceId) : undefined);
  if (!ref) throw new Error(`hub ${input.command.replace(":", " ")} requires an operation id or slug (--operation or positional).`);
  return ref;
}

function requireCycleId(flags: Record<string, unknown>, verb: string): string {
  const cycleId = flags.cycleId ? String(flags.cycleId) : flags.resourceId ? String(flags.resourceId) : "";
  if (!cycleId) throw new Error(`${verb} requires --cycleId.`);
  return cycleId;
}

// Presence, not truthiness: oclif parses `--intervalMinutes 0` to the number 0, and a raw flag
// record can carry any string. A value that is not a positive whole number of minutes is refused
// here, so the cycle window never silently falls back to the operation's default.
function cycleIntervalMinutesFrom(flags: Record<string, unknown>): number | undefined {
  const raw = flags.intervalMinutes;
  if (raw === undefined || raw === null) return undefined;
  const minutes = typeof raw === "number"
    ? raw
    : typeof raw === "string" && /^[0-9]+$/.test(raw)
      ? Number(raw)
      : Number.NaN;
  if (!Number.isSafeInteger(minutes) || minutes <= 0) {
    // Fixed text: the refused value is never repeated back.
    throw new Error("operation cycle-open requires --intervalMinutes to be a positive integer when provided.");
  }
  return minutes;
}

export async function handleOperationsCommand(input: OperationsCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, argv, invokeGovernedCliTool } = input;

  if (command === "operations") {
    const snapshot = runtimeStore.snapshot();
    // A negative limit is an empty page, not "everything but the last n" (slice's negative end).
    const { limit } = parsePublicOperationInput("hub.operation_list", { limit: parseOptionalListLimit(flags.limit) }, { transport: "cli" });
    return {
      operations: listOperationsForScope(snapshot, workspaceId, projectId)
        .slice(0, limit)
        .map((operation) => ({
          ...operation,
          openCycle: openCycleForOperation(snapshot, operation.id)
        }))
    };
  }

  if (command === "operation:brief") {
    return {
      brief: compileOperationBrief(runtimeStore.snapshot(), {
        ...publicOperationCliInput({ name: "hub.operation_brief", flags, argv, overrides: { operationRef: operationRefFrom(input) } }),
        workspaceId,
        projectId
      })
    };
  }

  const invoke = (name: PublicOperationName, overrides: Record<string, unknown> = {}) =>
    invokeGovernedCliTool(name, publicOperationCliInput({ name, flags, argv, overrides }));

  if (command === "operation:create") return await invoke("hub.operation_create");
  if (command === "operation:update") return await invoke("hub.operation_update", { operationRef: operationRefFrom(input) });
  if (command === "operation:set-status") return await invoke("hub.operation_set_status", { operationRef: operationRefFrom(input) });
  if (command === "operation:link-dataset") {
    const datasetRef = flags.dataset ? String(flags.dataset) : "";
    if (!datasetRef) throw new Error("operation link-dataset requires --dataset (id or slug).");
    return await invoke("hub.operation_link_dataset", { operationRef: operationRefFrom(input), datasetRef });
  }
  if (command === "operation:cycle-open") {
    return await invoke("hub.operation_cycle_open", {
      operationRef: operationRefFrom(input),
      // Preserve the established CLI lexical grammar and fixed secret-safe error text.
      intervalMinutes: cycleIntervalMinutesFrom(flags)
    });
  }
  if (command === "operation:cycle-close") {
    const outcomeSummary = flags.summary ? String(flags.summary) : "";
    if (!outcomeSummary.trim()) throw new Error("operation cycle-close requires --summary (the cycle's outcome_summary).");
    return await invoke("hub.operation_cycle_close", { cycleId: requireCycleId(flags, "operation cycle-close"), outcomeSummary });
  }
  if (command === "operation:cycle-abandon") {
    return await invoke("hub.operation_cycle_abandon", { cycleId: requireCycleId(flags, "operation cycle-abandon") });
  }

  throw new Error(`Unsupported operation command: ${command}`);
}
