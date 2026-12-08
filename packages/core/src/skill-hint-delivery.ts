import type { HookEvaluation, UUID } from "./types.js";
import { SKILL_ADVERTISEMENT_MODES, type SkillAdvertisementMode } from "./tuning/knobs/hints.js";

export const SKILL_HINT_DELIVERY_SCHEMA_VERSION = "skill-hint-delivery.v1" as const;

export type SkillHintDeliveryChannel =
  | "context-frame"
  | "filesystem-injection"
  | "hook-additional-context";

export interface SkillHintDeliveryChannelV1 {
  deliveredSkillIds: UUID[];
  droppedSkillIds: UUID[];
  dropReason?: "budget";
}

export interface SkillHintDeliveryV1 {
  schemaVersion: typeof SKILL_HINT_DELIVERY_SCHEMA_VERSION;
  /** Omitted for incumbent hints so the default serialized shape stays byte-identical. */
  advertisementMode?: Exclude<SkillAdvertisementMode, "hints">;
  selectedSkillIds: UUID[];
  deliveredSkillIds: UUID[];
  droppedSkillIds: UUID[];
  channels: Partial<Record<SkillHintDeliveryChannel, SkillHintDeliveryChannelV1>>;
}

export interface SkillHintDeliveryObservation {
  deliveredSkillIds?: readonly UUID[];
  deliveredSkillSlugs?: readonly string[];
  dropReason?: "budget";
}

export interface FinalizeSkillHintDeliveryInput {
  selectedSkillIds?: readonly UUID[];
  advertisementMode?: SkillAdvertisementMode;
  advertisedSkillIds?: readonly UUID[];
  channels: Partial<Record<SkillHintDeliveryChannel, SkillHintDeliveryObservation>>;
}

type PersistedHint = Record<string, unknown> & {
  name: string;
  skillId: UUID;
  slug: string;
  loadPath?: string;
};

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function selectedHintRecords(evaluation: HookEvaluation): PersistedHint[] {
  const value = evaluation.event.metadata?.skillHints;
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (
      typeof record.name !== "string" ||
      typeof record.skillId !== "string" ||
      typeof record.slug !== "string"
    ) return [];
    return [record as PersistedHint];
  });
}

export function skillHintDeliveryFromMetadata(value: unknown): SkillHintDeliveryV1 | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const stringArray = (candidate: unknown): candidate is UUID[] =>
    Array.isArray(candidate) && candidate.every((item) => typeof item === "string");
  if (
    record.schemaVersion !== SKILL_HINT_DELIVERY_SCHEMA_VERSION ||
    !stringArray(record.selectedSkillIds) ||
    !stringArray(record.deliveredSkillIds) ||
    !stringArray(record.droppedSkillIds) ||
    !record.channels ||
    typeof record.channels !== "object" ||
    Array.isArray(record.channels)
  ) return undefined;
  // `hints` is a semantically VALID mode, so a record carrying it explicitly is normalized (the
  // field is dropped, matching the canonical serialization) rather than rejected. Rejecting it read
  // the record as absent, which armed two live foot-guns: the idempotence guard below let a later
  // blind finalize clobber a real delivery observation, and skill-adoption counted the record as
  // an unknown legacy offer event.
  const advertisementMode = record.advertisementMode;
  if (
    advertisementMode !== undefined &&
    !(SKILL_ADVERTISEMENT_MODES as readonly unknown[]).includes(advertisementMode)
  ) return undefined;
  const rawChannels = record.channels as Record<string, unknown>;
  const channels: SkillHintDeliveryV1["channels"] = {};
  const knownChannels: SkillHintDeliveryChannel[] = [
    "context-frame",
    "filesystem-injection",
    "hook-additional-context"
  ];
  for (const channel of knownChannels) {
    const candidate = rawChannels[channel];
    if (candidate === undefined) continue;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
    const channelRecord = candidate as Record<string, unknown>;
    if (!stringArray(channelRecord.deliveredSkillIds) || !stringArray(channelRecord.droppedSkillIds)) return undefined;
    if (channelRecord.dropReason !== undefined && channelRecord.dropReason !== "budget") return undefined;
    channels[channel] = {
      deliveredSkillIds: [...channelRecord.deliveredSkillIds],
      droppedSkillIds: [...channelRecord.droppedSkillIds],
      ...(channelRecord.dropReason === "budget" ? { dropReason: "budget" as const } : {})
    };
  }
  return {
    schemaVersion: SKILL_HINT_DELIVERY_SCHEMA_VERSION,
    ...(advertisementMode !== undefined && advertisementMode !== "hints"
      ? { advertisementMode: advertisementMode as Exclude<SkillAdvertisementMode, "hints"> }
      : {}),
    selectedSkillIds: [...record.selectedSkillIds],
    deliveredSkillIds: [...record.deliveredSkillIds],
    droppedSkillIds: [...record.droppedSkillIds],
    channels
  };
}

/**
 * Finalize selected skill hints against the output channel(s) the caller actually returns.
 * The lifecycle record retains pre-render selection; metadata.skillHints becomes delivered-only
 * so offer persistence, session throttling, and adoption projections cannot count invisible hints.
 */
export function finalizeSkillHintDeliveryOnHookEvaluation(
  evaluation: HookEvaluation,
  input: FinalizeSkillHintDeliveryInput
): HookEvaluation {
  // Idempotence: a path that already finalized against its real render (e.g. the harness
  // SessionStart injection) owns the record; a later generic finalize must not clobber a
  // true delivery observation with a blind one.
  if (skillHintDeliveryFromMetadata(evaluation.event.metadata?.skillHintDelivery)) return evaluation;
  const hints = selectedHintRecords(evaluation);
  const advertisementMode = input.advertisementMode ?? "hints";
  const selectedSkillIds = advertisementMode === "off"
    ? []
    : unique(
        advertisementMode === "hints"
          ? input.selectedSkillIds ?? hints.map((hint) => hint.skillId)
          : input.advertisedSkillIds ?? input.selectedSkillIds ?? []
      );
  const selectedSet = new Set(selectedSkillIds);
  const hintBySlug = new Map(hints.map((hint) => [hint.slug, hint]));
  const channels: SkillHintDeliveryV1["channels"] = {};
  const delivered = new Set<UUID>();

  for (const [channel, observation] of Object.entries(input.channels) as Array<[
    SkillHintDeliveryChannel,
    SkillHintDeliveryObservation | undefined
  ]>) {
    if (!observation) continue;
    const observedIds = [
      ...(observation.deliveredSkillIds ?? []),
      ...(observation.deliveredSkillSlugs ?? []).flatMap((slug) => {
        const hint = hintBySlug.get(slug);
        return hint ? [hint.skillId] : [];
      })
    ];
    const deliveredSkillIds = unique(observedIds).filter((skillId) => selectedSet.has(skillId));
    for (const skillId of deliveredSkillIds) delivered.add(skillId);
    const deliveredSet = new Set(deliveredSkillIds);
    const droppedSkillIds = selectedSkillIds.filter((skillId) => !deliveredSet.has(skillId));
    channels[channel] = {
      deliveredSkillIds,
      droppedSkillIds,
      ...(droppedSkillIds.length > 0 && observation.dropReason
        ? { dropReason: observation.dropReason }
        : {})
    };
  }

  const deliveredSkillIds = selectedSkillIds.filter((skillId) => delivered.has(skillId));
  const deliveredSet = new Set(deliveredSkillIds);
  const droppedSkillIds = selectedSkillIds.filter((skillId) => !deliveredSet.has(skillId));
  const delivery: SkillHintDeliveryV1 = {
    schemaVersion: SKILL_HINT_DELIVERY_SCHEMA_VERSION,
    ...(advertisementMode !== "hints" ? { advertisementMode } : {}),
    selectedSkillIds,
    deliveredSkillIds,
    droppedSkillIds,
    channels
  };
  const deliveredHints = advertisementMode === "hints"
    ? hints.filter((hint) => deliveredSet.has(hint.skillId))
    : [];
  const metadataWithoutHints = { ...(evaluation.event.metadata ?? {}) };
  delete metadataWithoutHints.skillHints;
  evaluation.event.metadata = {
    ...metadataWithoutHints,
    ...(deliveredHints.length > 0 ? { skillHints: deliveredHints } : {}),
    skillHintDelivery: delivery
  };
  if (evaluation.receipt) {
    evaluation.receipt.metadata = {
      ...(evaluation.receipt.metadata ?? {}),
      skillHintDelivery: delivery
    };
  }
  if (evaluation.skillHints) {
    const deliveredHintKeys = new Set(
      deliveredHints.map((hint) => `${hint.name}\0${typeof hint.loadPath === "string" ? hint.loadPath : ""}`)
    );
    evaluation.skillHints = evaluation.skillHints.filter((hint) =>
      deliveredHintKeys.has(`${hint.name}\0${hint.loadPath}`)
    );
  }
  return evaluation;
}
