import { CliInputError } from "../cli-problem.js";
import {
  addResourceCrewMemberOnStore,
  bindAgentToSeat,
  buildContextStack,
  CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE,
  createResourceCrewOnStore,
  createSeatProfile,
  hydrateActorIdentity,
  resolveActorAccess,
  resolveSoulContext,
  UnknownWorkspaceError,
  listAgentRegistrationsForScope,
  listSeatProfilesForScope,
  validateSeatProfileEventReferenceOnStore,
  renderSeatProfileInjection,
  resolveSeatProfileContext,
  revokeAgentRegistration,
  type AudienceMutableStore,
  type HubDataset,
  type HubStore,
  type UUID
} from "@serai/core";
import {
  assertSeatProfileEventType,
  assertSeatProfileInjectionMode,
  assertSeatProfileStatus,
  assertSeatProfileVisibility,
  assertSeatRole,
  assertSoulInjectionLifecycle,
  assertSurface,
  parseCsv
} from "../cli-validators.js";

export interface CrewCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  /**
   * Required by every write verb here (`seat-profile`, `seat-profile-event`, `bind-agent`,
   * `revoke-binding`, `create-crew`, `add-crew-member`): the one governed call that writes. Those
   * return its promise; the read verbs stay synchronous.
   */
  invokeGovernedCliTool?: (toolName: string, input: Record<string, unknown>) => Promise<unknown>;
}

/** Absent optional fields are omitted so the request hash only covers what the caller said. */
function withPresent(required: Record<string, unknown>, optional: Record<string, unknown>): Record<string, unknown> {
  const request = { ...required };
  for (const [field, value] of Object.entries(optional)) {
    if (value !== undefined) request[field] = value;
  }
  return request;
}

function parseCrewLimit(value: unknown): number {
  const limit = Number(value);
  if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0) {
    throw new Error("crew --limit must be a finite positive integer.");
  }
  return limit;
}

/**
 * A store that keeps nothing. The resource-crew rules live in core's `...OnStore` orchestrators,
 * which decide and then append; running them against this store applies the real rule to the
 * snapshot and drops every row and receipt they would have written.
 */
function discardingAudienceStore(dataset: HubDataset): AudienceMutableStore {
  return {
    snapshot: () => dataset,
    appendReceipt: (receipt) => receipt,
    appendForgeActionEvent: (event) => event,
    consumeApproval: () => undefined,
    appendResourceMarking: (marking) => marking,
    appendResourcePromotion: (promotion) => promotion,
    appendResourceShareGrant: (grant) => grant,
    appendResourceContributor: (contributor) => contributor,
    appendResourceCrew: (crew) => crew,
    appendResourceCrewMember: (member) => member,
    appendSkillForgeFeedback: (feedback) => feedback
  };
}

export function handleCrewCommand(input: CrewCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  // The seat and crew writes never touch the store from here. Each is ONE governed tool call, so the
  // policy decision, the approval path and the attempt + final receipts come from the router.
  // Before that call, core's own pure rule runs on the snapshot and its result is discarded: the
  // same function the store applies at execution (write-capable seat, authorizer = the acting
  // actor's workspace member, profile/registration in scope, no duplicate binding). A call core
  // would refuse therefore never opens an approval request. The check is an early refusal, not a
  // trust boundary: the tool applies the rule again when it runs.
  const governedExecutor = (verb: string) => {
    if (!input.invokeGovernedCliTool) throw new Error(`${verb} requires the governed tool executor.`);
    return input.invokeGovernedCliTool;
  };

  if (command === "crew") {
    const dataset = runtimeStore.snapshot();
    const surface = assertSurface(String(flags.surface));
    const limit = parseCrewLimit(flags.limit);
    const operator = resolveSeatProfileContext(dataset, {
      workspaceId,
      projectId,
      actorId,
      sessionId: flags.session ? String(flags.session) : undefined,
      surface,
      lifecycle: assertSoulInjectionLifecycle(String(flags.lifecycle)),
      limit
    });
    const workspace = dataset.workspaces.find(item => item.id === workspaceId);
    if (!workspace) throw new UnknownWorkspaceError(workspaceId, dataset.workspaces.map(item => item.id));
    const project = projectId ? dataset.projects.find(item => item.workspaceId === workspaceId && item.id === projectId) : undefined;
    if (projectId && !project) throw new CliInputError(`Unknown project for workspace ${workspaceId}: ${projectId}`, "PROJECT_NOT_IN_WORKSPACE");
    const actor = dataset.actors.find(item => item.workspaceId === workspaceId && item.id === actorId);
    if (!actor || !resolveActorAccess(dataset, workspaceId, actorId).role) {
      throw new Error(CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE);
    }
    // The old getContext call used the default lifecycle and no session selector for its stack.
    const stackScope = { workspaceId, projectId, actorId, surface, limit };
    const stack = buildContextStack({
      workspace, project, actor: hydrateActorIdentity(actor), surface,
      operator: resolveSeatProfileContext(dataset, stackScope),
      soul: resolveSoulContext(dataset, stackScope)
    });
    return {
      operator,
      markdown: renderSeatProfileInjection(operator),
      profiles: listSeatProfilesForScope(dataset, workspaceId, projectId),
      registrations: listAgentRegistrationsForScope(dataset, workspaceId, projectId, "all"),
      stack
    };
  }

  if (command === "seat-profiles") {
    return {
      profiles: listSeatProfilesForScope(runtimeStore.snapshot(), workspaceId, projectId)
    };
  }

  if (command === "seat-profile") {
    if (!flags.memberId) throw new Error("seat-profile requires --memberId.");
    const invoke = governedExecutor(command);
    const memberId = String(flags.memberId);
    const preferredName = flags.name ? String(flags.name) : "Crew Member";
    const appliesToSurfaces = parseCsv(flags.appliesToSurface)?.map((item) => assertSurface(item));
    const said = {
      legalName: flags.legalName ? String(flags.legalName) : undefined,
      handle: flags.handle ? String(flags.handle) : undefined,
      pronouns: flags.pronouns ? String(flags.pronouns) : undefined,
      roleSummary: flags.role ? String(flags.role) : undefined,
      languages: parseCsv(flags.languages),
      timezone: flags.timezone ? String(flags.timezone) : undefined,
      briefing: flags.body ? String(flags.body) : flags.content ? String(flags.content) : undefined,
      toneTags: parseCsv(flags.tone),
      expertiseTags: parseCsv(flags.expertise),
      boundaries: parseCsv(flags.boundary),
      anchors: parseCsv(flags.anchor),
      status: assertSeatProfileStatus(String(flags.seatStatus ?? "draft")),
      visibility: assertSeatProfileVisibility(String(flags.visibility ?? (projectId ? "project" : "workspace"))),
      injectionMode: assertSeatProfileInjectionMode(String(flags.mode ?? "session-start")),
      appliesToSurfaces,
      sourceReceiptIds: parseCsv(flags.sourceReceipt)
    };
    const metadata = { generatedBy: "serai-cli" };
    createSeatProfile({ dataset: runtimeStore.snapshot(), workspaceId, projectId, actorId, memberId, preferredName, ...said, metadata });
    return invoke("hub.create_seat_profile", withPresent({ memberId, preferredName, metadata }, said));
  }

  if (command === "seat-profile-event") {
    // No fixture default: the caller names the profile, or nothing is written.
    if (!flags.resourceId) throw new Error("seat-profile-event requires --resourceId (seat profile id).");
    const invoke = governedExecutor(command);
    const profileId = String(flags.resourceId);
    const eventType = assertSeatProfileEventType(String(flags.eventType ?? "human-note"));
    const summary = flags.subject ? String(flags.subject) : "Agent recorded a seat profile event.";
    const body = flags.content ? String(flags.content) : undefined;
    const sourceReceiptIds = parseCsv(flags.sourceReceipt);
    return validateSeatProfileEventReferenceOnStore(runtimeStore, {
      workspaceId, projectId, actorId, profileId, eventType, summary, body, sourceReceiptIds
    }).then(() => invoke("hub.record_seat_profile_event", withPresent({ profileId, eventType, summary }, { body, sourceReceiptIds })));
  }

  if (command === "bind-agent") {
    if (!flags.resourceId) throw new Error("bind-agent requires --resourceId (seat profile id).");
    const invoke = governedExecutor(command);
    const seatProfileId = String(flags.resourceId);
    // Confirmation only: core fills the authorizer in from the acting actor's workspace member
    // and refuses a --boundBy naming anyone else (bindAgentToSeat / revokeAgentRegistration).
    const boundBy = flags.boundBy ? String(flags.boundBy) : undefined;
    const sessionId = flags.session ? String(flags.session) : undefined;
    // A supplied --expiresAt always reaches core, which refuses anything that is not a strict instant;
    // reading an empty value as "no flag" would bind with no expiry.
    const expiresAt = flags.expiresAt !== undefined ? String(flags.expiresAt) : undefined;
    const metadata = { generatedBy: "serai-cli" };
    bindAgentToSeat({
      dataset: runtimeStore.snapshot(), workspaceId, projectId, actorId, seatProfileId, boundBy, sessionId, expiresAt, metadata
    });
    return invoke("hub.bind_agent_to_seat", withPresent({ seatProfileId, metadata }, { boundBy, sessionId, expiresAt }));
  }

  if (command === "revoke-binding") {
    if (!flags.resourceId) throw new Error("revoke-binding requires --resourceId (registration id).");
    const invoke = governedExecutor(command);
    const registrationId = String(flags.resourceId);
    const revokedBy = flags.boundBy ? String(flags.boundBy) : undefined;
    const reason = flags.subject ? String(flags.subject) : undefined;
    revokeAgentRegistration({ dataset: runtimeStore.snapshot(), workspaceId, registrationId, actorId, revokedBy, reason });
    return invoke("hub.revoke_agent_registration", withPresent({ registrationId }, { revokedBy, reason }));
  }

  if (command === "create-crew") {
    if (!flags.name) throw new Error("create-crew requires --name.");
    const invoke = governedExecutor(command);
    const name = String(flags.name);
    const slug = flags.slug ? String(flags.slug) : undefined;
    const description = flags.content ? String(flags.content) : undefined;
    createResourceCrewOnStore(discardingAudienceStore(runtimeStore.snapshot()), { workspaceId, projectId, actorId, name, slug, description });
    return invoke("hub.create_resource_crew", withPresent({ name }, { slug, description }));
  }

  if (command === "add-crew-member") {
    if (!flags.crewId || !flags.ownerId) throw new Error("add-crew-member requires --crewId and --ownerId.");
    const invoke = governedExecutor(command);
    const crewId = String(flags.crewId);
    const ownerId = String(flags.ownerId);
    const memberId = flags.memberId ? String(flags.memberId) : undefined;
    const role = flags.role ? assertSeatRole(String(flags.role)) : undefined;
    addResourceCrewMemberOnStore(discardingAudienceStore(runtimeStore.snapshot()), { workspaceId, actorId, crewId, ownerId, memberId, role });
    return invoke("hub.add_resource_crew_member", withPresent({ crewId, ownerId }, { memberId, role }));
  }

  throw new Error(`Unsupported crew command: ${command}`);
}
