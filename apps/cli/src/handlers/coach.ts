import {
  CAPABILITY_CARDS,
  buildCoachSuggestions,
  capabilityCardBySlug,
  coachSignalClassFromSuggestionKey,
  computeDomainUsage,
  computeTeachingAdoption,
  adoptDormantHarnessProfile,
  createHarnessProfile,
  mergeLatestHarnessProfileJev,
  createReceipt,
  createResourceVersion,
  resolveHarnessProfiles,
  sha256,
  type AgentHarnessProfile,
  type AgentSurface,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import { positionalAfterVerb } from "../dispatch/verb-argv.js";

export interface CoachCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv?: string[];
}

function coachCardSummary(card: (typeof CAPABILITY_CARDS)[number]) {
  return {
    slug: card.slug,
    title: card.title,
    oneLiner: card.oneLiner,
    domains: card.domains,
    depth: card.depth
  };
}

function adoptionWindowDaysForProfiles(profiles: readonly AgentHarnessProfile[]): number {
  const values = profiles
    .map((profile) => profile.rules.coach?.adoptionWindowDays)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  return values.length ? Math.max(...values) : 14;
}

export function handleCoachCommand(input: CoachCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, argv = [] } = input;

  if (command === "coach" || command === "coach:list") {
    const dataset = runtimeStore.snapshot();
    const scopedReceipts = dataset.receipts.filter((receipt) =>
      receipt.workspaceId === workspaceId &&
      (!projectId || !receipt.projectId || receipt.projectId === projectId)
    );
    return {
      suggestions: buildCoachSuggestions({
        dataset,
        workspaceId,
        projectId: projectId || undefined,
        seatId: actorId,
        laneRole: process.env.SERAI_LANE_ROLE,
        domainUsage: computeDomainUsage(scopedReceipts)
      })
    };
  }

  if (command === "coach:cards") {
    return { cards: CAPABILITY_CARDS.map(coachCardSummary) };
  }

  if (command === "coach:card") {
    // Located after the verb: `hub coach:card <slug>` put the slug at argv[1], and argv[2] was a flag.
    const slug = typeof flags.slug === "string" ? flags.slug : positionalAfterVerb(argv, command);
    if (!slug) throw new Error("coach card requires a slug (`hub coach card <slug>`).");
    const card = capabilityCardBySlug(String(slug));
    // Fixed text, as for a skill or scratchpad miss: the failure envelope runs the message through the
    // transient classifier, so a slug spelling an outage word must not decide the verdict.
    if (!card) throw Object.assign(new Error("Coach capability card not found."), { code: "coach_card_not_found", slug: String(slug) });
    return { card: coachCardSummary(card) };
  }

  if (command === "coach:adoption") {
    const snapshot = runtimeStore.snapshot();
    const surface = typeof flags.surface === "string" ? flags.surface as AgentSurface : undefined;
    const profiles = resolveHarnessProfiles(snapshot, {
      workspaceId,
      projectId: projectId || undefined,
      ...(surface ? { surface } : {}),
      exactScope: true
    });
    const adoptionWindowDays = adoptionWindowDaysForProfiles(profiles);
    return {
      adoption: computeTeachingAdoption({
        cards: CAPABILITY_CARDS,
        hookEvents: snapshot.hookEvents,
        receipts: snapshot.receipts,
        suppressions: snapshot.coachSuppressions,
        workspaceId,
        projectId: projectId || undefined,
        seatId: actorId,
        surface,
        adoptionWindowDays
      }),
      profiles: profiles.map((profile) => ({
        profileId: profile.id,
        surface: profile.surface,
        scope: profile.scope,
        projectId: profile.projectId,
        coach: profile.rules.coach
      }))
    };
  }

  if (command === "coach:dismiss") {
    if (!flags.suggestionId) {
      throw new Error("coach dismiss requires --suggestionId (the suggestion key from `coach list`).");
    }
    const suggestionKey = String(flags.suggestionId);
    const signalClass = coachSignalClassFromSuggestionKey(suggestionKey);
    const snoozeMinutes = flags.snoozeMinutes !== undefined ? Number(flags.snoozeMinutes) : undefined;
    if (snoozeMinutes !== undefined && (!Number.isFinite(snoozeMinutes) || snoozeMinutes <= 0)) {
      throw new Error("coach dismiss --snoozeMinutes must be a positive number of minutes.");
    }
    const ttlExpiresAt = snoozeMinutes && snoozeMinutes > 0
      ? new Date(Date.now() + snoozeMinutes * 60_000).toISOString()
      : undefined;
    return runtimeStore.createCoachSuppression({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId: projectId || undefined,
      actorId,
      seatId: actorId,
      suggestionKey,
      signalClass,
      status: ttlExpiresAt ? "snoozed" : "dismissed",
      reasonCode: flags.reason ? String(flags.reason) : undefined,
      ttlExpiresAt
    });
  }

  if (command === "coach:off" || command === "coach:on") {
    const enabled = command === "coach:on";
    const snapshot = runtimeStore.snapshot();
    const priorProfileIds = new Set(snapshot.harnessProfiles.map((profile) => profile.id));
    // "all" names the all-surface profile row; any other value must be a real surface, otherwise the
    // toggle would match nothing and then insert a profile row keyed by the misspelled surface.
    const targetSurface = flags.targetSurface
      ? (String(flags.targetSurface) === "all" ? "all" as AgentSurface : assertSurface(String(flags.targetSurface)))
      : undefined;
    const existing = resolveHarnessProfiles(snapshot, {
      workspaceId,
      projectId: projectId || undefined,
      ...(targetSurface ? { surface: targetSurface } : {}),
      exactScope: true
    });
    // A disabled row may hold this natural key (Jev consent, a template uninstall): adopt its id.
    const bases = existing.length > 0
      ? existing
      : [adoptDormantHarnessProfile(snapshot, createHarnessProfile({ workspaceId, projectId: projectId || undefined, surface: targetSurface ?? "all" }))];
    const command_ = enabled ? "coach-on" : "coach-off";
    const rulesFor = (base: (typeof bases)[number]) => ({ coach: { ...base.rules.coach, enabled, capabilityTeaching: base.rules.coach?.capabilityTeaching ?? true, adoptionWindowDays: base.rules.coach?.adoptionWindowDays ?? 14 } });
    // Same audit shape as the sibling harness-profile mode verbs (skills-mode, testing-stage, ...):
    // a receipt naming the rules and profiles, then one resource version per profile row.
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId: projectId || undefined,
      actorId,
      toolName: `hub_${command_.replaceAll("-", "_")}`,
      riskLevel: "write",
      status: "executed",
      input: { command: command_, rules: { coach: { enabled } }, profileIds: bases.map((profile) => profile.id) },
      outputHash: sha256({ command: command_, rules: { coach: { enabled } }, profileIds: bases.map((profile) => profile.id) })
    }));
    const profiles = bases.map((base) => runtimeStore.appendHarnessProfile({
      ...base,
      rules: mergeLatestHarnessProfileJev(runtimeStore, base, { ...base.rules, ...rulesFor(base) }),
      updatedAt: new Date().toISOString()
    }));
    for (const profile of profiles) {
      runtimeStore.appendResourceVersion(createResourceVersion({
        dataset: runtimeStore.snapshot(),
        workspaceId,
        projectId: projectId || undefined,
        actorId,
        resourceKind: "harness-profile",
        resourceId: profile.id,
        resourceName: `${profile.surface ?? "all"} harness profile`,
        operation: priorProfileIds.has(profile.id) ? "update" : "create",
        snapshot: { profile },
        changeSummary: `Applied ${command_} to the ${profile.surface ?? "all"} harness profile.`,
        sourceReceiptIds: [receipt.id]
      }).version);
    }
    return {
      coach: profiles[0]?.rules.coach,
      profileId: profiles.length === 1 ? profiles[0]?.id : undefined,
      profileIds: profiles.map((profile) => profile.id),
      profiles: profiles.map((profile) => ({ profileId: profile.id, surface: profile.surface, scope: profile.scope, projectId: profile.projectId, coach: profile.rules.coach })),
      scope: profiles[0]?.scope,
      projectId: profiles[0]?.projectId
    };
  }

  throw new Error(`Unsupported coach command: ${command}`);
}
