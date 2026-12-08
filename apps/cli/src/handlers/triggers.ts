import {
  listInboundEvents,
  inboundEventOutcomeTrail,
  listTriggerRegistrations,
  recordInboundEventAndDispatchViaStore,
  recordInboundEventViaStore,
  resolveTriggerRegistrationOwner,
  type HubStore,
  type UUID
} from "@serai/core";
import {
  assertInboundEventStatus,
  assertSurface,
  assertTriggerKind,
  assertTriggerManagedBy,
  assertTriggerStatus,
  parseOptionalListLimit,
  parseMaybeJson
} from "../cli-validators.js";

export interface TriggersCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  /** Required by `trigger-register`: the one governed call that writes the registration. */
  invokeGovernedCliTool?: (toolName: string, input: Record<string, unknown>) => Promise<unknown>;
}

export async function handleTriggersCommand(input: TriggersCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "triggers") {
    return {
      triggers: listTriggerRegistrations(runtimeStore.snapshot(), {
        workspaceId,
        projectId,
        sourceProvider: flags.sourceProvider ? String(flags.sourceProvider) : undefined,
        sourceEvent: flags.sourceEvent ? String(flags.sourceEvent) : undefined,
        status: flags.triggerStatus ? assertTriggerStatus(String(flags.triggerStatus)) : undefined,
        managedBy: flags.triggerManagedBy ? assertTriggerManagedBy(String(flags.triggerManagedBy)) : undefined,
        kind: flags.triggerKind ? assertTriggerKind(String(flags.triggerKind)) : undefined,
        limit: parseOptionalListLimit(flags.limit)
      })
    };
  }

  if (command === "trigger-register") {
    if (!flags.sourceProvider || !flags.sourceEvent) {
      throw new Error("trigger-register requires --sourceProvider and --sourceEvent.");
    }
    if (!input.invokeGovernedCliTool) throw new Error("trigger-register requires the governed tool executor.");
    // The owner is never a flag claim. `hub.register_trigger` derives it from the acting actor's
    // workspace member and advertises no `ownerId` input, so the flag cannot be forwarded: it is
    // checked here with the same core rule the write applies (equal = confirmation, anything else
    // refused; viewer/operator seats and unbound actors refused) BEFORE the governed call, so a
    // refused registration never opens an approval request. The project goes with it, so the
    // project rule (a project of the acting workspace, an identity that belongs to it) refuses
    // here too. No demo fallback.
    resolveTriggerRegistrationOwner(runtimeStore.snapshot(), {
      workspaceId,
      projectId,
      actorId,
      ownerId: flags.ownerId ? String(flags.ownerId) : undefined
    });
    // One governed tool call: policy decision, approval path and receipts come from the router.
    // Absent optional fields are omitted so the request hash only covers what the caller said.
    const request: Record<string, unknown> = {
      surface: assertSurface(String(flags.surface)),
      kind: assertTriggerKind(String(flags.triggerKind ?? "webhook")),
      managedBy: assertTriggerManagedBy(String(flags.triggerManagedBy ?? "code")),
      name: flags.name ? String(flags.name) : `${String(flags.sourceProvider)}:${String(flags.sourceEvent)}`,
      sourceProvider: String(flags.sourceProvider),
      sourceEvent: String(flags.sourceEvent),
      metadata: {
        source: "serai-cli"
      }
    };
    const optional: Record<string, unknown> = {
      status: flags.triggerStatus ? assertTriggerStatus(String(flags.triggerStatus)) : undefined,
      displayName: flags.title ? String(flags.title) : undefined,
      description: flags.description ? String(flags.description) : undefined,
      codePath: flags.codePath ? String(flags.codePath) : undefined,
      codeSymbol: flags.codeSymbol ? String(flags.codeSymbol) : undefined,
      codeVersion: flags.codeVersion ? String(flags.codeVersion) : undefined,
      targetToolName: flags.targetToolName ? String(flags.targetToolName) : flags.tool ? String(flags.tool) : undefined,
      safeConfig: flags.input ? (parseMaybeJson(String(flags.input)) as Record<string, unknown>) : undefined
    };
    for (const [field, value] of Object.entries(optional)) {
      if (value !== undefined) request[field] = value;
    }
    return await input.invokeGovernedCliTool("hub.register_trigger", request);
  }

  if (command === "inbound-events") {
    const dataset = runtimeStore.snapshot();
    const inboundEvents = listInboundEvents(dataset, {
      workspaceId, projectId,
      triggerId: flags.triggerId ? String(flags.triggerId) : undefined,
      sourceProvider: flags.sourceProvider ? String(flags.sourceProvider) : undefined,
      sourceEvent: flags.sourceEvent ? String(flags.sourceEvent) : undefined,
      status: flags.inboundStatus ? assertInboundEventStatus(String(flags.inboundStatus)) : undefined,
      orphaned: flags.orphaned === true ? true : undefined,
      limit: parseOptionalListLimit(flags.limit)
    });
    return { inboundEvents, outcomeTrail: inboundEventOutcomeTrail(dataset, inboundEvents, { actorId }) };
  }

  if (command === "inbound-event" || command === "agent-event") {
    const sourceProvider = flags.sourceProvider ? String(flags.sourceProvider) : command === "agent-event" ? String(flags.surface) : undefined;
    const sourceEvent = flags.sourceEvent ? String(flags.sourceEvent) : undefined;
    if (!sourceProvider || !sourceEvent) {
      throw new Error(`${command} requires --sourceProvider and --sourceEvent.`);
    }
    const payload = flags.content ? parseMaybeJson(String(flags.content)) : undefined;
    const safePayload = flags.input ? parseMaybeJson(String(flags.input)) : undefined;
    const surface = assertSurface(String(flags.surface));
    const base = {
      workspaceId,
      projectId,
      triggerId: flags.triggerId ? String(flags.triggerId) : undefined,
      actorId,
      surface,
      sourceProvider,
      sourceEvent,
      externalEventId: flags.externalEventId ? String(flags.externalEventId) : undefined,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
      payload,
      safePayload: typeof safePayload === "object" && safePayload !== null && !Array.isArray(safePayload)
        ? (safePayload as Record<string, unknown>)
        : undefined,
      status: flags.inboundStatus ? assertInboundEventStatus(String(flags.inboundStatus)) : undefined,
      metadata: {
        source: command === "agent-event" ? "agent-webhook-cli" : "serai-cli"
      }
    };
    if (flags.dispatch) {
      // Materialize the trigger's target as a claimable task; this never executes the tool.
      if (!actorId) throw new Error(`${command} --dispatch requires an authenticated actor id.`);
      return recordInboundEventAndDispatchViaStore(runtimeStore, { ...base, actorId, surface });
    }
    return recordInboundEventViaStore(runtimeStore, base);
  }

  throw new Error(`Unsupported triggers command: ${command}`);
}
