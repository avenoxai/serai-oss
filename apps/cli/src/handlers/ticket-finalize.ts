import {
  HOST_EXECUTION_TICKET_METADATA_KEY,
  finalizeHostExecution,
  showHostCommandExecutionTicket,
  showHostExecutionTicket,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";

export interface TicketCommandInput {
  command: "ticket-finalize" | "ticket-show";
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

function ticketId(flags: Record<string, unknown>): UUID {
  const value = flags.ticket ? String(flags.ticket).trim() : "";
  if (!value) throw new Error("This ticket command requires --ticket.");
  return value;
}

function parseOutput(raw: unknown): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("--output must be valid JSON.");
  }
}

export async function handleTicketCommand(input: TicketCommandInput): Promise<unknown> {
  if (input.command === "ticket-finalize" && input.flags.now !== undefined) {
    throw new Error("ticket-finalize does not accept --now; ticket expiry and finalization use the authoritative current time.");
  }
  const resolvedTicketId = ticketId(input.flags);
  const common = {
    store: input.runtimeStore,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.flags.session ? String(input.flags.session) : undefined,
    ticketId: resolvedTicketId
  };
  if (input.command === "ticket-show") {
    const approval = input.runtimeStore.snapshot().approvals.find((candidate) => candidate.id === resolvedTicketId);
    const metadata = approval?.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY];
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata) &&
        (metadata as Record<string, unknown>).kind === "host-command-v0") {
      return showHostCommandExecutionTicket({
        store: input.runtimeStore,
        scope: {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: assertSurface(String(input.flags.surface ?? approval?.surface)),
          sessionId: input.flags.session ? String(input.flags.session) : approval?.sessionId,
          runId: input.flags.runId ? String(input.flags.runId) : approval?.runId
        },
        ticketId: resolvedTicketId,
        now: input.flags.now ? String(input.flags.now) : undefined
      });
    }
    return showHostExecutionTicket({
      ...common,
      now: input.flags.now ? String(input.flags.now) : undefined
    });
  }
  const hasOutput = input.flags.output !== undefined;
  const hasError = input.flags.error !== undefined;
  if (hasOutput === hasError) throw new Error("ticket-finalize requires exactly one of --output or --error.");
  const durationMs = Number(input.flags.durationMs ?? 0);
  return await finalizeHostExecution({
    ...common,
    inputHash: input.flags.inputHash ? String(input.flags.inputHash) : undefined,
    output: hasOutput ? parseOutput(input.flags.output) : undefined,
    error: hasError ? String(input.flags.error) : undefined,
    durationMs,
    now: input.flags.now ? String(input.flags.now) : undefined
  });
}
