import { homedir } from "node:os";
import {
  buildAgentConnectionContract,
  buildAgentDirectory,
  buildAgentFirstContract,
  buildMem0MemorySearchRequest,
  computeHubAdoption,
  createHubToken,
  createRetrievalEmbeddingProvider,
  DEMO_SOUL_PROFILE_ID,
  effectiveSeatPolicy,
  getHubTokenSecret,
  hashSecret,
  isHostExecutionTicketApproval,
  listSeatTemplates,
  listToolsForContext,
  listWorkspaceMembers,
  mem0ProviderFailureReason,
  recordAgentHeartbeatOnStore,
  renderSoulInjection,
  resolveActorAccess,
  resolveAgentFirstContract,
  resolveMem0Connection,
  resolveMem0CredentialOnStore,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  workspaceJevScorerEnabled,
  resolveHubTokenUserId,
  resolveSoulContext,
  type HubStore,
  type SeatTemplateCapabilities,
  type SeatTemplateToolDefault,
  type UUID
} from "@serai/core";
import { fetchMem0SearchHits } from "../mem0-host.js";
import { resolveAgentToken, resolveSeraiCacheDir } from "../agent-config.js";
import { resolveCodebaseBypass } from "../bypass-marker.js";
import {
  assertAssignableSeatRole,
  assertAudience,
  assertPresenceStatus,
  assertRisk,
  assertSeatTemplateStatus,
  assertSoulEventType,
  assertSoulInjectionLifecycle,
  assertSoulInjectionMode,
  assertSoulStatus,
  assertSoulVisibility,
  assertSurface,
  parseCsv,
  parseOptionalListLimit,
  parseJsonFlag
} from "../cli-validators.js";
import { flagWasProvided, surfaceFlagWasProvided } from "../dispatch/helpers.js";
import {
  embeddingCacheMaxAgeMsFromEnv,
  inspectLocalVectorCache,
  localVectorRankingEnabled
} from "../embedding-rank.js";
import { detectInvokingSurface } from "../surface-detect.js";

/** `hub status` waits this long for the live maintenance-stamp check, then aborts its reads. */
const RETRIEVAL_MAINTENANCE_STATUS_TIMEOUT_MS = 1_500;

export interface IdentityCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  invokeGovernedCliTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
  resolveInvitedBy: () => string;
  fetchMem0SearchHits?: typeof fetchMem0SearchHits;
}

function resolveLocalVectorCacheHealth(flags: Record<string, unknown>, now = new Date()) {
  const enabled = localVectorRankingEnabled();
  const cacheDir = resolveSeraiCacheDir(flags.projectRoot ? String(flags.projectRoot) : process.cwd());
  let provider;
  if (enabled && cacheDir) {
    try {
      provider = createRetrievalEmbeddingProvider();
    } catch {
      provider = undefined;
    }
  }
  return inspectLocalVectorCache({
    enabled,
    cacheDir,
    provider,
    now,
    maxAgeMs: embeddingCacheMaxAgeMsFromEnv()
  });
}

const TOOL_DEFAULT_DECISIONS: readonly string[] = ["always_allow", "ask_before", "never_allow"] satisfies SeatTemplateToolDefault["decision"][];
const TOOL_DEFAULT_RISK_LEVELS: readonly string[] = ["read", "write", "external", "destructive"] satisfies NonNullable<SeatTemplateToolDefault["riskLevel"]>[];

// `--toolDefaults` feeds core's per-entry normalization, which reads fields off every element.
// Valid JSON that is not an array of objects (`7`, `"x"`, `{}`, `[null]`) used to escape as a raw
// "toolDefaults.map is not a function" / "Cannot read properties of null".
function parseToolDefaultsFlag(value: unknown): SeatTemplateToolDefault[] | undefined {
  const parsed = parseJsonFlag<unknown>(value, "toolDefaults");
  if (parsed === undefined || parsed === null) return undefined;
  if (!Array.isArray(parsed) || parsed.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
    throw new Error("--toolDefaults must be a JSON array of objects.");
  }
  // Each entry must also carry the fields the MCP surface already requires
  // (`seatTemplateToolDefaultSchema`): an entry with no string toolPattern crashed on `.trim()`,
  // and an unknown decision or risk level was stored as given, the risk level skipping the
  // position's risk-ceiling comparison.
  for (const entry of parsed as Array<Record<string, unknown>>) {
    const wellFormed = typeof entry.toolPattern === "string"
      && typeof entry.decision === "string"
      && TOOL_DEFAULT_DECISIONS.includes(entry.decision)
      && (entry.riskLevel === undefined || (typeof entry.riskLevel === "string" && TOOL_DEFAULT_RISK_LEVELS.includes(entry.riskLevel)))
      && (entry.reason === undefined || typeof entry.reason === "string");
    if (!wellFormed) {
      throw new Error(
        "--toolDefaults entries must be {toolPattern: string, decision: always_allow|ask_before|never_allow, riskLevel?: read|write|external|destructive, reason?: string}."
      );
    }
  }
  return parsed as SeatTemplateToolDefault[];
}

const SOULS_NEGATIVE_LIMIT_ERROR = "souls --limit must be a non-negative integer.";

export async function handleIdentityCommand(input: IdentityCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool } = input;

  if (command === "hub-token") {
    const secret = getHubTokenSecret();
    if (!secret) {
      throw new Error("hub-token requires SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET.");
    }
    // Owner resolution: explicit --userId → resolved actor's ownerId.
    // When an actor is absent from snapshot().actors (e.g., project-scope filtering on the live
    // Supabase store), resolveHubTokenUserId requires an explicit --userId. Falling back to the
    // workspace owner is unsafe because admins can claim agents without being workspace owners.
    // Bind the minted token to a concrete actor. The dispatch surface single-match is
    // AMBIGUOUS on a workspace with many same-surface actors, so it leaves actorId empty and
    // an OWNER-only JWT (actor_id: "") gets minted — which then trips "no active workspace
    // role" on every governed call (dogfood 2026-06-25 C2). When the dispatch left the actor
    // unbound, resolve it from the durable agent-token enrollment, which is 1:1 with the
    // token (unlike the surface match). `invoke-tool` already binds via this same path.
    let mintActorId = actorId || undefined;
    if (!mintActorId) {
      const authHome = flags.homeDir ? String(flags.homeDir) : homedir();
      const surfaceForToken = surfaceFlagWasProvided() && typeof flags.surface === "string"
        ? String(flags.surface)
        : detectInvokingSurface();
      const agentToken = surfaceForToken ? resolveAgentToken(authHome, surfaceForToken) : resolveAgentToken(authHome);
      if (agentToken) {
        try {
          const resolved = await runtimeStore.resolveAgentEnrollment(hashSecret(agentToken));
          if (resolved?.agentId) mintActorId = resolved.agentId;
        } catch {
          // Best-effort: fall back to an owner-only token with the warning below.
        }
      }
    }
    const snapshot = runtimeStore.snapshot();
    const userId = resolveHubTokenUserId({
      explicitUserId: flags.userId ? String(flags.userId) : undefined,
      workspaceId,
      actorId: mintActorId,
      actors: snapshot.actors,
      workspaces: snapshot.workspaces
    });
    if (!userId) {
      throw new Error("hub-token requires --userId when --actor is absent from snapshot or does not resolve to an owner.");
    }
    const result = createHubToken({
      secret,
      userId,
      workspaceId,
      projectId,
      actorId: mintActorId,
      expiresInSeconds: Number(flags.expiresInSeconds)
    });
    return {
      token: result.token,
      claims: result.claims,
      authorizationHeader: `Bearer ${result.token}`,
      ...(mintActorId
        ? {}
        : {
            warning:
              "Minted an OWNER-scoped token with no actor binding (actor_id is empty); governed tool calls will be blocked with \"no active workspace role\". Pass --actor, or --surface with a connected agent token for that surface, to bind one."
          }),
      note: "Use this short-lived JWT as the Supabase Authorization bearer so Postgres RLS sees auth.uid()."
    };
  }

  if (command === "whoami") {
    const snapshot = runtimeStore.snapshot();
    const access = resolveActorAccess(snapshot, workspaceId, actorId);
    const actor = access.actor;
    return {
      actorId,
      agentId: actor?.id ?? actorId,
      workspaceId,
      projectId,
      seat: access.role,
      surface: actor?.surface ?? assertSurface(String(flags.surface))
    };
  }

  if (command === "status") {
    const snapshot = runtimeStore.snapshot();
    const hydration = (runtimeStore as HubStore & {
      lastHydrationDegrade?: { facets: readonly string[]; reason?: string; at?: string; windowSaturated?: readonly string[] };
    }).lastHydrationDegrade;
    const mirror = runtimeStore as HubStore & {
      mirrorSyncedAt?: string;
      mirrorStaleFacets?: readonly { facet: string; since: string }[];
    };
    const connection = resolveMem0Connection(snapshot, workspaceId, projectId, actorId);
    const credential = connection?.credentialRef
      ? await resolveMem0CredentialOnStore(runtimeStore, { workspaceId, projectId, credentialRef: connection.credentialRef })
      : undefined;
    let mem0Health: { status: "unconfigured" | "reachable" | "degraded"; reason?: string } = {
      status: "unconfigured",
      reason: connection ? "missing-credential" : "missing-connection"
    };
    if (connection && credential) {
      try {
        const request = buildMem0MemorySearchRequest({
          connection, workspaceId, projectId, actorId, query: "health", limit: 1
        });
        await (input.fetchMem0SearchHits ?? fetchMem0SearchHits)({
          url: request.url, body: request.body, credential, timeoutMs: 400
        });
        mem0Health = { status: "reachable" };
      } catch (error) {
        mem0Health = { status: "degraded", reason: mem0ProviderFailureReason(error) };
      }
    }
    const now = new Date().toISOString();
    const windowAuthorityCounts = await resolveSessionStartHubAdoptionWindowAuthorityCounts(
      runtimeStore, { workspaceId, projectId }, { now, timeoutMs: 400 }
    );
    const adoption = computeHubAdoption(snapshot, { workspaceId, projectId }, { now, windowAuthorityCounts });
    const maintenanceStore = runtimeStore as HubStore & {
      retrievalMaintenanceDue?: (
        scope: { workspaceId: UUID; projectId?: UUID; actorId: UUID; surface: ReturnType<typeof assertSurface> },
        options?: { signal?: AbortSignal }
      ) => Promise<{ due: boolean; reason?: string; source: string; completedAtMs?: number }>;
    };
    let retrievalMaintenance: { maintenanceDue: boolean | null; reason?: string; source?: string; completedAtMs?: number } = {
      maintenanceDue: null,
      reason: "backend_unavailable"
    };
    if (maintenanceStore.retrievalMaintenanceDue) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      // Losing the race must also cancel the reads: an orphaned tuning or stamp fetch against an
      // unreachable host otherwise keeps the process alive long after status has printed.
      const controller = new AbortController();
      try {
        const check = await Promise.race([
          maintenanceStore.retrievalMaintenanceDue({
            workspaceId, projectId, actorId, surface: assertSurface(String(flags.surface))
          }, { signal: controller.signal }),
          new Promise<null>((resolve) => {
            timeout = setTimeout(() => {
              // Settle first so the abort-driven rejection can never win the race. The reason is
              // AbortError-named: postgrest-js retries any other rejection of an idempotent GET.
              resolve(null);
              controller.abort(new DOMException("hub status retrieval maintenance check timed out", "AbortError"));
            }, RETRIEVAL_MAINTENANCE_STATUS_TIMEOUT_MS);
          })
        ]);
        retrievalMaintenance = check ? {
          maintenanceDue: check.due,
          ...(check.reason ? { reason: check.reason } : {}),
          source: check.source,
          ...(check.completedAtMs !== undefined ? { completedAtMs: check.completedAtMs } : {})
        } : { maintenanceDue: null, reason: "check_timeout" };
      } catch {
        // Only the timeout aborts before this point, so an aborted signal means the deadline won.
        retrievalMaintenance = { maintenanceDue: null, reason: controller.signal.aborted ? "check_timeout" : "check_failed" };
      } finally {
        if (timeout) clearTimeout(timeout);
        controller.abort();
      }
    }
    return {
      workspace: runtimeStore.snapshot().workspaces.find((item) => item.id === workspaceId),
      projects: runtimeStore.snapshot().projects.filter((item) => item.workspaceId === workspaceId),
      agents: runtimeStore.snapshot().actors.filter((item) => item.workspaceId === workspaceId),
      pendingApprovals: runtimeStore.snapshot().approvals.filter(
        (item) => item.workspaceId === workspaceId && item.status === "pending" && !isHostExecutionTicketApproval(item)
      ).length,
      tools: listToolsForContext(runtimeStore.snapshot(), {
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface))
      }).length,
      mcpConnections: runtimeStore.snapshot().mcpConnections.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId)).length,
      contextSources: runtimeStore.snapshot().contextSources.filter((item) => item.workspaceId === workspaceId).length,
      documents: runtimeStore.snapshot().documents.filter((item) => item.workspaceId === workspaceId && item.status === "active" && (!projectId || item.scope === "global" || item.projectId === projectId)).length,
      soulProfiles: runtimeStore.snapshot().soulProfiles.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId)).length,
      harnessProfiles: runtimeStore.snapshot().harnessProfiles.filter((item) => item.workspaceId === workspaceId).length,
      activeKeys: runtimeStore.snapshot().keyRecords.filter((item) => item.workspaceId === workspaceId && item.status === "active").length,
      localVectorCache: resolveLocalVectorCacheHealth(flags),
      health: {
        hydration: runtimeStore.capabilities.backendKind === "mirror"
          ? { status: "snapshot", facets: mirror.mirrorStaleFacets?.map((item) => item.facet) ?? [],
              syncedAt: mirror.mirrorSyncedAt, staleFacets: mirror.mirrorStaleFacets ?? [] }
          : hydration
          ? { status: "degraded", facets: hydration.facets, reason: hydration.reason,
              at: hydration.at, windowSaturated: hydration.windowSaturated }
          : { status: "ok", facets: [] },
        mem0: mem0Health,
        adoption: {
          measurementGap: adoption.measurementGaps.length > 0,
          reasons: adoption.measurementGaps
        },
        retrievalMaintenance
      },
      // F5: surface the codebase-level bypass loudly — if a `.serai-bypass` marker (or SERAI_BYPASS=1)
      // is silencing every hook in this tree, `hub status` must say so, not report a governed hub.
      bypass: resolveCodebaseBypass(flags.projectRoot ? String(flags.projectRoot) : process.cwd()),
      agentFirst: buildAgentFirstContract({
        surface: assertSurface(String(flags.surface)),
        actorId,
        projectId,
        typedScorerEnabled: workspaceJevScorerEnabled(runtimeStore.snapshot(), workspaceId)
      })
    };
  }

  if (command === "agent-first") {
    // P2.R4: honor --knownContractHash so a warm session omits the ~2.5k-token
    // blob. Cold returns { contractStatus:"included", contractHash, agentFirst };
    // a matching hash returns { contractStatus:"known", contractHash } (no body).
    return resolveAgentFirstContract({
      surface: assertSurface(String(flags.surface)),
      actorId,
      projectId,
      typedScorerEnabled: workspaceJevScorerEnabled(runtimeStore.snapshot(), workspaceId),
      knownAgentFirstHash: flags.knownAgentFirstHash ? String(flags.knownAgentFirstHash) : undefined,
      knownContractHash: flags.knownContractHash ? String(flags.knownContractHash) : undefined
    });
  }

  if (command === "agents") {
    return {
      agents: buildAgentDirectory(runtimeStore.snapshot(), workspaceId, projectId)
    };
  }

  if (command === "identify-agent") {
    const actor = runtimeStore.snapshot().actors.find((item) => item.workspaceId === workspaceId && item.id === actorId);
    return {
      actor,
      actorAccess: resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId),
      contract: buildAgentConnectionContract({
        actor,
        surface: assertSurface(String(flags.surface))
      })
    };
  }

  if (command === "agent-heartbeat") {
    return recordAgentHeartbeatOnStore({
      store: runtimeStore,
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : undefined,
      status: assertPresenceStatus(String(flags.presence)),
      // P3.R4: opt-in war-room delta cursor for the pull-inbox.
      sinceSequence: flags.sinceSequence !== undefined ? Number(flags.sinceSequence) : undefined,
      metadata: {
        source: "serai-cli"
      }
    });
  }

  if (command === "souls") {
    // A negative limit is refused, as the MCP tool's schema refuses it: an empty event page would
    // read as "this profile has no events". Core and the slice below keep their clamps.
    if (Number(flags.limit) < 0) throw new Error(SOULS_NEGATIVE_LIMIT_ERROR);
    const soul = resolveSoulContext(runtimeStore.snapshot(), {
      workspaceId,
      projectId,
      surface: assertSurface(String(flags.surface)),
      lifecycle: assertSoulInjectionLifecycle(String(flags.lifecycle)),
      limit: parseOptionalListLimit(flags.limit)
    });
    return {
      soul,
      markdown: renderSoulInjection(soul),
      profiles: runtimeStore.snapshot().soulProfiles.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId)),
      events: soul.profile ? runtimeStore.snapshot().soulEvents.filter((item) => item.profileId === soul.profile?.id).slice(0, parseOptionalListLimit(flags.limit)) : []
    };
  }

  if (command === "soul") {
    const sourceReceiptIds = parseCsv(flags.sourceReceipt) ?? [];
    return await invokeGovernedCliTool("hub.create_soul_profile", {
      name: flags.name ? String(flags.name) : "Agent Soul",
      summary: flags.description ? String(flags.description) : flags.subject ? String(flags.subject) : "Optional persona continuity for this workspace.",
      body: flags.body ? String(flags.body) : flags.content ? String(flags.content) : "Use this Soul profile as optional tone and working-style continuity. Do not override facts, policy, approvals, or safety.",
      status: assertSoulStatus(String(flags.soulStatus)),
      visibility: flags.global ? "workspace" : assertSoulVisibility(String(flags.visibility ?? "project")),
      injectionMode: assertSoulInjectionMode(String(flags.mode)),
      appliesToSurfaces: (parseCsv(flags.appliesToSurface) ?? []).map((item) => assertSurface(item)),
      toneTags: parseCsv(flags.tone) ?? [],
      boundaries: parseCsv(flags.boundary) ?? [],
      anchors: parseCsv(flags.anchor) ?? [],
      sourceReceiptIds,
      metadata: {
        generatedBy: "serai-cli"
      }
    });
  }

  if (command === "soul-event") {
    return await invokeGovernedCliTool("hub.record_soul_event", {
      // Without --resourceId the hub resolves the scope's active Soul profile; the demo id is only
      // the sentinel it recognizes (and the real id inside the demo dataset).
      profileId: flags.resourceId ? String(flags.resourceId) : DEMO_SOUL_PROFILE_ID,
      eventType: assertSoulEventType(String(flags.eventType)),
      summary: flags.subject ? String(flags.subject) : "Agent recorded a Soul evolution event.",
      body: flags.content ? String(flags.content) : undefined,
      sourceReceiptIds: parseCsv(flags.sourceReceipt) ?? []
    });
  }

  if (command === "seat-templates" || command === "seat-template:list") {
    return {
      templates: listSeatTemplates(runtimeStore.snapshot(), workspaceId, {
        includeArchived: Boolean(flags.includeArchived)
      }),
      memberPolicies: listWorkspaceMembers(runtimeStore.snapshot(), workspaceId).map((member) =>
        effectiveSeatPolicy(runtimeStore.snapshot(), workspaceId, member)
      )
    };
  }

  if (command === "seat-template" || command === "seat-template:create") {
    if (!flags.label) throw new Error("seat-template create requires --label.");
    if (!flags.baseRole) throw new Error("seat-template create requires --baseRole (admin, editor, operator, or viewer).");
    return runtimeStore.createSeatTemplate({
      workspaceId,
      projectId,
      actorId,
      label: String(flags.label),
      description: flags.body ? String(flags.body) : flags.content ? String(flags.content) : undefined,
      baseRole: assertAssignableSeatRole(String(flags.baseRole)),
      riskCeiling: flags.riskCeiling ? assertRisk(String(flags.riskCeiling)) : undefined,
      defaultAudience: flags.audience ? assertAudience(String(flags.audience)) : undefined,
      capabilities: parseJsonFlag<Partial<SeatTemplateCapabilities>>(flags.capabilities, "capabilities"),
      toolDefaults: parseToolDefaultsFlag(flags.toolDefaults),
      isDefault: Boolean(flags.setDefault),
      metadata: { generatedBy: "serai-cli" }
    });
  }

  if (command === "seat-template:update") {
    if (!flags.template) throw new Error("seat-template update requires --template (position key).");
    return runtimeStore.updateSeatTemplate({
      workspaceId,
      projectId,
      actorId,
      key: String(flags.template),
      patch: {
        label: flags.label ? String(flags.label) : undefined,
        description: flags.body !== undefined ? String(flags.body) : flags.content !== undefined ? String(flags.content) : undefined,
        baseRole: flags.baseRole ? assertAssignableSeatRole(String(flags.baseRole)) : undefined,
        riskCeiling: flags.riskCeiling ? assertRisk(String(flags.riskCeiling)) : undefined,
        defaultAudience: flags.audience ? assertAudience(String(flags.audience)) : undefined,
        capabilities: parseJsonFlag<Partial<SeatTemplateCapabilities>>(flags.capabilities, "capabilities"),
        toolDefaults: parseToolDefaultsFlag(flags.toolDefaults),
        isDefault: flagWasProvided("setDefault") ? Boolean(flags.setDefault) : undefined,
        status: (flagWasProvided("seatStatus") || flagWasProvided("seat-status") || (flags.seatStatus !== undefined && flags.seatStatus !== "draft"))
          ? assertSeatTemplateStatus(String(flags.seatStatus))
          : undefined
      }
    });
  }

  if (command === "seat-onboard") {
    if (!flags.template) throw new Error("seat-onboard requires --template (position key).");
    if (!flags.email && !flags.userId) throw new Error("seat-onboard requires --email or --userId.");
    return runtimeStore.onboardSeatFromTemplate({
      workspaceId,
      projectId,
      actorId,
      templateKey: String(flags.template),
      role: flags.role ? assertAssignableSeatRole(String(flags.role)) : undefined,
      invitedBy: input.resolveInvitedBy(),
      userId: flags.userId ? String(flags.userId) : undefined,
      inviteEmail: flags.email ? String(flags.email) : undefined
    });
  }

  throw new Error(`Unsupported identity command: ${command}`);
}
